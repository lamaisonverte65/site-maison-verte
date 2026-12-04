// Historique visible uniquement dans le calendrier administratif, sans occupation.
export function isCalendarHistory(status) {
  return status === "cancelled" || status === "refused";
}

export function calendarHistoryLabel(status) {
  return status === "cancelled" ? "Annulée" : status === "refused" ? "Refusée" : "";
}
