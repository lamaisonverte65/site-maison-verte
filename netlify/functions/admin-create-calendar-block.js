import { createClient } from "@supabase/supabase-js";
import { authorizeAdminRequest, authorizationResponse } from "./_lib/admin-auth.js";
import { ADMIN_PERMISSIONS } from "../../shared/adminPermissions.js";
import { ensureAdminPeriodAvailable, ADMIN_DATE_CONFLICT } from "./_lib/admin-availability.js";

const json = (statusCode, value) => ({ statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(value) });
export async function handler(event, _context, overrides = {}) {
  if (event.httpMethod !== "POST") return json(405, { error: "Method Not Allowed" });
  try {
    const db = overrides.db || createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const auth = await authorizeAdminRequest(event, db, { anyOf: [ADMIN_PERMISSIONS.manageCalendar] });
    if (!auth.ok) return authorizationResponse(auth);
    const body = JSON.parse(event.body || "{}");
    const startDate = String(body.startDate || "").slice(0, 10);
    const endDate = String(body.endDate || "").slice(0, 10);
    await ensureAdminPeriodAvailable(db, startDate, endDate);
    const { data, error } = await db.from("calendar_blocks").insert([{
      title: String(body.title || "Blocage admin").slice(0, 160),
      start_date: startDate, end_date: endDate,
      notes: String(body.notes || "").slice(0, 4000) || null,
      source: "admin", status: "blocked",
    }]).select().single();
    if (error) throw error;
    return json(201, { success: true, block: data });
  } catch (error) {
    if (error.code === ADMIN_DATE_CONFLICT) return json(409, { code: ADMIN_DATE_CONFLICT, error: error.message });
    if (error.code === "INVALID_PERIOD") return json(400, { error: error.message });
    console.error("Erreur blocage admin :", error);
    return json(500, { error: "Création de blocage impossible. Vérifier les disponibilités et réessayer." });
  }
}
