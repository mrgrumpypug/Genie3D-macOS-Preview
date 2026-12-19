// Addressed, direct-only transport. No directory, DNS discovery service, STUN or relay.
export const DIRECT_PREFIX = 'direct:';
export interface KnownDirectComputer {
  service?: string;
  desktopPublicKey?: string;
  tlsPin?: string;
}
export function directAddress(value: string): string {
  const url = new URL(value.startsWith(DIRECT_PREFIX) ? value.slice(DIRECT_PREFIX.length) : value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Enter the computer HTTPS address shown in Genie3D.');
  }
  return url.origin;
}
export function formatDirectInvitation(base: string, value: { address: string; code: string; publicKey: string; tlsPin?: string }): string {
  const url = new URL(base);
  const params = new URLSearchParams({
    v: '1',
    address: directAddress(value.address),
    code: value.code,
    key: value.publicKey,
    ...(value.tlsPin ? { tls: value.tlsPin } : {}),
  });
  url.hash = params.toString();
  return url.toString();
}
export function directInvitation(input: string, address = '', known?: KnownDirectComputer): { service: string; code: string; publicKey: string; tlsPin?: string } {
  let code = input, publicKey = '', tlsPin = '';
  const manual = /^(https:\/\/\S+)\s+([A-Za-z2-9 -]+)$/.exec(input.trim());
  if (manual) { address = manual[1]; code = manual[2]; }
  else if (input.startsWith('https://')) {
    const url = new URL(input), fields = new URLSearchParams(url.hash.slice(1));
    address = fields.get('address') || '';
    code = fields.get('code') || '';
    publicKey = fields.get('key') || '';
    tlsPin = fields.get('tls') || '';
    if (fields.has('v') && fields.get('v') !== '1') throw new Error('This connection invitation needs a newer Companion app.');
  } else if (!address && known?.service) {
    address = directAddress(known.service);
    publicKey = known.desktopPublicKey || '';
    tlsPin = known.tlsPin || '';
  }
  if (!address) throw new Error('Scan the desktop QR or enter its HTTPS address and pairing code. A code alone cannot locate the computer without a directory.');
  if (!publicKey && known?.desktopPublicKey && (!known.service || directAddress(known.service) === directAddress(address))) {
    publicKey = known.desktopPublicKey;
    if (!tlsPin && known.tlsPin) tlsPin = known.tlsPin;
  }
  code = code.replace(/[ -]/g, '').toUpperCase();
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(code)) throw new Error('Enter the eight-character pairing code.');
  if (publicKey && !/^[A-Za-z0-9+/]{87}=$/.test(publicKey)) throw new Error('Invalid desktop public key.');
  if (tlsPin && (!/^[a-f0-9]{64}$/.test(tlsPin) || !publicKey)) throw new Error('Invalid pinned connection invitation.');
  return { service: DIRECT_PREFIX + directAddress(address), code, publicKey, ...(tlsPin ? { tlsPin } : {}) };
}
