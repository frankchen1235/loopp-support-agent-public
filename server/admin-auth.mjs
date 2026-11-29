import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash } from './data.mjs';

export const adminCookie = 'loopp_staff';
export const adminSessionSeconds = 8 * 60 * 60;

export function adminAuth(key) {
  const enabled = typeof key === 'string' && key.trim().length >= 24;
  const sign = (payload) => createHmac('sha256', key).update('loopp-staff:' + payload).digest('hex');

  function matches(candidate) {
    return enabled && typeof candidate === 'string' && candidate.length <= 512 &&
      timingSafeEqual(Buffer.from(hash(candidate), 'hex'), Buffer.from(hash(key), 'hex'));
  }

  function issue() {
    const expires = Math.floor(Date.now() / 1000) + adminSessionSeconds;
    const payload = expires + '.' + randomBytes(16).toString('hex');
    return payload + '.' + sign(payload);
  }

  function verify(token) {
    if (!enabled || typeof token !== 'string' || !/^\d{10}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(token)) return false;
    const [expiry, nonce, signature] = token.split('.');
    return Number(expiry) > Date.now() / 1000 &&
      timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(expiry + '.' + nonce), 'hex'));
  }

  return { enabled, matches, issue, verify };
}
