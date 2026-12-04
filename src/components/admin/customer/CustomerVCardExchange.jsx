import { useRef, useState } from "react";
import { generateCustomersVCard, parseCustomersVCard, previewVCardImport, enrichCustomersForVCard } from "../../../utils/customerVCard";
import { styles } from "../adminStyles";

export default function CustomerVCardExchange({ customers = [], filteredCustomers = [], bookingRequests = [], onImport }) {
  const picker = useRef(null);
  const [preview, setPreview] = useState(null);
  const [working, setWorking] = useState(false);
  const [feedback, setFeedback] = useState("");
  function exportContacts(rows, scope) {
    if (!rows.length) { setFeedback("Aucun client à exporter."); return; }
    // Resolve against all customers, even when exporting a filtered subset.
    const enriched = new Map(enrichCustomersForVCard(customers, bookingRequests).map((c) => [c.id, c]));
    const exported = rows.map((c) => enriched.get(c.id) || c).filter((c) => String(c.first_name || "").trim() || String(c.last_name || "").trim());
    const addressCount = exported.filter((c) => [c.address, c.city, c.postal_code, c.country].some((v) => String(v || "").trim())).length;
    if (!exported.length) { setFeedback("Aucun contact avec un nom ou prénom à exporter."); return; }
    const blob = new Blob([generateCustomersVCard(exported)], { type: "text/vcard;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = `LaMaisonVerte_contacts_${scope}_${new Date().toISOString().slice(0,10)}.vcf`;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setFeedback(`${exported.length} contact(s) exporté(s) en .vcf, dont ${addressCount} avec coordonnées postales. Aucun historique de réservation n'est inclus.`);
  }
  async function loadFile(event) {
    const file = event.target.files?.[0]; event.target.value = "";
    if (!file) return;
    setPreview(null); setFeedback("");
    if (file.size > 8 * 1024 * 1024) { setFeedback("Fichier trop volumineux (maximum 8 Mo)."); return; }
    try {
      const text = await file.text();
      const contacts = parseCustomersVCard(text);
      if (!contacts.length || contacts.length > 3000) throw new Error("Fichier VCF vide ou trop volumineux (maximum 3 000 fiches).");
      setPreview({ fileName: file.name, ...previewVCardImport(contacts, customers) });
    } catch (error) { setFeedback(`Import impossible : ${error.message}`); }
  }
  async function confirmImport() {
    if (!preview?.accepted.length || working) return;
    if (!window.confirm(`Créer ${preview.accepted.length} nouvelle(s) fiche(s) client dans La Maison Verte ? Les doublons seront ignorés et aucune fiche existante ne sera écrasée.`)) return;
    setWorking(true); setFeedback("");
    try {
      const result = await onImport(preview.accepted);
      setFeedback(`${result.added} fiche(s) créée(s). ${result.skipped || 0} doublon(s) supplémentaire(s) ignoré(s).`);
      setPreview(null);
    } catch (error) { setFeedback(`Import interrompu : ${error.message}. Vérifier les fiches avant de relancer.`); }
    finally { setWorking(false); }
  }
  return (
    <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 7 }}>
      <button type="button" style={styles.smallButton} onClick={() => exportContacts(filteredCustomers, "filtres")}>Exporter filtrés (.vcf)</button>
      <button type="button" style={styles.smallButton} onClick={() => exportContacts(customers, "tous")}>Exporter tous (.vcf)</button>
      <button type="button" style={styles.smallButton} onClick={() => picker.current?.click()}>Importer du téléphone (.vcf)</button>
      <input ref={picker} type="file" accept=".vcf,text/vcard,text/x-vcard" onChange={loadFile} style={{ display: "none" }} />
      {feedback && <span role="status" style={{ fontSize: 12 }}>{feedback}</span>}
      {preview && (
        <div style={{ flexBasis: "100%", padding: 12, border: "1px solid #cbd5e1", borderRadius: 10, background: "#f8fafc" }}>
          <strong>{preview.fileName}</strong>
          <p style={{ margin: "5px 0", fontSize: 13 }}>{preview.accepted.length} nouveaux · {preview.duplicates.length} doublons ignorés · {preview.incomplete.length} fiches incomplètes ignorées.</p>
          <p style={{ margin: "5px 0", fontSize: 12 }}>Importe uniquement nom, prénom, téléphone, email et adresse. Ne change pas le consentement marketing. Les doublons ne sont ni modifiés ni remplacés.</p>
          {preview.accepted.length > 0 && (
            <div style={{ maxHeight: 120, overflow: "auto", fontSize: 12, marginBottom: 6 }}>
              {preview.accepted.slice(0, 30).map((c,i) => <div key={i}>{c.firstName} {c.lastName} — {[c.phone,c.email].filter(Boolean).join(" · ")}</div>)}
              {preview.accepted.length > 30 && <div>… et {preview.accepted.length - 30} autres</div>}
            </div>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" disabled={working || !preview.accepted.length} style={styles.addButton} onClick={confirmImport}>{working ? "Import…" : `Importer ${preview.accepted.length} nouveaux`}</button>
            <button type="button" disabled={working} style={styles.smallButton} onClick={() => setPreview(null)}>Annuler</button>
          </div>
        </div>
      )}
    </div>
  );
}
