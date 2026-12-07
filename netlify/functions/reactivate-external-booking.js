import { createClient } from "@supabase/supabase-js";
import { authorizeAdminRequest, authorizationResponse } from "./_lib/admin-auth.js";
import { canMutateReservationData } from "./_lib/business-mutation-policy.js";

const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const json = (statusCode, body) => ({ statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) });

export async function handler(event) {
  if (event.httpMethod !== "POST") return json(405, { error: "Method Not Allowed" });
  try {
    const auth = await authorizeAdminRequest(event, supabase, { ownerOnly: true });
    if (!auth.ok) return authorizationResponse(auth);
    if (!canMutateReservationData(auth)) return json(403, {error:"Droit propriétaire requis."});
    const { bookingId, updatedAt, confirm } = JSON.parse(event.body || "{}");
    if (confirm !== true || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bookingId || "") || (updatedAt != null && !Number.isFinite(Date.parse(updatedAt)))) return json(400, {error:"Confirmation ou identifiant invalide."});
    const { data, error } = await supabase.rpc("apply_external_booking_sync", {
      p_booking_id: bookingId, p_action_id: null, p_kind: "manual_restore",
      p_expected_updated_at: updatedAt || null, p_expected_status: "cancelled", p_snapshot_at: null,
    });
    if (error) throw error;
    if (data?.outcome !== "applied") return json(409, {error: data?.reason === "conflicting_occupation" ? "Conflit de dates : résoudre manuellement le conflit avant réactivation." : "Réactivation impossible : lien, période ou état à vérifier. Actualisez la fiche.", code:data?.reason || "STALE"});
    return json(200, { success: true, status: data.status, manualHold: data.manual_hold });
  } catch (error) {
    console.error("SYNC-02 réactivation manuelle:", error.message);
    return json(500, { error: "Réactivation impossible. Aucune opération financière effectuée." });
  }
}
