// Client certificates in Wingman's browser. A site that signs people in with a
// certificate (a smart card such as a CAC or PIV card, or a certificate
// installed on this computer) asks for one while the secure connection is
// made. The operating system's certificate store offers what it holds, a
// card's certificates among them, and the user picks one in the Browser
// panel. Left alone, Electron sends the first one in the store without
// asking; on a card that carries several, that is often the wrong one.
//
// The private key never leaves the store or the card: the operating system
// signs with it and asks for the card's PIN in its own window. Only the user
// chooses, because a certificate identifies them to the site. The model is
// told that a site is asking, and nothing about the certificates.
import { X509Certificate } from "node:crypto";

export const MAX_CERTIFICATE_CHOICES = 50;
const CERTIFICATE_REQUEST_ID = /^c[1-9][0-9]{0,8}$/;
const MAX_NAME = 200;
const MAX_SITE = 255;
// What a certificate may be used for (its extended key usage), in the
// panel's words. A card's certificates often share one name; this and the
// issuer tell them apart.
const USES = [
  ["1.3.6.1.5.5.7.3.2", "Website sign-in"],
  ["1.3.6.1.4.1.311.20.2.2", "Smart card logon"],
  ["1.3.6.1.5.5.7.3.4", "Email"],
];

// The Browser panel's answer to a certificate request: the request's id and
// a place among its choices, or null for none. Throws for anything else.
export function checkCertificateAnswer(requestId, index) {
  if (typeof requestId !== "string" || !CERTIFICATE_REQUEST_ID.test(requestId)) throw new Error("Invalid certificate request.");
  if (index !== null && !(Number.isSafeInteger(index) && index >= 0 && index < MAX_CERTIFICATE_CHOICES)) throw new Error("Invalid certificate choice.");
}

const text = (value) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_NAME) : "");

// The uses a certificate names, or none when it names none or cannot be read.
export function certificateUses(pem) {
  let named;
  try { named = new X509Certificate(pem).keyUsage; } catch { return []; }
  if (!Array.isArray(named)) return [];
  return USES.filter(([oid]) => named.includes(oid)).map(([, label]) => label);
}

// One certificate as the panel shows it. `certificate` is Electron's
// Certificate; `now` is in milliseconds.
export function certificateChoice(certificate, now = Date.now()) {
  const expiry = Number(certificate?.validExpiry) * 1000;
  const known = Number.isFinite(expiry) && expiry > 0;
  return {
    name: text(certificate?.subject?.commonName) || text(certificate?.subjectName) || "Unnamed certificate",
    issuer: text(certificate?.issuer?.commonName) || text(certificate?.issuerName),
    serial: text(certificate?.serialNumber).slice(0, 64),
    expires: known ? new Date(expiry).toISOString().slice(0, 10) : "",
    expired: known && expiry < now,
    uses: certificateUses(certificate?.data),
  };
}

// The certificates a site may be given, in the store's order. A choice is
// named by its place in this list.
export function certificateChoices(list, now = Date.now()) {
  return (Array.isArray(list) ? list : []).slice(0, MAX_CERTIFICATE_CHOICES).map((certificate) => certificateChoice(certificate, now));
}

// The site that asks, for display: its host, and its port unless it is 443.
// Electron names it as "host:port" or as a URL.
export function certificateSite(requested) {
  const value = typeof requested === "string" ? requested.trim() : "";
  let host = value;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try { host = new URL(value).host; } catch { host = ""; }
  }
  host = host.replace(/:443$/, "");
  return /^[A-Za-z0-9.\-:[\]_]+$/.test(host) ? host.slice(0, MAX_SITE) : "";
}

// What the model is told while a site waits for the user's choice.
export function certificateWaitNote(site) {
  return `${site || "The site"} asks for a client certificate (a smart card or a certificate on this computer) to identify the user. ` +
    "Only the user can choose one, in the Browser panel: call show for this tab and ask the user to choose it there (the computer may then ask for the card's PIN). " +
    "The page does not continue until they do; afterwards use wait_for or snapshot. Do not try to get around it.";
}
