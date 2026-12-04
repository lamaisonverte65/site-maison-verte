import { isTechnicalExternalOneNight } from "./external-calendar-rules.js";

export const ADMIN_DATE_CONFLICT = "DATE_CONFLICT";
export const ADMIN_DATE_CONFLICT_MESSAGE = "Ces dates sont déjà occupées ou bloquées. Choisissez une autre période (le jour de départ peut être un jour d'arrivée).";

function queryFailed(error) {
  if (error) throw new Error(`Vérification des disponibilités impossible : ${error.message}`);
}

export async function ensureAdminPeriodAvailable(db, startDate, endDate, { excludeBookingId = null, allowMatchingExternalSource = null } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate <= startDate) {
    const e = new Error("Période invalide."); e.code = "INVALID_PERIOD"; throw e;
  }
  // Read by date intersection, not by source: Booking/Airbnb imports can also
  // occupy nights, alongside direct and personal reservations.
  const [bookings, blocks, external] = await Promise.all([
    db.from("booking_requests").select("id,start_date,end_date,status")
      .in("status", ["pending", "accepted", "deposit_paid", "paid", "fully_paid", "confirmed"])
      .lt("start_date", endDate).gt("end_date", startDate),
    db.from("calendar_blocks").select("id,start_date,end_date")
      .lt("start_date", endDate).gt("end_date", startDate),
    db.from("external_occupancies").select("source,start_date,end_date,is_current")
      .eq("is_current", true).lt("start_date", endDate).gt("end_date", startDate),
  ]);
  queryFailed(bookings.error); queryFailed(blocks.error); queryFailed(external.error);
  const bookingConflict = (bookings.data || []).some((row) => String(row.id) !== String(excludeBookingId || ""));
  const externalConflict = (external.data || []).some((row) =>
    !isTechnicalExternalOneNight(row.source, row.start_date, row.end_date)
    && !(allowMatchingExternalSource && row.source === allowMatchingExternalSource && row.start_date === startDate && row.end_date === endDate)
  );
  if (bookingConflict || (blocks.data || []).length || externalConflict) {
    const error = new Error(ADMIN_DATE_CONFLICT_MESSAGE);
    error.code = ADMIN_DATE_CONFLICT;
    throw error;
  }
}
