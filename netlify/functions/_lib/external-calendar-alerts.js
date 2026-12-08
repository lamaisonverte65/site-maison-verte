import { createHash } from "node:crypto";
import { emailAutomationAllowed, isKnownLiveDeployment } from "./email-delivery-policy.js";

// La mise à jour des occupations est réservée au déploiement public canonique.
// La permission de synchroniser est indépendante de celle d'envoyer des emails.
export function externalCalendarRunPolicy(env = process.env) {
  const syncAllowed = isKnownLiveDeployment(env);
  return {
    syncAllowed,
    alertEmailsAllowed: syncAllowed && emailAutomationAllowed(env),
  };
}

// Une source indisponible ne peut jamais prouver la disparition d'un UID.
export function missingActionsFromSuccessfulSources(actions, { uids, successfulSources, confirmedMissing }) {
  const checked = new Set((successfulSources || []).map((value) => String(value || "").toLowerCase()));
  const present = uids || new Set();
  return (actions || []).filter((action) => {
    const source = String(action?.source || "").toLowerCase();
    return checked.has(source)
      && action.uid
      && !present.has(`${source}\u0000${action.uid}`)
      && confirmedMissing?.has(`${source}\u0000${action.uid}`)
      && action.alert_status !== "missing_alerted";
  });
}

export async function claimMissingAlerts(repository, actions) {
  const results = await Promise.all((actions || []).map(async (action) => (
    await repository.claim(action) ? action : null
  )));
  return results.filter(Boolean);
}

// Diagnostic only. Do not retain the raw feed, URL, guest details or plain UIDs.
// Full SHA-256 UID hashes allow comparison across successive snapshots.
export function summarizeExternalFeed(rawText, parsedEvents) {
  const sha256 = value => createHash("sha256").update(String(value)).digest("hex");
  const entries = Object.values(parsedEvents || {}).filter(event => event?.type === "VEVENT").map(event => ({
    uidHash: sha256(event.uid || ""),
    cancelled: String(event.status || "").toUpperCase() === "CANCELLED",
  })).sort((a, b) => a.uidHash.localeCompare(b.uidHash));
  return { sha256: sha256(rawText), eventCount: entries.length, entries };
}

export async function collectExternalCalendarFeeds(
  sources,
  fetchEvents,
  toDateString,
  onSourceError = () => {},
) {
  const uids = new Set();
  const occupations = [];
  const cancelledUids = new Set();
  const successfulSources = [];

  for (const sourceConfig of sources || []) {
    try {
      const events = await fetchEvents(sourceConfig.url, sourceConfig.source);
      const sourceUids = [];
      const sourceOccupations = [];
      const sourceCancelled = [];
      const seen = new Set();
      for (const key in events) {
        const event = events[key];
        if (!event || event.type !== "VEVENT") continue;
        if (!event.uid) throw new Error("VEVENT sans UID");
        const uid = String(event.uid);
        if (seen.has(uid)) throw new Error("UID iCal ambigu");
        seen.add(uid);
        if (String(event.status || "").toUpperCase() === "CANCELLED") { sourceCancelled.push(`${sourceConfig.source}\u0000${uid}`); continue; }
        const startDate = toDateString(event.start);
        const endDate = toDateString(event.end);
        if (!startDate || !endDate || endDate <= startDate) throw new Error("VEVENT aux dates invalides");
        sourceUids.push(`${sourceConfig.source}\u0000${uid}`);
        sourceOccupations.push({
          source: sourceConfig.source,
          external_uid: uid,
          start_date: startDate,
          end_date: endDate,
        });
      }
      sourceUids.forEach((uid) => uids.add(uid));
      sourceCancelled.forEach(uid => cancelledUids.add(uid));
      occupations.push(...sourceOccupations);
      successfulSources.push(sourceConfig.source);
    } catch (error) {
      onSourceError(error, sourceConfig.source);
    }
  }

  return { uids, occupations, successfulSources, cancelledUids };
}

export async function runIndependentAlertPaths(runConflictChecks, runMissingChecks) {
  const errors = [];
  let conflictResult;
  let missingResult;

  try {
    conflictResult = await runConflictChecks();
  } catch (error) {
    errors.push(error);
  }

  try {
    missingResult = await runMissingChecks();
  } catch (error) {
    errors.push(error);
  }

  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, "External calendar alert checks failed.");
  }
  return { conflictResult, missingResult };
}

// Atomic snapshot adapter: no retirement from a single successful read.
export async function persistExternalOccupancies(repository, occupations, seenAt, successfulSources = [], { cancelledUids = new Set(), today } = {}) {
  const acceptedSources = [], confirmedMissing = new Set(), pendingMissing = new Set(), reviews = [];
  for (const source of [...new Set(successfulSources)]) {
    if (!["booking", "airbnb"].includes(source)) continue;
    const rows = occupations.filter(o => o.source === source).map(o => ({ external_uid: o.external_uid, start_date: o.start_date, end_date: o.end_date }));
    const prefix = `${source}\u0000`;
    const explicit = [...cancelledUids].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
    const result = await repository.applySnapshot(source, rows, explicit, seenAt, today);
    if (!result?.accepted) continue; // An older/concurrent snapshot is not authoritative.
    acceptedSources.push(source);
    for (const uid of result.confirmed_missing || []) confirmedMissing.add(prefix + uid);
    for (const uid of result.pending_missing || []) pendingMissing.add(prefix + uid);
    if (result.suspicious) reviews.push(source);
  }
  return { successfulSources: acceptedSources, confirmedMissing, pendingMissing, suspiciousSources: reviews };
}
