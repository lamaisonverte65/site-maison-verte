// R32: real occupied nights use [arrival, departure) boundaries.
const ISO = /^\d{4}-\d{2}-\d{2}$/;
export function safePeriod(start, end) {
  return ISO.test(start || "") && ISO.test(end || "") && start < end;
}
export function occupiedNightInRange(start, end, unavailableDates) {
  if (!safePeriod(start, end) || !Array.isArray(unavailableDates)) return true; // fail closed
  return unavailableDates.some((date) => date >= start && date < end);
}
export function overlapsKnownEvents(start, end, events = [], excludeBookingId = null) {
  if (!safePeriod(start, end)) return true;
  return events.some((event) => {
    const props = event.extendedProps || {};
    const kind = props.type;
    if (!["booking_request", "admin_block", "external"].includes(kind)) return false;
    if (kind === "booking_request") {
      const b = props.reservation || {};
      if (excludeBookingId && String(b.id) === String(excludeBookingId)) return false;
      if (["refused", "expired", "cancelled"].includes(String(b.status || "").toLowerCase())) return false;
    }
    const first = String(kind === "booking_request" ? props.reservation?.start_date : kind === "admin_block" ? props.block?.start_date : props.start_date || event.start).slice(0, 10);
    const last = String(kind === "booking_request" ? props.reservation?.end_date : kind === "admin_block" ? props.block?.end_date : props.end_date || event.end).slice(0, 10);
    return Boolean(first && last && first < end && last > start);
  });
}
export function isAdminDateSelectionBlocked(start, end, unavailableDates, events, excludeBookingId = null) {
  if (!safePeriod(start, end)) return true;
  // When editing, the authoritative aggregate includes the reservation itself.
  // The server always performs a fresh check excluding that one reservation.
  if (excludeBookingId) return overlapsKnownEvents(start, end, events, excludeBookingId);
  return occupiedNightInRange(start, end, unavailableDates)
    || overlapsKnownEvents(start, end, events);
}
