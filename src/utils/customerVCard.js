// R32: exchange primary customer contact fields only; never export private notes,
// marketing permissions, payments or reservation history.
const clean = (value) => String(value ?? "").trim();
function textEscape(value) { return clean(value).replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,"); }
function textUnescape(value) { return clean(value).replace(/\\([nN\\;,])/g, (_, c) => c.toLowerCase() === "n" ? "\n" : c); }
function splitEscaped(value, token = ";") {
  const result = []; let current = ""; let escaping = false;
  for (const char of String(value)) {
    if (escaping) { current += "\\" + char; escaping = false; continue; }
    if (char === "\\") { escaping = true; continue; }
    if (char === token) { result.push(current); current = ""; continue; }
    current += char;
  }
  result.push(current); return result;
}
function folded(line) {
  const parts = []; let rest = line;
  // Byte limit for vCard line folding; keep UTF-8 codepoints intact.
  let part = ""; let size = 0;
  for (const c of rest) {
    const bytes = new TextEncoder().encode(c).length;
    if (size + bytes > 70) { parts.push(part); part = " " + c; size = 1 + bytes; }
    else { part += c; size += bytes; }
  }
  parts.push(part); return parts.join("\r\n");
}
export function generateCustomersVCard(customers = []) {
  return customers.filter((c) => clean(c.first_name) || clean(c.last_name)).map((c) => {
    const first = clean(c.first_name), last = clean(c.last_name);
    const fields = ["BEGIN:VCARD", "VERSION:3.0", `N:${textEscape(last)};${textEscape(first)};;;`, `FN:${textEscape([first,last].filter(Boolean).join(" "))}`];
    if (clean(c.phone)) fields.push(`TEL;TYPE=CELL:${textEscape(c.phone)}`);
    if (clean(c.email)) fields.push(`EMAIL;TYPE=INTERNET:${textEscape(c.email)}`);
    if ([c.address,c.city,c.postal_code,c.country].some(Boolean)) fields.push(`ADR;TYPE=HOME:;;${textEscape(c.address)};${textEscape(c.city)};;${textEscape(c.postal_code)};${textEscape(c.country)}`);
    if (c.id) fields.push(`X-LMV-CUSTOMER-ID:${textEscape(c.id)}`);
    fields.push("END:VCARD");
    return fields.map(folded).join("\r\n");
  }).join("\r\n") + "\r\n";
}
function decodeQP(str) {
  const compact = str.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < compact.length; i++) {
    if (compact[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(compact.slice(i+1,i+3))) {
      bytes.push(parseInt(compact.slice(i+1,i+3),16)); i += 2;
    } else bytes.push(...new TextEncoder().encode(compact[i]));
  }
  return new TextDecoder("utf-8",{fatal:false}).decode(new Uint8Array(bytes));
}
export function parseCustomersVCard(raw) {
  const input = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n/g,"\n").replace(/\r/g,"\n");
  const physical = input.split("\n"); const unfolded = [];
  for (const line of physical) {
    if (/^[ \t]/.test(line) && unfolded.length) unfolded[unfolded.length-1] += line.slice(1);
    else unfolded.push(line);
  }
  const cards = []; let card = null;
  for (let i=0; i<unfolded.length;i++) {
    const line = unfolded[i];
    if (line.toUpperCase() === "BEGIN:VCARD") { card = {}; continue; }
    if (line.toUpperCase() === "END:VCARD") {
      if (card) {
        const n = splitEscaped(card.N || "");
        const fullName = textUnescape(card.FN || "");
        let firstName = textUnescape(n[1] || ""); let lastName = textUnescape(n[0] || "");
        if (!firstName && !lastName && fullName.includes(" ")) {
          const parts = fullName.split(/\s+/); firstName = parts.shift(); lastName = parts.join(" ");
        }
        const adr = splitEscaped(card.ADR || "");
        cards.push({
          firstName, lastName, displayName: fullName,
          email: textUnescape(card.EMAIL || ""), phone: textUnescape(card.TEL || ""),
          address: textUnescape(adr[2] || ""), city: textUnescape(adr[3] || ""),
          postalCode: textUnescape(adr[5] || ""), country: textUnescape(adr[6] || ""),
          customerId: textUnescape(card["X-LMV-CUSTOMER-ID"] || ""),
        });
      }
      card = null; continue;
    }
    if (!card) continue;
    const colon = line.indexOf(":"); if (colon === -1) continue;
    const lhs = line.slice(0,colon); const key = lhs.split(";")[0].split(".").pop().toUpperCase();
    if (!["N","FN","EMAIL","TEL","ADR","X-LMV-CUSTOMER-ID"].includes(key)) continue;
    let value = line.slice(colon+1);
    if (/ENCODING=QUOTED-PRINTABLE/i.test(lhs)) {
      while (value.endsWith("=") && i+1<unfolded.length) value += "\n"+unfolded[++i];
      value = decodeQP(value);
    }
    if (!card[key] || /PREF|CELL/i.test(lhs)) card[key] = value;
  }
  return cards;
}
export function contactIdentity(c = {}) {
  const email = clean(c.email).toLowerCase();
  const raw = clean(c.phone).replace(/[^\d+]/g, "");
  let phone = raw.replace(/\D/g, "");
  if (phone.startsWith("0033")) phone = phone.slice(2);
  if (phone.startsWith("0") && phone.length === 10) phone = "33" + phone.slice(1);
  const name = clean(c.firstName ?? c.first_name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() + "|" +
    clean(c.lastName ?? c.last_name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return { email, phone, name, customerId: clean(c.customerId || c.id) };
}
// R32.2: export-only enrichment. Never infer an address from a name alone,
// a refused/cancelled request or a personal stay. No customer data is written.
const addressFields = ["address", "city", "postal_code", "country"];
const addressCore = ["address", "city", "postal_code"];
const eligibleSources = new Set(["website", "direct", "admin_client", "booking_import", "airbnb_import"]);
const eligibleStatuses = new Set(["accepted", "deposit_paid", "paid", "fully_paid", "confirmed"]);
const addressKey = (value) => clean(value).normalize("NFC").toLocaleLowerCase("fr").replace(/\s+/g, " ");

export function enrichCustomersForVCard(customers = [], bookings = []) {
  const indexed = customers.map((customer) => ({ customer, identity: contactIdentity(customer) }));
  const candidates = new Map();
  for (const booking of bookings) {
    if (!eligibleSources.has(booking.source) || !eligibleStatuses.has(booking.status)) continue;
    const address = Object.fromEntries(addressFields.map((field) => [field, clean(booking[`guest_${field}`])]));
    if (!addressCore.some((field) => address[field])) continue;
    let matches;
    if (clean(booking.customer_id)) {
      matches = indexed.filter(({ customer }) => clean(customer.id) === clean(booking.customer_id));
    } else {
      const identity = contactIdentity({ firstName: booking.guest_first_name, lastName: booking.guest_last_name,
        email: booking.guest_email, phone: booking.guest_phone });
      matches = indexed.filter(({ identity: x }) =>
        (identity.email && identity.email === x.email) || (identity.phone && identity.phone === x.phone));
      // A shared phone/email, incomplete name or conflicting identity is not sufficient.
      if (matches.length !== 1 || !clean(booking.guest_first_name) || !clean(booking.guest_last_name) ||
          !clean(matches[0].customer.first_name) || !clean(matches[0].customer.last_name) ||
          identity.name !== matches[0].identity.name) continue;
    }
    if (matches.length !== 1) continue;
    const customer = matches[0].customer;
    const list = candidates.get(customer) || [];
    list.push({ address, date: clean(booking.created_at || booking.start_date), id: clean(booking.id) });
    candidates.set(customer, list);
  }
  return customers.map((customer) => {
    const recent = (candidates.get(customer) || []).sort((a,b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))[0];
    if (!recent) return customer;
    // Do not mix different addresses. If an existing component conflicts,
    // keep the customer's address exactly as it is.
    if (addressFields.some((field) => clean(customer[field]) && recent.address[field] &&
      addressKey(customer[field]) !== addressKey(recent.address[field]))) return customer;
    // A partial existing address needs at least one matching core component
    // before we complement it (a country alone is not enough to link addresses).
    if (addressCore.some((field) => clean(customer[field])) &&
        !addressCore.some((field) => clean(customer[field]) && recent.address[field] &&
          addressKey(customer[field]) === addressKey(recent.address[field]))) return customer;
    return { ...customer, ...Object.fromEntries(addressFields.map((field) => [field, clean(customer[field]) || recent.address[field]])) };
  });
}

export function previewVCardImport(incoming = [], existing = []) {
  const identities = existing.map(contactIdentity);
  const accepted = []; const duplicates = []; const incomplete = [];
  for (const c of incoming) {
    // An exported LMV identifier can recognize an existing incomplete contact,
    // without relaxing the requirements for creating a new customer.
    const knownId = clean(c.customerId);
    if (knownId && identities.some((x) => x.customerId === knownId)) {
      duplicates.push(c); continue;
    }
    if (!clean(c.firstName) || !clean(c.lastName) || (!clean(c.email) && !clean(c.phone))) {
      incomplete.push(c); continue;
    }
    const id = contactIdentity(c);
    const duplicate = identities.find((x) =>
      (id.customerId && id.customerId === x.customerId) ||
      (id.email && x.email && id.email === x.email) ||
      (id.phone && x.phone && id.phone === x.phone) ||
      (id.name && id.name !== "|" && id.name === x.name)
    );
    if (duplicate) duplicates.push(c);
    else { accepted.push(c); identities.push(id); }
  }
  return { accepted, duplicates, incomplete };
}
