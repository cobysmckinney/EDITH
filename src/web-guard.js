// web_fetch runs without approval, so it must not become a way into the
// user's machine or network: loopback services, the router, cloud metadata
// endpoints or anything else that is not on the public internet. Every hop's
// hostname is resolved and refused when any address it resolves to is
// private, loopback, link-local, multicast, reserved or unspecified.
//
// Node's fetch resolves the name again when it connects and offers no public
// hook to pin the vetted address without a separate HTTP client, so a
// DNS-rebinding server answering differently within milliseconds is a
// residual gap. The check runs immediately before every hop to keep it small.
import { isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { interactiveWebRoute } from "./web-routing.js";

// Names the tool this process uses for pages web_fetch does not read: Wingman's
// own browser in the desktop app; elsewhere there is none.
export function privateTargetNote() {
  const route = interactiveWebRoute();
  return `web_fetch only reads public internet addresses. If the user wants this local or private address read, ask them, or use run_shell${route ? ` or ${route.label}` : ""} with their approval.`;
}

// [first address, prefix length] in dotted form.
const PRIVATE_IPV4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function ipv4Number(address) {
  return address.split(".").reduce((value, part) => value * 256 + Number(part), 0);
}

function isPrivateIpv4(address) {
  const value = ipv4Number(address);
  return PRIVATE_IPV4.some(([base, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(ipv4Number(base) / 2 ** (32 - bits)));
}

// Eight 16-bit groups; an embedded dotted IPv4 tail becomes the last two.
function ipv6Groups(address) {
  let text = address.toLowerCase().split("%")[0];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const value = ipv4Number(dotted[1]);
    text = `${text.slice(0, -dotted[1].length)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((group) => parseInt(group, 16));
}

function embeddedIpv4(groups) {
  return `${groups[0] >> 8}.${groups[0] & 0xff}.${groups[1] >> 8}.${groups[1] & 0xff}`;
}

function isPrivateIpv6(address) {
  const groups = ipv6Groups(address);
  const [first] = groups;
  const zeroPrefix = groups.slice(0, 5).every((group) => group === 0);
  // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (deprecated compatible, includes :: and ::1).
  if (zeroPrefix && (groups[5] === 0xffff || groups[5] === 0)) return groups[5] === 0 || isPrivateIpv4(embeddedIpv4(groups.slice(6)));
  // NAT64 64:ff9b::/96 and 6to4 2002::/16 carry an IPv4 address.
  if (first === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return isPrivateIpv4(embeddedIpv4(groups.slice(6)));
  if (first === 0x2002) return isPrivateIpv4(embeddedIpv4(groups.slice(1, 3)));
  return (first & 0xfe00) === 0xfc00 // unique local fc00::/7
    || (first & 0xffc0) === 0xfe80 // link-local fe80::/10
    || (first & 0xffc0) === 0xfec0 // deprecated site-local fec0::/10
    || (first & 0xff00) === 0xff00 // multicast ff00::/8
    || (first === 0x2001 && groups[1] === 0x0db8) // documentation
    || (first === 0x100 && groups.slice(1, 4).every((group) => group === 0)); // discard 100::/64
}

export function isPrivateAddress(address) {
  const version = isIP(String(address).split("%")[0]);
  if (version === 4) return isPrivateIpv4(address);
  if (version === 6) return isPrivateIpv6(address);
  return true; // Not an address at all: refuse rather than guess.
}

async function systemLookup(hostname) {
  return dnsLookup(hostname, { all: true, verbatim: true });
}

// Resolves the URL's host and returns its addresses, or throws when any of
// them is not public. `lookup(hostname)` resolves to [{ address, family }].
export async function assertPublicUrl(url, lookup = systemLookup) {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) throw new Error(`Refused: ${url.href} has no host. ${privateTargetNote()}`);
  let addresses;
  if (isIP(hostname)) addresses = [{ address: hostname, family: isIP(hostname) }];
  else {
    try { addresses = await lookup(hostname); } catch (error) { throw new Error(`Could not resolve ${hostname}: ${error.code || error.message}`); }
  }
  if (!addresses?.length) throw new Error(`Could not resolve ${hostname}.`);
  const blocked = addresses.find(({ address }) => isPrivateAddress(address));
  if (blocked) throw Object.assign(new Error(`Refused: ${hostname} resolves to the private or local address ${blocked.address}. ${privateTargetNote()}`), { privateTarget: true });
  return addresses;
}
