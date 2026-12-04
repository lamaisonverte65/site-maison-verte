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
    async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(12000), cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      const count = validateExternalCalendarText(text);
      const parsed = ical.sync.parseICS(text);
      if (Object.values(parsed).filter(e => e?.type === "VEVENT").length !== count) throw new Error("VEVENT iCal incomplets ou UID ambigus");
      return parsed;
    },
    toDateString,
    (error) => console.error("Erreur lecture ICS alerte:", error.message),
  );
  const { uids, occupations, successfulSources } = result;
  if (!successfulSources.length) throw new Error("Toutes les sources iCal externes sont indisponibles.");
  return { uids, occupations, successfulSources };
}

const occupancyRepository = {
  async upsertOccupancies(rows) {
    const { error } = await supabase.from("external_occupancies")
      .upsert(rows, { onConflict: "source,external_uid" });
    if (error) throw error;
  },
  async retireUnseenOccupancies(source, seenAt) {
    const { error } = await supabase.from("external_occupancies")
      .update({ is_current: false, updated_at: seenAt })
      .eq("source", source)
      .eq("is_current", true)
      .lt("last_seen_at", seenAt);
    if (error) throw error;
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
      const { data, error } = await supabase.from("booking_requests").select("id,source,status,start_date,end_date,nights,updated_at").in("id", ids.slice(i, i + 100));
      if (error) throw error;
      rows.push(...(data || []));
    }
    return rows;
  },
  async updateBooking(change, now) {
    const b = change.booking;
    // Optimistic guard: do not overwrite a concurrent manual edit.
    let query = supabase.from("booking_requests").update({ ...change.patch, updated_at: now,
      ...(change.kind === "cancel" ? { cancelled_at: now } : {}) })
      .eq("id", b.id).eq("source", b.source).eq("status", b.status).eq("start_date", b.start_date).eq("end_date", b.end_date);
    query = b.updated_at ? query.eq("updated_at", b.updated_at) : query.is("updated_at", null);
    const { data, error } = await query.select("id").maybeSingle();
    if (error) throw error;
    return Boolean(data);
  },
  async logChange(change, now) {
    const { error } = await supabase.from("booking_events").insert({
      booking_request_id: change.booking.id,
      event_type: change.kind === "cancel" ? "external_calendar_booking_cancelled" : "external_calendar_booking_dates_changed",
      label: change.kind === "cancel" ? "Annulation externe iCal" : "Modification des dates iCal",
      message: "Synchronisation automatique de la réservation externe liée.",
      actor: "system",
      metadata: { source: change.action.source, external_uid: change.action.uid, previous: { start_date: change.booking.start_date, end_date: change.booking.end_date, status: change.booking.status }, changes: change.patch, synchronized_at: now },
    });
    if (error) console.error("SYNC-01 historique:", error.message);
  },
  async updateActionDates(change, now) {
    const { error } = await supabase.from("external_calendar_actions")
      .update({ start_date: change.patch.start_date, end_date: change.patch.end_date, updated_at: now })
      .eq("id", change.action.id).eq("source", change.action.source).eq("uid", change.action.uid).eq("is_active", true);
    if (error) throw error;
  },
};

export async function runExternalCalendarAlerts({ sendAlertEmails = false } = {}) {
  const current = await getCurrentExternalOccupancies();
  const seenAt = new Date().toISOString();
  await persistExternalOccupancies(
    occupancyRepository,
    current.occupations,
    seenAt,
    current.successfulSources,
  );
  const { data: linkedActions, error: linkedError } = await supabase.from("external_calendar_actions")
    .select("*").eq("is_active", true).in("action", ["convert", "split", "manual_periods"]);
  if (linkedError) throw linkedError;
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(seenAt));
  let linkedResult = null;
  let linkedFailure = null;
  try {
    linkedResult = await reconcileLinkedExternalBookings(linkedBookingRepository, linkedActions || [], current, today, seenAt);
    if (linkedResult.reviews.length) console.warn("SYNC-01 rapprochements à vérifier", JSON.stringify(linkedResult.reviews));
  } catch (error) {
    linkedFailure = error;
    console.error("SYNC-01 synchronisation des fiches:", error.message);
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
