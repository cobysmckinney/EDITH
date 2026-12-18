import { isRdpName } from '../rdp-address.js';

function isLiteral(address) {
  if (address.includes(':')) return /^[a-f0-9:.]+$/i.test(address) && URL.canParse('http://[' + address + ']/');
  const parts = address.split('.');
  return parts.length === 4 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

// A bare IPv6 address always denotes the whole host. Only brackets make
// an appended port unambiguous. Main validates the split fields again.
export function splitRdpAddress(value) {
  const address = value.trim();
  const bracketed = /^\[([^\]]+)\](?::(.*))?$/.exec(address);
  if (bracketed && bracketed[1].includes(':')) return [bracketed[1], bracketed[2]];
  if (address.indexOf(':') === address.lastIndexOf(':')) return address.split(':');
  return [address];
}

export function parseRdpTarget(value, field = 3389) {
  const [address, port = field] = splitRdpAddress(value);
  if (address.length > 253 || (!isRdpName(address) && !isLiteral(address))) {
    return { error: 'Enter a computer name or IP address, such as pc.example.org or 192.0.2.1.' };
  }
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    return { error: 'Enter a port from 1 to 65535.' };
  }
  return { address, port: Number(port) };
}

export function failureNotice(phase) {
  if (phase === 'ready') return 'Windows couldn’t prepare the display. Try again or check with your administrator that the Remote Desktop control is allowed.';
  if (phase === 'signed-in') return 'The Windows client stopped unexpectedly. Reconnect to resume your work.';
  if (phase === 'connecting' || phase === 'connected') return 'The Windows client closed before sign-in finished. Check your connection and smart card, then try again.';
  return 'Remote Desktop couldn’t start. Check that your organization allows the Windows Remote Desktop control and PowerShell.';
}

// Only the Windows control's numeric OnDisconnected code crosses the pipe.
// Keep card and sign-in failures in this panel. They do not go into chat.
// https://learn.microsoft.com/windows/win32/termserv/imstscaxevents-ondisconnected
export const isCleanDisconnect = reason => reason == null || [0, 1, 2, 3].includes(reason);

export function disconnectNotice(reason) {
  if (isCleanDisconnect(reason)) return 'Disconnected.';
  let message;
  if ([260, 520, 1288, 1540].includes(reason)) message = 'Windows could not find the computer. Check its full name and your network connection.';
  else if ([264, 516, 1796].includes(reason)) message = 'Windows could not reach the computer. Check your connection and the RDP port.';
  else if ([776, 2052].includes(reason)) message = 'Check the IP address or use the full computer name.';
  else if ([1542, 1798, 6919].includes(reason)) message = 'Windows could not verify the server. Check its full name and ask your administrator to verify the certificate.';
  else if ([5639, 5895].includes(reason)) message = 'Windows policy prevented sign-in to this computer. Contact your administrator.';
  else if (reason === 6151) message = 'Windows could not reach a sign-in authority. Check your domain connection.';
  else if (reason === 2055) message = 'Sign-in failed. Confirm that your account can use Remote Desktop on this computer.';
  else if (reason === 7175) message = 'The smart card rejected the PIN. Avoid repeated attempts that could block your CAC.';
  else if (reason === 8711) message = 'Your smart card is blocked. Contact your card support office.';
  else if (reason === 3335) message = 'Your account is locked. Contact your administrator.';
  else message = 'The remote desktop disconnected.';
  return `${message} (Windows code ${reason})`;
}

// A single computer may have inventory entries with different permissions.
// Never choose one for a command on the user's behalf.
export function matchingHosts(hosts, address) {
  if (!address) return [];
  const target = address.trim().toLowerCase();
  return hosts.filter(host => host.address.toLowerCase() === target);
}
