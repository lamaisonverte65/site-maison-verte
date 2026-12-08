import { schedule } from "@netlify/functions";
import ical from "node-ical";
import { createClient } from "@supabase/supabase-js";
import {
  claimMissingAlerts,
  collectExternalCalendarFeeds,
  externalCalendarRunPolicy,
  missingActionsFromSuccessfulSources,
  persistExternalOccupancies,
  runIndependentAlertPaths,
  summarizeExternalFeed,
} from "./_lib/external-calendar-alerts.js";
import {
  processExternalConflictAlerts,
  reconcileSuccessfulExternalSources,
} from "./_lib/external-occupancy-conflicts.js";
import { reconcileLinkedExternalBookings, validateExternalCalendarText } from "./_lib/external-booking-sync.js";
import { escapeHtml } from "./_lib/html.js";
import { resendEmail } from "./_lib/resend-email.js";

const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const toDateString = (value) => {
  if (!value) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

async function getCurrentExternalOccupancies() {
  const sources = [
    { source: "airbnb", url: process.env.AIRBNB_ICAL_URL },
    { source: "booking", url: process.env.BOOKING_ICAL_URL },
  ].filter((item) => item.url);
  if (!sources.length) throw new Error("Aucune source iCal externe configurée.");
  const result = await collectExternalCalendarFeeds(
    sources,
    async (url, source) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(12000), cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      const count = validateExternalCalendarText(text);
      const parsed = ical.sync.parseICS(text);
      if (Object.values(parsed).filter(e => e?.type === "VEVENT").length !== count) throw new Error("VEVENT iCal incomplets ou UID ambigus");
      console.info("SYNC-03 ICS reçu", JSON.stringify({ source, ...summarizeExternalFeed(text, parsed) }));
      return parsed;
    },
    toDateString,
    (error) => console.error("Erreur lecture ICS alerte:", error.message),
  );
  if (!result.successfulSources.length) throw new Error("Toutes les sources iCal externes sont indisponibles.");
  return result;
}

const occupancyRepository = {
  async applySnapshot(source, rows, explicit, seenAt, today) {
    const { data, error } = await supabase.rpc("apply_external_calendar_snapshot", {
      p_source: source, p_rows: rows, p_cancelled_uids: explicit, p_seen_at: seenAt, p_today: today,
    });
    if (error) throw error;
    return data;
  },
};

const conflictRepository = {
  async reconcileSource(source, detectedAt) {
    const { data, error } = await supabase.rpc("reconcile_external_occupancy_conflicts", {
      p_source: source,
      p_detected_at: detectedAt,
    });
    if (error) throw error;
    return Array.isArray(data) ? data[0] : data;
  },
  async claimAlerts(now) {
    const { data, error } = await supabase.rpc("claim_external_occupancy_conflict_alerts", {
      p_limit: 50,
      p_now: now,
      p_claim_timeout_seconds: 900,
    });
    if (error) throw error;
    return data || [];
  },
  async markSent(id, occurrence, now) {
    const { data, error } = await supabase.rpc("mark_external_occupancy_conflict_alert_sent", {
      p_conflict_id: id,
      p_occurrence: occurrence,
      p_now: now,
    });
    if (error) throw error;
    if (data !== true) throw new Error("Le conflit n'est plus dans l'occurrence réclamée.");
  },
  async release(id, occurrence, now) {
    const { error } = await supabase.rpc("release_external_occupancy_conflict_alert", {
      p_conflict_id: id,
      p_occurrence: occurrence,
      p_now: now,
    });
    if (error) throw error;
  },
};

function alertRepository() {
  return {
    async claim(action) {
      if (!action?.id) return false;
      const { data, error } = await supabase
        .from("external_calendar_actions")
        .update({ alert_status: "missing_claimed", updated_at: new Date().toISOString() })
        .eq("id", action.id)
        .or("alert_status.is.null,and(alert_status.neq.missing_claimed,alert_status.neq.missing_alerted)")
        .select("id")
        .maybeSingle();
      if (error) throw error;
      return Boolean(data?.id);
    },
    async markSent(actions) {
      if (!actions.length) return;
      const { error } = await supabase
        .from("external_calendar_actions")
        .update({ alert_status: "missing_alerted", alert_sent_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .in("id", actions.map((action) => action.id))
        .eq("alert_status", "missing_claimed");
      if (error) throw error;
    },
    async release(actions) {
      if (!actions.length) return;
      const { error } = await supabase
        .from("external_calendar_actions")
        .update({ alert_status: "missing_retry", updated_at: new Date().toISOString() })
        .in("id", actions.map((action) => action.id))
        .eq("alert_status", "missing_claimed");
      if (error) console.error("Impossible de libérer les alertes calendrier:", error.message);
    },
  };
}

async function sendAlertEmail(actions) {
  const to = String(process.env.EXTERNAL_CALENDAR_ALERT_EMAIL || "lamaisonverte65@gmail.com").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error("Destinataire d'alerte calendrier invalide.");
  const items = actions.map((action) => `<li><strong>${escapeHtml(action.source)}</strong> · ${escapeHtml(action.start_date || "?")} → ${escapeHtml(action.end_date || "?")} · UID ${escapeHtml(action.uid)}</li>`).join("");
  const response = await resendEmail({
      from: "La Maison Verte <contact@lamaisonverte65.fr>",
      to: [to],
      subject: "Alerte réservation externe disparue de l'ICS",
      html: `<div style="font-family:Arial,sans-serif;line-height:1.6"><h2>Alerte calendrier externe — La Maison Verte</h2><p>Une ou plusieurs réservations Booking/Airbnb ne sont plus présentes dans l'ICS.</p><ul>${items}</ul></div>`,
    });
  if (!response.ok) throw new Error("Envoi de l'alerte calendrier refusé.");
}

async function sendConflictAlertEmail(email) {
  const response = await resendEmail({
      from: "La Maison Verte <contact@lamaisonverte65.fr>",
      to: [email.to],
      subject: email.subject,
      html: email.html,
    });
  if (!response.ok) throw new Error("Envoi de l'alerte de chevauchement refusé.");
}

const linkedBookingRepository = {
  async loadBookings(ids) {
    const rows = [];
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await supabase.from("booking_requests").select("id,source,status,start_date,end_date,nights,updated_at,cancelled_at,external_sync_manual_hold").in("id", ids.slice(i, i + 100));
      if (error) throw error;
      rows.push(...(data || []));
    }
    // Query only cancelled candidates. The original cancellation event is the
    // authority for restoration, including legacy SYNC-01 records.
    for (const row of rows.filter(b => b.status === "cancelled" && b.cancelled_at)) {
      const { data, error } = await supabase.from("booking_events").select("metadata")
        .eq("booking_request_id", row.id).eq("event_type", "external_calendar_booking_cancelled")
        .eq("actor", "system").order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      row.autoCancellation = data?.metadata || null;
    }
    return rows;
  },
  async applyChange(change, now) {
    const { data, error } = await supabase.rpc("apply_external_booking_sync", {
      p_booking_id: change.booking.id, p_action_id: String(change.action.id), p_kind: change.kind,
      p_expected_updated_at: change.booking.updated_at || null, p_expected_status: change.booking.status,
      p_snapshot_at: now, p_start_date: change.patch.start_date || null, p_end_date: change.patch.end_date || null,
    });
    if (error) throw error;
    return data;
  },
};

const REVIEW_LABELS = {
  conflicting_occupation: "Conflit de dates : aucune réactivation/modification automatique.",
  ambiguous_or_missing_link: "Lien iCal ambigu ou incomplet : décision manuelle.",
  cancelled_uid_present_again_manual_or_unknown: "UID présent, annulation manuelle ou historique incertain : décision manuelle.",
  reactivation_identity_or_dates: "Identité ou dates à vérifier avant réactivation.",
  reactivation_dates_changed: "Dates modifiées : vérifier avant réactivation.",
  manual_reactivation_source_absent: "Fiche réactivée manuellement, UID encore absent.",
  possible_replacement_uid: "Autre UID sur une période voisine : aucun transfert automatique de la fiche.",
  suspicious_source_disappearance: "Plusieurs occupations absentes simultanément : confirmation renforcée avant annulation.",
};

async function sendSyncReviews(actions, reviews, current, now) {
  const groups = new Map();
  for (const r of reviews || []) {
    if (!groups.has(r.actionId)) groups.set(r.actionId, new Set());
    groups.get(r.actionId).add(r.reason);
  }
  for (const action of actions) {
    if (!current.successfulSources.includes(action.source)) continue;
    const reasons = [...(groups.get(action.id) || [])].sort();
    if (current.suspiciousSources.includes(action.source) && current.pendingMissing.has(`${action.source}\u0000${action.uid}`)) reasons.push("suspicious_source_disappearance");
    const signature = [...new Set(reasons)].sort().join("|") || null;
    if (!signature) {
      if (action.sync_review_signature) {
        const { error } = await supabase.from("external_calendar_actions").update({sync_review_signature:null,sync_review_claimed_at:null,sync_review_sent_at:null}).eq("id",action.id).eq("sync_review_signature",action.sync_review_signature);
        if (error) throw error;
      }
      continue;
    }
    if (action.sync_review_signature === signature && action.sync_review_sent_at) continue;
    if (action.sync_review_signature === signature && action.sync_review_claimed_at && Date.parse(now)-Date.parse(action.sync_review_claimed_at)<900000) continue;
    // CAS prevents two scheduled runs from claiming the same review.
    let claim = supabase.from("external_calendar_actions").update({sync_review_signature:signature,sync_review_claimed_at:now,sync_review_sent_at:null}).eq("id",action.id).eq("is_active",true);
    claim = action.sync_review_signature == null ? claim.is("sync_review_signature",null) : claim.eq("sync_review_signature",action.sync_review_signature);
    claim = action.sync_review_claimed_at == null ? claim.is("sync_review_claimed_at",null) : claim.eq("sync_review_claimed_at",action.sync_review_claimed_at);
    const {data,error} = await claim.select("id").maybeSingle();
    if (error) throw error;
    if (!data) continue;
    const to = String(process.env.EXTERNAL_CALENDAR_ALERT_EMAIL || "lamaisonverte65@gmail.com").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new Error("Destinataire d'alerte calendrier invalide.");
    const details = [...new Set(reasons)].map(reason => `<li>${escapeHtml(REVIEW_LABELS[reason] || reason)}</li>`).join("");
    try {
      const response = await resendEmail({from:"La Maison Verte <contact@lamaisonverte65.fr>",to:[to],subject:"Calendrier externe — vérification nécessaire",html:`<h2>${escapeHtml(action.source)} : ${escapeHtml(action.start_date || "?")} → ${escapeHtml(action.end_date || "?")}</h2><p>UID : ${escapeHtml(action.uid)}</p><ul>${details}</ul>`});
      if (!response.ok) throw new Error("Envoi de l'alerte SYNC-02 refusé.");
      const {error: markError} = await supabase.from("external_calendar_actions").update({sync_review_sent_at:new Date().toISOString()}).eq("id",action.id).eq("sync_review_signature",signature).eq("sync_review_claimed_at",now);
      if (markError) throw markError;
    } catch (e) {
      await supabase.from("external_calendar_actions").update({sync_review_claimed_at:null}).eq("id",action.id).eq("sync_review_signature",signature).eq("sync_review_claimed_at",now);
      throw e;
    }
  }
}

export async function runExternalCalendarAlerts({ sendAlertEmails = false } = {}) {
  const seenAt = new Date().toISOString();
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(seenAt));
  const observed = await getCurrentExternalOccupancies();
  const persisted = await persistExternalOccupancies(occupancyRepository, observed.occupations, seenAt, observed.successfulSources, { cancelledUids: observed.cancelledUids, today });
  const current = { ...observed, ...persisted };
  const { data: linkedActions, error: linkedError } = await supabase.from("external_calendar_actions")
    .select("*").eq("is_active", true).in("action", ["convert", "split", "manual_periods"]);
  if (linkedError) throw linkedError;
  let linkedResult = null;
  let linkedFailure = null;
  try {
    linkedResult = await reconcileLinkedExternalBookings(linkedBookingRepository, linkedActions || [], current, today, seenAt);
    if (linkedResult.reviews.length) console.warn("SYNC-02 rapprochements à vérifier", JSON.stringify(linkedResult.reviews));
  } catch (error) {
    linkedFailure = error;
    console.error("SYNC-02 synchronisation des fiches:", error.message);
  }
  const { conflictResult, missingResult } = await runIndependentAlertPaths(
    async () => {
      await reconcileSuccessfulExternalSources(
        conflictRepository,
        current.successfulSources,
        seenAt,
      );
      if (!sendAlertEmails) return { claimed: 0, sent: 0, failed: 0, skipped: true };
      return await processExternalConflictAlerts({
        repository: conflictRepository,
        ownerEmail: String(process.env.EXTERNAL_CALENDAR_ALERT_EMAIL || "lamaisonverte65@gmail.com").trim().toLowerCase(),
        now: seenAt,
        sendEmail: sendConflictAlertEmail,
      });
    },
    async () => {
      if (!sendAlertEmails) return { checked: 0, missing: 0, skipped: true };
      const actions = (linkedActions || []).filter(action => !action.end_date || action.end_date > today);
      // Re-arm disappearance alerts only after the actual source UID returns.
      const returned = actions.filter(a => current.successfulSources.includes(a.source) && current.uids.has(`${a.source}\u0000${a.uid}`) && String(a.alert_status || "").startsWith("missing_"));
      for (const action of returned) {
        const {error} = await supabase.from("external_calendar_actions").update({alert_status:"ok",alert_sent_at:null}).eq("id",action.id).eq("alert_status",action.alert_status);
        if (error) throw error;
      }
      const missing = missingActionsFromSuccessfulSources(actions, current);
      const repository = alertRepository();
      const claimed = await claimMissingAlerts(repository, missing);
      if (claimed.length) {
        try {
          await sendAlertEmail(claimed);
          await repository.markSent(claimed);
        } catch (alertError) {
          await repository.release(claimed);
          throw alertError;
        }
      }
      if (!linkedFailure) await sendSyncReviews(actions, linkedResult?.reviews || [], current, seenAt);
      return { checked: (actions || []).length, missing: claimed.length };
    }
  );
  if (linkedFailure) throw linkedFailure;
  return {
    success: true,
    checked: missingResult.checked,
    missing: missingResult.missing,
    conflictAlertsSent: conflictResult.sent,
    alertEmailsSkipped: !sendAlertEmails,
    linkedBookings: linkedResult,
  };
}

export const handler = schedule("*/5 * * * *", async () => {
  const policy = externalCalendarRunPolicy();
  if (!policy.syncAllowed) {
    return { statusCode: 200, body: JSON.stringify({ skipped: true, reason: "calendar_sync_nonproduction_disabled" }) };
  }
  try {
    return { statusCode: 200, body: JSON.stringify(await runExternalCalendarAlerts({ sendAlertEmails: policy.alertEmailsAllowed })) };
  } catch (error) {
    console.error("Erreur check-external-calendar-alerts:", error);
    return { statusCode: 500, body: JSON.stringify({ error: "Vérification calendrier impossible." }) };
  }
});
