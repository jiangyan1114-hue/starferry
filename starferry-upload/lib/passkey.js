// Passkeys (WebAuthn): sign in with the device's fingerprint / face / PIN instead of a password.
// Registration stores the credential's public key; sign-in checks a signature over a one-time challenge.
// Attestation is not checked (we ask for "none"): we only need the key, not proof of the device model.

const enc = new TextEncoder();

export function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64url(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

// Minimal CBOR decoder: enough for attestation objects and COSE keys. Returns [value, nextOffset].
function cbor(buf, pos = 0) {
  const first = buf[pos++];
  const major = first >> 5;
  let len = first & 31;
  if (len === 24) len = buf[pos++];
  else if (len === 25) { len = (buf[pos] << 8) | buf[pos + 1]; pos += 2; }
  else if (len === 26) { len = ((buf[pos] << 24) >>> 0) + (buf[pos + 1] << 16) + (buf[pos + 2] << 8) + buf[pos + 3]; pos += 4; }
  else if (len > 26) throw new Error('unsupported cbor length');
  switch (major) {
    case 0: return [len, pos];
    case 1: return [-1 - len, pos];
    case 2: return [buf.slice(pos, pos + len), pos + len];
    case 3: return [new TextDecoder().decode(buf.slice(pos, pos + len)), pos + len];
    case 4: { const a = []; for (let i = 0; i < len; i++) { let v; [v, pos] = cbor(buf, pos); a.push(v); } return [a, pos]; }
    case 5: { const m = new Map(); for (let i = 0; i < len; i++) { let k, v; [k, pos] = cbor(buf, pos); [v, pos] = cbor(buf, pos); m.set(k, v); } return [m, pos]; }
    case 7: return [len === 20 ? false : len === 21 ? true : null, pos];
    default: throw new Error('unsupported cbor type');
  }
}

// authenticatorData: rpIdHash(32) flags(1) signCount(4) [aaguid(16) credIdLen(2) credId coseKey]
function parseAuthData(ad) {
  if (ad.length < 37) throw new Error('authData too short');
  const flags = ad[32];
  const out = {
    rpIdHash: ad.slice(0, 32),
    up: !!(flags & 0x01), uv: !!(flags & 0x04), at: !!(flags & 0x40),
    signCount: ((ad[33] << 24) >>> 0) + (ad[34] << 16) + (ad[35] << 8) + ad[36],
  };
  if (out.at) {
    const idLen = (ad[53] << 8) | ad[54];
    out.credId = ad.slice(55, 55 + idLen);
    out.coseKey = cbor(ad, 55 + idLen)[0];
  }
  return out;
}

function coseToJwk(m) {
  const kty = m.get(1), alg = m.get(3);
  if (kty === 2 && alg === -7 && m.get(-1) === 1) {
    return { alg: -7, jwk: { kty: 'EC', crv: 'P-256', x: b64url(m.get(-2)), y: b64url(m.get(-3)), ext: true } };
  }
  if (kty === 3 && alg === -257) {
    return { alg: -257, jwk: { kty: 'RSA', n: b64url(m.get(-1)), e: b64url(m.get(-2)), alg: 'RS256', ext: true } };
  }
  throw new Error('unsupported key type');
}

const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

async function checkClientData(clientDataB64, type, challenge, origin) {
  const raw = fromB64url(clientDataB64);
  const c = JSON.parse(new TextDecoder().decode(raw));
  if (c.type !== type) throw new Error('wrong ceremony type');
  if (c.challenge !== challenge) throw new Error('challenge mismatch');
  if (c.origin !== origin) throw new Error('origin mismatch');
  return raw;
}

async function checkFlags(ad, rpId) {
  if (!sameBytes(ad.rpIdHash, await sha256(enc.encode(rpId)))) throw new Error('rpId mismatch');
  if (!ad.up) throw new Error('user not present');
  if (!ad.uv) throw new Error('user not verified');
}

// Registration response -> { id, publicKey (JWK JSON), alg, signCount }.
export async function verifyRegistration(cred, { challenge, origin, rpId }) {
  await checkClientData(cred.clientDataJSON, 'webauthn.create', challenge, origin);
  const att = cbor(fromB64url(cred.attestationObject))[0];
  const ad = parseAuthData(att.get('authData'));
  await checkFlags(ad, rpId);
  if (!ad.credId || !ad.coseKey) throw new Error('no credential data');
  const id = b64url(ad.credId);
  if (cred.id && cred.id !== id) throw new Error('credential id mismatch');
  const { alg, jwk } = coseToJwk(ad.coseKey);
  return { id, publicKey: JSON.stringify(jwk), alg, signCount: ad.signCount };
}

// ECDSA signatures come DER-encoded; WebCrypto wants raw r||s (32 bytes each for P-256).
function derToRaw(der) {
  let p = 2;
  if (der[1] & 0x80) p += der[1] & 0x7f;
  const part = () => {
    const len = der[p + 1];
    let v = der.slice(p + 2, p + 2 + len);
    p += 2 + len;
    while (v.length > 32 && v[0] === 0) v = v.slice(1);
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const r = part(), s = part();
  const raw = new Uint8Array(64);
  raw.set(r); raw.set(s, 32);
  return raw;
}

// Sign-in response checked against the stored key -> new signCount.
export async function verifyAssertion(cred, stored, { challenge, origin, rpId }) {
  const clientRaw = await checkClientData(cred.clientDataJSON, 'webauthn.get', challenge, origin);
  const adRaw = fromB64url(cred.authenticatorData);
  const ad = parseAuthData(adRaw);
  await checkFlags(ad, rpId);
  const signed = new Uint8Array(adRaw.length + 32);
  signed.set(adRaw);
  signed.set(await sha256(clientRaw), adRaw.length);
  const jwk = JSON.parse(stored.public_key);
  const sig = fromB64url(cred.signature);
  let ok;
  if (stored.alg === -7) {
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(sig), signed);
  } else if (stored.alg === -257) {
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, signed);
  } else throw new Error('unsupported alg');
  if (!ok) throw new Error('bad signature');
  // A counter that goes backwards means a cloned authenticator (most passkeys always report 0).
  if (ad.signCount && stored.sign_count && ad.signCount <= stored.sign_count) throw new Error('sign count went backwards');
  return ad.signCount;
}
