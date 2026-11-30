import { createClient } from "@supabase/supabase-js";
import { authorizeAdminRequest, authorizationResponse } from "./_lib/admin-auth.js";
import { validateStayTaxReview, validateTaxEventInput, isDirectTaxBooking } from "./_lib/tourist-tax-review-validation.js";

const supabase = createClient(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const json = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store, max-age=0" },
  body: JSON.stringify(body),
});

export async function handler(event) {
  if (event.httpMethod !== "POST") return json(405, { error: "Method Not Allowed" });
  const auth = await authorizeAdminRequest(event, supabase, { ownerOnly: true });
  if (!auth.ok) return authorizationResponse(auth);

  let body;
  try {
    if (String(event.body || "").length > 70000) return json(413, { error: "Saisie trop volumineuse." });
    body = JSON.parse(event.body || "{}");
  } catch { return json(400, { error: "Corps JSON invalide." }); }

  let validated;
  try { validated = validateTaxEventInput(body); }
  catch (error) { return json(400, { error: error.message }); }

  try {
    if (validated.type === "stay") {
      const { data: booking, error: bookingError } = await supabase.from("booking_requests")
        .select("id,source,tourist_tax_collector,start_date,end_date")
        .eq("id", body.bookingId).maybeSingle();
      if (bookingError) throw bookingError;
      if (!booking || !isDirectTaxBooking(booking)) return json(400, { error: "Séjour hors réservations directes admissibles." });
      let nights = [];
      if (!validated.reset) {
        try { nights = validateStayTaxReview(body, booking); }
        catch (error) { return json(400, { error: error.message }); }
      }
      const { data, error } = await supabase.from("tourist_tax_stay_review_events")
        .insert({
          booking_id: body.bookingId, action: validated.reset ? "reset" : "save",
          night_details: nights, source_confirmed: validated.reset ? false : body.sourceConfirmed,
          reason: validated.reason, created_by: auth.authUser.id,
        })
        .select("id,booking_id,action,created_at").single();
      if (error) throw error;
      return json(201, { event: data });
    }

    const reset = validated.reset;
    const { data, error } = await supabase.from("tourist_tax_official_events")
      .insert({
        exercise_year: body.year, exercise_month: body.month,
        action: reset ? "reset" : "save",
        official_amount_cents: reset ? null : body.amountCents,
        declared_date: reset ? null : (body.declaredDate || null),
        reference: reset ? null : (String(body.reference || "").trim() || null),
        reason: validated.reason, created_by: auth.authUser.id,
      })
      .select("id,exercise_year,exercise_month,action,created_at").single();
    if (error) throw error;
    return json(201, { event: data });
  } catch (error) {
    console.error("Échec enregistrement suivi taxe Aure Louron :", error);
    return json(500, { error: "Enregistrement fiscal impossible ; aucune réservation ou facture modifiée." });
  }
}
