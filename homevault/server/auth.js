import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const COOKIE = 'homevault';
const MAX_AGE = 180 * 24 * 60 * 60;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password.normalize('NFC'), salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':').map(s => Buffer.from(s, 'hex'));
  const actual = await scryptAsync(password.normalize('NFC'), salt, 64);
  return timingSafeEqual(actual, hash);
}

export function createAuth({ passwordHash, secret }) {
  let failures = 0;
  let lockedUntil = 0;

  // Signing with the password hash too means a new password ends old sessions.
  const sign = value =>
    createHmac('sha256', secret + passwordHash).update(value).digest('hex');

  function isAuthed(req) {
    const match = /(?:^|;\s*)homevault=(\d+)\.([0-9a-f]{64})(?:;|$)/.exec(
      req.headers.cookie ?? '',
    );
    if (!match || Number(match[1]) < Date.now() / 1000) return false;
    return timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(match[1])));
  }

  function cookie(req, value, maxAge) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
  }

  /** Returns a cookie, null for a wrong password, or {retryAfter} seconds. */
  async function login(req, password) {
    const wait = lockedUntil - Date.now();
    if (wait > 0) return { retryAfter: Math.ceil(wait / 1000) };
    // Counted before the slow hash so parallel guesses cannot slip through.
    failures++;
    if (failures >= 5) {
      lockedUntil = Date.now() + Math.min(60_000, 1000 * 2 ** (failures - 5));
    }
    if (typeof password !== 'string' || password.length > 1000) return null;
    if (!(await verifyPassword(password, passwordHash))) return null;
    failures = 0;
    lockedUntil = 0;
    const expires = String(Math.floor(Date.now() / 1000) + MAX_AGE);
    return { cookie: cookie(req, `${expires}.${sign(expires)}`, MAX_AGE) };
  }

  return { isAuthed, login, logoutCookie: req => cookie(req, '', 0) };
}
