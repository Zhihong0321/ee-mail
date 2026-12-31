import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSessionCookie,
  createAttemptLimiter,
  hashPassword,
  readSessionToken,
  verifyPassword,
} from '../src/mailbox-auth.js';

test('verifies passwords and rejects unknown accounts', async () => {
  const hash = await hashPassword('correct horse');
  assert.ok(!hash.includes('correct horse'));
  assert.notEqual(hash, await hashPassword('correct horse'));
  assert.equal(await verifyPassword('correct horse', hash), true);
  assert.equal(await verifyPassword('wrong horse', hash), false);
  assert.equal(await verifyPassword('correct horse', undefined), false);
});

test('session cookie is HttpOnly, same-site and round-trips', () => {
  const req = { headers: { 'x-forwarded-proto': 'https' } };
  const cookie = buildSessionCookie(req, 'abc-_123');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Secure/);
  assert.equal(readSessionToken({ headers: { cookie: 'x=1; mailbox_session=abc-_123' } }), 'abc-_123');
  assert.equal(readSessionToken({ headers: {} }), null);
});

test('attempt limiter blocks past the limit until the window ends', () => {
  const limiter = createAttemptLimiter({ limit: 2, windowMs: 1000 });
  assert.equal(limiter.hit('a', 0), true);
  assert.equal(limiter.hit('a', 1), true);
  assert.equal(limiter.hit('a', 2), false);
  assert.equal(limiter.hit('b', 2), true);
  assert.equal(limiter.hit('a', 1000), true);
});
