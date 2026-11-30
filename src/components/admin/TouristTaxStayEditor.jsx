import { useEffect, useState } from "react";
import { styles } from "./adminStyles";
import {
  saveTouristTaxStayReview, resetTouristTaxStayReview,
} from "../../services/touristTaxDeclarationService";

function euroToCents(value) {
  const text = String(value || "").trim().replace(",", ".");
  if (!text) return null;
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error("Prix de nuitée : montant invalide.");
  const [whole, decimal = ""] = text.split(".");
  const cents = Number(whole) * 100 + Number(decimal.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents > 100000000) throw new Error("Prix de nuitée hors limites.");
  return cents;
}

const input = { ...styles.input, minWidth: 0, width: "100%", boxSizing: "border-box" };
const label = { ...styles.label, minWidth: 0, marginTop: 0 };

export default function TouristTaxStayEditor({ stay, rows, history, onSaved, onClose }) {
  const latest = history[0] || null;
  const active = latest?.action === "save";
  const [nights, setNights] = useState([]);
  const [sourceConfirmed, setSourceConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const fromHistory = active ? new Map((latest.night_details || []).map((n) => [n.date, n])) : new Map();
    const values = rows.map((row) => {
      const existing = fromHistory.get(row.nightDate);
      if (existing) return {
        date: existing.date, performed: existing.performed,
        adults: String(existing.adults), minors: String(existing.minors),
        taxablePeople: String(existing.taxablePeople),
        price: existing.accommodationCents == null ? "" : (existing.accommodationCents / 100).toFixed(2),
      };
      const adults = row.adultsCount == null ? "" : String(row.adultsCount);
      return {
        date: row.nightDate, performed: row.dueStatus !== "cancelled" && row.dueStatus !== "excluded",
        adults, minors: row.childrenCount == null ? "" : String(row.childrenCount),
        taxablePeople: row.taxablePeople == null ? "" : String(row.taxablePeople),
        price: row.accommodationCents == null ? "" : (row.accommodationCents / 100).toFixed(2),
      };
    });
    setNights(values);
    setSourceConfirmed(active ? latest.source_confirmed : !rows.some((row) => row.sourceNeedsConfirmation));
    setReason("");
    setError("");
  }, [stay.id, rows, latest?.id]);

  function updateNight(index, key, value) {
    setNights((current) => current.map((night, idx) => idx === index ? { ...night, [key]: value } : night));
  }

  function getNights() {
    return nights.map((n) => {
      const adults = Number(n.adults);
      const minors = Number(n.minors);
      const taxablePeople = Number(n.taxablePeople);
      if (![n.adults, n.minors, n.taxablePeople].every((v) => /^\d+$/.test(String(v)))) {
        throw new Error(`Renseigner les adultes, les mineurs et les adultes taxables pour la nuit du ${n.date}.`);
      }
      if (!Number.isInteger(adults) || !Number.isInteger(minors) || !Number.isInteger(taxablePeople)
        || adults < 0 || minors < 0 || adults + minors > 4 || taxablePeople > adults
        || (n.performed && adults < 1)) {
        throw new Error(`Effectifs incohérents pour la nuit du ${n.date}.`);
      }
      return {
        date: n.date, performed: n.performed, adults, minors, taxablePeople,
        accommodationCents: euroToCents(n.price),
      };
    });
  }

  async function submit(event) {
    event.preventDefault();
    setError("");
    try {
      if (reason.trim().length < 5) throw new Error("Indiquer une justification (au moins 5 caractères).");
      const selectedNights = getNights();
      if (!sourceConfirmed) throw new Error("Confirmer que la taxe de ce séjour relève bien de La Maison Verte.");
      if (!window.confirm("Enregistrer ces corrections fiscales ? Le contrat, la facture et les paiements resteront inchangés.")) return;
      setBusy(true);
      await saveTouristTaxStayReview({ bookingId: stay.id, nights: selectedNights, sourceConfirmed, reason: reason.trim() });
      onSaved();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function reset() {
    setError("");
    if (reason.trim().length < 5) { setError("Justification obligatoire pour annuler une correction."); return; }
    if (!window.confirm("Revenir au calcul fiscal initial ? L'historique des corrections restera conservé.")) return;
    setBusy(true);
    try { await resetTouristTaxStayReview({ bookingId: stay.id, reason: reason.trim() }); onSaved(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  return <section className="lmv-tax-editor" aria-label={`Correction de taxe de séjour : ${stay.guestName}`}>
    <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
      <h4 style={{ margin: 0 }}>Corriger le séjour — {stay.guestName}</h4>
      <button style={styles.smallButton} type="button" onClick={onClose}>Fermer</button>
    </div>
    <p style={styles.muted}>Chaque ligne correspond à une nuit d'hébergement. La date de départ n'est pas comptée. Décoche une nuit non effectuée. Les prix ne sont nécessaires que pour les périodes au tarif proportionnel (non classé).</p>
    <form onSubmit={submit}>
      <div className="lmv-tax-nights">
        <div className="lmv-tax-night lmv-tax-night-head" aria-hidden="true"><strong>Nuit</strong><strong>Effectuée</strong><strong>Adultes</strong><strong>Mineurs</strong><strong>Adultes taxables</strong><strong>Prix (€), si requis</strong></div>
        {nights.map((n, idx) => <div className="lmv-tax-night" key={n.date}>
          <strong>{n.date}</strong>
          <label><span className="lmv-tax-mobile-label">Effectuée</span><input type="checkbox" checked={n.performed} onChange={(e) => updateNight(idx, "performed", e.target.checked)} /></label>
          <label><span className="lmv-tax-mobile-label">Adultes</span><input aria-label={`Adultes ${n.date}`} style={input} type="number" min="0" max="4" step="1" value={n.adults} onChange={(e) => updateNight(idx, "adults", e.target.value)} required /></label>
          <label><span className="lmv-tax-mobile-label">Mineurs</span><input aria-label={`Mineurs ${n.date}`} style={input} type="number" min="0" max="4" step="1" value={n.minors} onChange={(e) => updateNight(idx, "minors", e.target.value)} required /></label>
          <label><span className="lmv-tax-mobile-label">Adultes taxables</span><input aria-label={`Adultes taxables ${n.date}`} style={input} type="number" min="0" max="4" step="1" value={n.taxablePeople} onChange={(e) => updateNight(idx, "taxablePeople", e.target.value)} required /></label>
          <label><span className="lmv-tax-mobile-label">Prix de nuit (€)</span><input aria-label={`Prix ${n.date}`} style={input} type="text" inputMode="decimal" placeholder="Facultatif si classé" value={n.price} onChange={(e) => updateNight(idx, "price", e.target.value)} /></label>
        </div>)}
      </div>
      <label style={{ ...label, display: "flex", alignItems: "center", flexDirection: "row", gap: 8, marginTop: 15 }}>
        <input type="checkbox" checked={sourceConfirmed} onChange={(e) => setSourceConfirmed(e.target.checked)} />
        Je confirme que La Maison Verte est responsable de la taxe de séjour de cette réservation (pas une taxe reversée par une plateforme).
      </label>
      <label style={{ ...label, display: "block", marginTop: 12 }}>Motif de la correction (historisé)
        <textarea style={{ ...input, minHeight: 65 }} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex. : effectif réel vérifié après le séjour" required />
      </label>
      {error && <p role="alert" style={styles.error}>{error}</p>}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 12 }}>
        <button type="submit" style={styles.addButton} disabled={busy}>{busy ? "Enregistrement…" : "Enregistrer le calcul corrigé"}</button>
        {active && <button type="button" style={styles.smallButton} disabled={busy} onClick={reset}>Annuler la correction (historisée)</button>}
      </div>
    </form>
    {!!history.length && <details style={{ marginTop: 18 }}><summary style={{ cursor: "pointer" }}>Historique des corrections ({history.length})</summary>
      {history.map((item) => <p key={item.id} style={{ margin: "8px 0", fontSize: 13 }}>{new Date(item.created_at).toLocaleString("fr-FR")} — {item.action === "reset" ? "Retour au calcul initial" : "Correction enregistrée"} : {item.reason}</p>)}
    </details>}
    <p style={{ ...styles.muted, marginTop: 12 }}>Ces changements concernent uniquement le registre fiscal. Le prix du séjour, les factures et l'encaissement client ne sont pas modifiés.</p>
  </section>;
}
