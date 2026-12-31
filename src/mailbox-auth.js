// Password hashing, session tokens and login throttling for mailbox accounts

import { createHash, randomBytes, scrypt, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

const scryptAsync = promisify(scrypt);
const KEY_LENGTH = 64;

export const SESSION_COOKIE = 'mailbox_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 200;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, KEY_LENGTH);
  return `scrypt:${salt.toString('hex')}:${key.toString('hex')}`;
}

// Compared against when the account does not exist, so that response time does
// not reveal which addresses have an account.
const DUMMY_HASH = `scrypt:${'00'.repeat(16)}:${'00'.repeat(KEY_LENGTH)}`;

export async function verifyPassword(password, storedHash) {
  const [, salt, key] = (storedHash || DUMMY_HASH).split(':');
  const actual = await scryptAsync(password, Buffer.from(salt, 'hex'), KEY_LENGTH);
  return timingSafeEqual(actual, Buffer.from(key, 'hex')) && Boolean(storedHash);
}

export function createSessionToken() {
  return randomBytes(32).toString('base64url');
}

// Only the hash is stored, so a database leak does not expose usable sessions.
export function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function readSessionToken(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [name, value] = part.trim().split('=');
    if (name === SESSION_COOKIE) return value || null;
  }
  return null;
}

export function buildSessionCookie(req, token, maxAgeMs = SESSION_TTL_MS) {
  const isHttps = req.headers['x-forwarded-proto'] === 'https' ||
    process.env.NODE_ENV === 'production';
  return [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
    ...(isHttps ? ['Secure'] : []),
  ].join('; ');
}

/**
 * In-memory fixed-window attempt counter (the service runs as one replica).
 */
export function createAttemptLimiter({ limit, windowMs }) {
  const entries = new Map();

  return {
    // Counts the attempt and returns whether it is allowed.
    hit(key, now = Date.now()) {
      if (entries.size > 10000) {
        for (const [k, entry] of entries) {
          if (entry.resetAt <= now) entries.delete(k);
        }
      }
      let entry = entries.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowMs };
        entries.set(key, entry);
      }
      entry.count += 1;
      return entry.count <= limit;
    },
    reset(key) {
      entries.delete(key);
    },
  };
}
