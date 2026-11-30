import { getStayNightKeys } from "./tourist-tax-rules.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER = /^(0|[1-9]\d*)$/;

export function validTaxDate(value) {
  const text = String(value || "");
  if (!DATE.test(text)) return false;
  const date = new Date(`${text}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

export function validTaxPeriod(year, month) {
  return Number.isInteger(year) && year >= 2026 && year <= 2100 && Number.isInteger(month) && month >= 1 && month <= 12;
}

export function isDirectTaxBooking(booking) {
  const source = String(booking?.source || "").toLowerCase().trim();
  const collector = String(booking?.tourist_tax_collector || "").toLowerCase().trim();
  if (collector === "platform") return false;
  return ["website", "direct", "admin_client"].includes(source)
    || (!source && collector === "la_maison_verte");
}

function intBetween(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

export function validateStayTaxReview(body, booking) {
  if (!booking || !isDirectTaxBooking(booking)) throw new Error("Réservation hors du registre fiscal direct.");
  if (typeof body.sourceConfirmed !== "boolean") throw new Error("Confirmation de la source manquante.");
  if (!Array.isArray(body.nights)) throw new Error("Détail des nuitées manquant.");
  const expected = getStayNightKeys(booking.start_date, booking.end_date);
  if (expected.length < 1 || expected.length > 366 || body.nights.length !== expected.length) {
    throw new Error("Nuitées différentes de la période de réservation. Corriger la réservation pour changer les dates hors séjour.");
  }
  const seen = new Set();
  const normalized = body.nights.map((n) => {
    if (!n || typeof n !== "object" || !expected.includes(n.date) || seen.has(n.date)) {
      throw new Error("Date de nuitée absente, répétée ou hors séjour.");
    }
    seen.add(n.date);
    if (typeof n.performed !== "boolean") throw new Error("Indiquer si chaque nuit a réellement été effectuée.");
    if (!intBetween(n.adults, 0, 4) || !intBetween(n.minors, 0, 4)
      || !intBetween(n.taxablePeople, 0, 4) || n.adults + n.minors > 4
      || n.taxablePeople > n.adults || (n.performed && n.adults < 1)) {
      throw new Error("Occupants, mineurs ou adultes taxables incohérents.");
    }
    const price = n.accommodationCents;
    if (price !== null && price !== undefined && (!intBetween(price, 0, 100000000))) {
      throw new Error("Prix de nuitée invalide (centimes entiers attendus).");
    }
    return {
      date: n.date, performed: n.performed, adults: n.adults, minors: n.minors,
      taxablePeople: n.taxablePeople, accommodationCents: price ?? null,
    };
  });
  return normalized.sort((a, b) => a.date.localeCompare(b.date));
}

export function validateTaxEventInput(body) {
  if (typeof body !== "object" || !body) throw new Error("Requête invalide.");
  const reason = String(body.reason || "").trim();
  if (reason.length < 5 || reason.length > 500) throw new Error("Justification obligatoire (5 à 500 caractères).");
  if (body.action === "save_stay" || body.action === "reset_stay") {
    if (!UUID.test(String(body.bookingId || ""))) throw new Error("Réservation invalide.");
    return { type: "stay", reason, reset: body.action === "reset_stay" };
  }
  if (body.action === "save_official" || body.action === "reset_official") {
    const year = body.year;
    const month = body.month;
    if (!validTaxPeriod(year, month)) throw new Error("Mois ou exercice invalide.");
    if (body.action === "save_official") {
      if (!intBetween(body.amountCents, 0, 999999999)) throw new Error("Montant officiel invalide.");
      if (body.declaredDate && !validTaxDate(body.declaredDate)) throw new Error("Date de déclaration invalide.");
      if (String(body.reference || "").length > 200) throw new Error("Référence trop longue.");
    }
    return { type: "official", reason, reset: body.action === "reset_official" };
  }
  throw new Error("Action fiscale inconnue.");
}
