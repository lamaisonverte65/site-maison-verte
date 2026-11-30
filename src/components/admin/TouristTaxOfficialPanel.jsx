import { useEffect, useState } from "react";
import { styles } from "./adminStyles";
import {
  saveTouristTaxOfficialAmount, resetTouristTaxOfficialAmount,
} from "../../services/touristTaxDeclarationService";

const euros = (cents) => new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(cents / 100);
function parseEuroCents(raw) {
  const text = String(raw).trim().replace(",", ".");
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error("Montant officiel invalide (0,00 autorisé).");
  const [whole, fraction = ""] = text.split(".");
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount) || amount > 999999999) throw new Error("Montant hors limites.");
  return amount;
}

export default function TouristTaxOfficialPanel({ year, month, registry, paidCents, onSaved }) {
  const official = registry?.officialEntry || null;
  const history = registry?.officialEvents || [];
  const dueCents = Number(registry?.totals?.dueTaxCents || 0);
  const unresolved = Number(registry?.totals?.needsReviewNights || 0);
  const officialCents = official?.official_amount_cents ?? null;
  const [amount, setAmount] = useState("");
  const [declaredDate, setDeclaredDate] = useState("");
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setAmount(officialCents === null ? "" : (officialCents / 100).toFixed(2));
    setDeclaredDate(official?.declared_date || "");
    setReference(official?.reference || "");
    setReason("");
    setError("");
  }, [year, month, official?.id]);

  async function save(event) {
    event.preventDefault(); setError("");
    try {
      const cents = parseEuroCents(amount);
      if (reason.trim().length < 5) throw new Error("Justification obligatoire : au moins 5 caractères.");
      if (!window.confirm("Enregistrer le montant retenu sur Aure Louron ? Le calcul réglementaire restera visible et inchangé.")) return;
      setBusy(true);
      await saveTouristTaxOfficialAmount({
        year: Number(year), month: Number(month), amountCents: cents,
        declaredDate, reference, reason: reason.trim(),
      });
      onSaved();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function reset() {
    if (reason.trim().length < 5) { setError("Justification obligatoire pour annuler le montant officiel."); return; }
    if (!window.confirm("Retirer le montant officiel enregistré ? L'historique sera conservé.")) return;
    setBusy(true); setError("");
    try { await resetTouristTaxOfficialAmount({ year: Number(year), month: Number(month), reason: reason.trim() }); onSaved(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  return <section className="lmv-tax-editor" aria-label="Rapprochement taxe Aure Louron">
    <h4 style={{ margin: "0 0 12px" }}>Rapprochement avec Aure Louron — {String(month).padStart(2, "0")}/{year}</h4>
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))", gap: 12, marginBottom: 10 }}>
      <div><small>Taxe calculée dans l'admin</small><p style={{ margin: "4px 0", fontWeight: 700 }}>{euros(dueCents)}</p></div>
      <div><small>Montant retenu sur Aure Louron</small><p style={{ margin: "4px 0", fontWeight: 700 }}>{officialCents === null ? "Non saisi" : euros(officialCents)}</p></div>
      <div><small>Prélèvements bancaires enregistrés</small><p style={{ margin: "4px 0", fontWeight: 700 }}>{euros(paidCents)}</p></div>
      <div><small>Écart officiel − calcul</small><p style={{ margin: "4px 0", fontWeight: 700 }}>{officialCents === null ? "—" : euros(officialCents - dueCents)}</p></div>
    </div>
    {unresolved > 0 && <p style={styles.error}>{unresolved} nuitée(s) nécessitent encore une correction : le calcul n'est pas définitif.</p>}
    {officialCents !== null && <p style={styles.muted}>Reste entre montant officiellement retenu et débit(s) bancaire(s) saisi(s) : <strong>{euros(officialCents - paidCents)}</strong>. Cette différence n'est pas automatiquement une dette : vérifier les dates et échéances.</p>}
    <form onSubmit={save}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(190px,1fr))", gap: 12 }}>
        <label style={styles.label}>Montant officiel retenu (€)
          <input style={styles.input} type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0,00" required />
        </label>
        <label style={styles.label}>Date de déclaration / validation
          <input style={styles.input} type="date" value={declaredDate} onChange={(e) => setDeclaredDate(e.target.value)} />
        </label>
        <label style={styles.label}>Référence Aure Louron (facultative)
          <input style={styles.input} maxLength={200} value={reference} onChange={(e) => setReference(e.target.value)} />
        </label>
      </div>
      <label style={{ ...styles.label, display: "block", marginTop: 10 }}>Motif ou explication de l'écart (historisé)
        <textarea style={{ ...styles.input, minHeight: 65, width: "100%", boxSizing: "border-box" }} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="Ex. : montant final validé par la plateforme Aure Louron" required />
      </label>
      {error && <p role="alert" style={styles.error}>{error}</p>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 12 }}>
        <button style={styles.addButton} type="submit" disabled={busy}>{busy ? "Enregistrement…" : "Enregistrer le montant Aure Louron"}</button>
        {official && <button type="button" style={styles.smallButton} disabled={busy} onClick={reset}>Annuler ce montant (historisé)</button>}
      </div>
    </form>
    {history.length > 0 && <details style={{ marginTop: 15 }}><summary style={{ cursor: "pointer" }}>Historique des montants officiels ({history.length})</summary>
      {history.map((item) => <p key={item.id} style={{ margin: "8px 0", fontSize: 13 }}>{new Date(item.created_at).toLocaleString("fr-FR")} : {item.action === "reset" ? "Montant retiré" : `${euros(item.official_amount_cents)} enregistré`} — {item.reason}</p>)}
    </details>}
    <p style={{ ...styles.muted, marginTop: 12 }}>Le montant officiel ne remplace jamais le calcul réglementaire. Le débit bancaire reste enregistré séparément dans « Prélèvements bancaires Aure Louron ».</p>
  </section>;
}
