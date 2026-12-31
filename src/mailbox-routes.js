// Mailbox accounts: admin management, plus the /inbox sign-in and reader API.
//
// Every /inbox/messages* query is scoped to the address of the signed-in
// account, which comes from the session and never from the request.

import config from './config.js';
import {
  isDatabaseAvailable,
  getApiKeysMap,
  getMailboxAccounts,
  createMailboxAccount,
  updateMailboxAccount,
  deleteMailboxAccount,
  getMailboxAccountForLogin,
  createMailboxSession,
  getMailboxAccountBySession,
  deleteMailboxSession,
  getMailboxMessages,
  getMailboxMessage,
  saveEmail,
} from './database.js';
import { sendEmail } from './email-service.js';
import { json, parseBody } from './http-helpers.js';
import { buildReply } from './mailbox-reply.js';
import {
  SESSION_TTL_MS,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  buildSessionCookie,
  createAttemptLimiter,
  createSessionToken,
  hashPassword,
  hashSessionToken,
  readSessionToken,
  verifyPassword,
} from './mailbox-auth.js';
import { fetchAttachments, downloadAttachment } from './resend-client.js';

const PAGE_SIZE = 50;
const MAX_REPLY_LENGTH = 50000;
const PREFIX_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

const loginsPerClient = createAttemptLimiter({ limit: 10, windowMs: LOGIN_WINDOW_MS });
const loginsPerAccount = createAttemptLimiter({ limit: 100, windowMs: LOGIN_WINDOW_MS });

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseId(value) {
  if (!/^\d{1,9}$/.test(value)) throw fail(404, 'Not found');
  return Number(value);
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw fail(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw fail(400, `Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  return password;
}

// Domains this service is set up for, i.e. where inbound mail can arrive.
async function getMailboxDomains() {
  return [...new Set([...config.EMAIL_DOMAINS, ...Object.keys(await getApiKeysMap())])];
}

// Shared error handling for all routes in this file.
function route(handler) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!isDatabaseAvailable()) throw fail(503, 'Database not available');
      await handler(req, res);
    } catch (err) {
      const status = err instanceof SyntaxError ? 400 : err.status || 500;
      if (status === 500) console.error('❌ Mailbox request failed:', err);
      json(res, status, {
        success: false,
        error: status === 500 ? 'Something went wrong' : err.message,
      });
    }
  };
}

// Routes that need a signed-in mailbox.
function inboxRoute(handler) {
  return route(async (req, res) => {
    const token = readSessionToken(req);
    const account = token && await getMailboxAccountBySession(hashSessionToken(token));
    if (!account) throw fail(401, 'Please sign in');
    await handler(req, res, account);
  });
}

export const mailboxRoutes = {
  // ---------- Admin ----------
  'GET /mailbox-accounts': route(async (req, res) => {
    json(res, 200, {
      success: true,
      data: await getMailboxAccounts(),
      domains: await getMailboxDomains(),
    });
  }),

  'POST /mailbox-accounts': route(async (req, res) => {
    const body = await parseBody(req);
    const prefix = String(body.email_prefix || '').trim().toLowerCase();
    const domain = String(body.email_domain || config.EMAIL_DOMAIN).trim().toLowerCase();

    if (!PREFIX_PATTERN.test(prefix)) {
      throw fail(400, 'Invalid email name. Use letters, numbers, dot, dash or underscore.');
    }
    if (!(await getMailboxDomains()).includes(domain)) {
      throw fail(400, `This service does not receive email for ${domain}`);
    }

    const account = await createMailboxAccount({
      email: `${prefix}@${domain}`,
      displayName: String(body.display_name || '').trim() || null,
      passwordHash: await hashPassword(validatePassword(body.password)),
    });
    if (!account) throw fail(409, `${prefix}@${domain} already exists`);
    json(res, 201, { success: true, data: account });
  }),

  // Reset password and/or enable/disable. A new password signs out every device.
  'PATCH /mailbox-accounts/:id': route(async (req, res) => {
    const id = parseId(req.params.id);
    const body = await parseBody(req);
    const updates = {};
    if (body.password !== undefined) {
      updates.passwordHash = await hashPassword(validatePassword(body.password));
    }
    if (body.is_active !== undefined) {
      if (typeof body.is_active !== 'boolean') throw fail(400, 'is_active must be true or false');
      updates.isActive = body.is_active;
    }
    if (Object.keys(updates).length === 0) throw fail(400, 'Nothing to update');

    const account = await updateMailboxAccount(id, updates);
    if (!account) throw fail(404, 'Account not found');
    json(res, 200, { success: true, data: account });
  }),

  'DELETE /mailbox-accounts/:id': route(async (req, res) => {
    if (!await deleteMailboxAccount(parseId(req.params.id))) throw fail(404, 'Account not found');
    json(res, 200, { success: true });
  }),

  // ---------- Inbox ----------
  'POST /inbox/login': route(async (req, res) => {
    const body = await parseBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !password || password.length > MAX_PASSWORD_LENGTH) {
      throw fail(400, 'Enter your email and password');
    }

    const clientKey = `${req.headers['x-real-ip'] || req.socket.remoteAddress}|${email}`;
    if (!loginsPerClient.hit(clientKey) || !loginsPerAccount.hit(email)) {
      throw fail(429, 'Too many attempts. Please try again in 15 minutes.');
    }

    const account = await getMailboxAccountForLogin(email);
    if (!await verifyPassword(password, account?.password_hash)) {
      throw fail(401, 'Wrong email or password');
    }
    if (!account.is_active) throw fail(403, 'This account is disabled. Please contact your admin.');

    loginsPerClient.reset(clientKey);
    const token = createSessionToken();
    await createMailboxSession({
      accountId: account.id,
      tokenHash: hashSessionToken(token),
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    });
    res.setHeader('Set-Cookie', buildSessionCookie(req, token));
    json(res, 200, {
      success: true,
      data: { email: account.email, display_name: account.display_name },
    });
  }),

  'POST /inbox/logout': route(async (req, res) => {
    const token = readSessionToken(req);
    if (token) await deleteMailboxSession(hashSessionToken(token));
    res.setHeader('Set-Cookie', buildSessionCookie(req, '', 0));
    json(res, 200, { success: true });
  }),

  'GET /inbox/me': inboxRoute(async (req, res, account) => {
    json(res, 200, {
      success: true,
      data: { email: account.email, display_name: account.display_name },
    });
  }),

  'GET /inbox/messages': inboxRoute(async (req, res, account) => {
    const { before, q } = req.query;
    const rows = await getMailboxMessages(account.email, {
      beforeId: before ? parseId(before) : null,
      search: q,
      limit: PAGE_SIZE + 1,
    });
    json(res, 200, {
      success: true,
      data: rows.slice(0, PAGE_SIZE),
      has_more: rows.length > PAGE_SIZE,
    });
  }),

  'GET /inbox/messages/:id': inboxRoute(async (req, res, account) => {
    const message = await getMailboxMessage(account.email, parseId(req.params.id));
    if (!message) throw fail(404, 'Email not found');
    const { email_id, message_id, headers, domain, ...visible } = message;
    json(res, 200, { success: true, data: visible });
  }),

  // The sender and recipient come from the account and the original email, so
  // this cannot be used to send as, or to, an address of the caller's choice.
  'POST /inbox/messages/:id/reply': inboxRoute(async (req, res, account) => {
    const message = await getMailboxMessage(account.email, parseId(req.params.id));
    if (!message) throw fail(404, 'Email not found');

    const body = await parseBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw fail(400, 'Write a reply first');
    if (text.length > MAX_REPLY_LENGTH) throw fail(400, 'This reply is too long');

    const reply = buildReply({ account, message, text });
    if (!reply.to) throw fail(400, 'This email has no address to reply to');

    let sent;
    try {
      sent = await sendEmail(reply);
    } catch (err) {
      console.error('❌ Mailbox reply failed:', err.message);
      throw fail(502, `Could not send the reply: ${err.message}`);
    }

    // Already sent: an error here must not make the user send it again.
    try {
      await saveEmail({ ...reply, resendId: sent.id });
    } catch (err) {
      console.error('❌ Failed to record mailbox reply:', err.message);
    }
    json(res, 200, { success: true, data: { to: reply.to } });
  }),

  'GET /inbox/messages/:id/attachments/:attachmentId': inboxRoute(async (req, res, account) => {
    const message = await getMailboxMessage(account.email, parseId(req.params.id));
    if (!message?.email_id) throw fail(404, 'Attachment not found');

    // Resend wraps lists as { data: [...] }
    const result = await fetchAttachments(message.email_id, message.domain);
    const attachments = Array.isArray(result) ? result : result?.data || [];
    const attachment = attachments.find(a => a.id === req.params.attachmentId);
    if (!attachment) throw fail(404, 'Attachment not found');

    const content = await downloadAttachment(attachment.download_url);
    // Always a download, never rendered: attachments are untrusted and would
    // otherwise run as a page on this site.
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition':
        `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename || 'attachment')}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': content.length,
    });
    res.end(content);
  }),
};
