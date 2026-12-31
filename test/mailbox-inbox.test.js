// Needs a throwaway PostgreSQL database:
//   TEST_DATABASE_URL=postgresql://... npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { getPool, initDatabase, initTables, saveReceivedEmail } from '../src/database.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('mailbox accounts only ever see their own inbox', { skip: !databaseUrl && 'TEST_DATABASE_URL not set' }, async t => {
  initDatabase(databaseUrl);
  await initTables();
  await initTables(); // startup must be repeatable
  const run = Date.now();
  const ann = `ann.${run}`;
  const server = createServer();
  await new Promise(resolve => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch;

  t.after(async () => {
    globalThis.fetch = realFetch;
    await getPool().query('DELETE FROM mailbox_accounts WHERE email LIKE $1', [`%${run}%`]);
    await getPool().query('DELETE FROM received_emails WHERE email_id LIKE $1', [`${run}-%`]);
    await new Promise(resolve => server.close(resolve));
    await getPool().end();
  });

  const call = async (path, { method = 'GET', body, cookie } = {}) => {
    const response = await realFetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body && JSON.stringify(body),
    });
    return { response, status: response.status, body: await response.json() };
  };
  const login = async (email, password) => {
    const result = await call('/inbox/login', { method: 'POST', body: { email, password } });
    return { ...result, cookie: result.response.headers.get('set-cookie')?.split(';')[0] };
  };
  const mail = async (key, to, extra = {}) => (await saveReceivedEmail({
    emailId: `${run}-${key}`, from: 'Sender <s@example.com>', to, subject: key, text: `body ${key}`,
    rawData: { to, ...extra.rawData }, attachments: extra.attachments,
  })).id;

  const direct = await mail('direct', [`Ann <${ann.toUpperCase()}@eternalgy.me>`, 'bob@eternalgy.me'], {
    attachments: [{ id: 'att-1', filename: 'evil.html', content_type: 'text/html' }],
  });
  const copied = await mail('copied', ['bob@eternalgy.me'], { rawData: { cc: [`${ann}@eternalgy.me`] } });
  const blind = await mail('blind', ['bob@eternalgy.me'], { rawData: { bcc: [`${ann}@eternalgy.me`] } });
  const others = [
    await mail('other', ['bob@eternalgy.me']),
    await mail('longer-prefix', [`jo${ann}@eternalgy.me`]),
    await mail('dotted-prefix', [`x.${ann}@eternalgy.me`]),
    await mail('dot-wildcard', [`${ann.replace('.', 'x')}@eternalgy.me`]),
    await mail('longer-domain', [`${ann}@eternalgy.me.my`]),
  ];

  const create = overrides => call('/mailbox-accounts', {
    method: 'POST',
    body: { email_prefix: ann, email_domain: 'eternalgy.me', password: 'first-pass', ...overrides },
  });
  assert.equal((await create({ password: 'short' })).status, 400);
  assert.equal((await create({ email_prefix: 'a b' })).status, 400);
  assert.equal((await create({ email_domain: 'gmail.com' })).status, 400);
  const created = await create();
  assert.equal(created.status, 201);
  assert.equal((await create()).status, 409);
  const accountPath = `/mailbox-accounts/${created.body.data.id}`;
  assert.ok(!JSON.stringify([created.body, (await call('/mailbox-accounts')).body]).includes('scrypt'));

  for (const path of ['/inbox/me', '/inbox/messages', `/inbox/messages/${direct}`, `/inbox/messages/${direct}/attachments/att-1`]) {
    assert.equal((await call(path)).status, 401, path);
    assert.equal((await call(path, { cookie: 'mailbox_session=forged' })).status, 401, path);
  }

  const email = `${ann}@eternalgy.me`;
  assert.equal((await login(email, 'wrong-pass')).status, 401);
  assert.equal((await login(`nobody.${run}@eternalgy.me`, 'first-pass')).status, 401);
  const { cookie, status } = await login(` ${email.toUpperCase()} `, 'first-pass');
  assert.equal(status, 200);

  const list = await call('/inbox/messages', { cookie });
  assert.deepEqual(list.body.data.map(m => m.id), [blind, copied, direct]);
  assert.equal(list.body.has_more, false);
  assert.deepEqual((await call(`/inbox/messages?before=${copied}`, { cookie })).body.data.map(m => m.id), [direct]);
  assert.deepEqual((await call('/inbox/messages?q=body%20copied', { cookie })).body.data.map(m => m.id), [copied]);
  assert.deepEqual((await call('/inbox/messages?q=other', { cookie })).body.data, []);

  assert.equal((await call(`/inbox/messages/${direct}`, { cookie })).body.data.text_content, 'body direct');
  assert.ok(!JSON.stringify((await call(`/inbox/messages/${blind}`, { cookie })).body).includes('bcc'));
  for (const id of [...others, 'abc', '99999999999999']) {
    assert.equal((await call(`/inbox/messages/${id}`, { cookie })).status, 404);
    assert.equal((await call(`/inbox/messages/${id}/attachments/att-1`, { cookie })).status, 404);
  }

  globalThis.fetch = async url => String(url).startsWith('https://api.resend.com')
    ? Response.json({ object: 'list', data: [{ id: 'att-1', filename: 'evil.html', download_url: 'https://files.test/1' }] })
    : new Response('<script>1</script>');
  await getPool().query(
    `INSERT INTO api_keys (domain, api_key) VALUES ('eternalgy.me', 'test') ON CONFLICT DO NOTHING`
  );
  const file = await realFetch(`${base}/inbox/messages/${direct}/attachments/att-1`, { headers: { cookie } });
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition'), /^attachment;/);
  assert.equal(file.headers.get('content-type'), 'application/octet-stream');
  assert.equal(await file.text(), '<script>1</script>');

  // Replies always go from the account to the original sender
  const outgoing = [];
  let resendStatus = 200;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails');
    outgoing.push(JSON.parse(options.body));
    return Response.json(resendStatus === 200 ? { id: `${run}-sent` } : { message: 'bad key' }, { status: resendStatus });
  };
  const reply = (id, body, as = cookie) => call(`/inbox/messages/${id}/reply`, { method: 'POST', body, cookie: as });
  assert.equal((await reply(direct, { text: 'hi' }, null)).status, 401);
  assert.equal((await reply(direct, { text: '  ' })).status, 400);
  for (const id of others) assert.equal((await reply(id, { text: 'hi' })).status, 404);
  assert.equal(outgoing.length, 0);
  assert.equal((await reply(direct, { text: 'Thanks', from: 'boss@eternalgy.me', to: 'x@evil.test' })).status, 200);
  assert.equal(outgoing[0].from, email);
  assert.equal(outgoing[0].to, 's@example.com');
  assert.equal(outgoing[0].subject, 'Re: direct');
  const recorded = await getPool().query('DELETE FROM emails WHERE resend_id = $1 RETURNING from_email', [`${run}-sent`]);
  assert.equal(recorded.rows[0].from_email, email);
  resendStatus = 401; // a Resend key problem must not look like a sign-out
  assert.equal((await reply(direct, { text: 'Thanks' })).status, 502);

  // A password reset ends existing sessions
  assert.equal((await call(accountPath, { method: 'PATCH', body: { password: 'second-pass' } })).status, 200);
  assert.equal((await call('/inbox/me', { cookie })).status, 401);
  assert.equal((await login(email, 'first-pass')).status, 401);

  // So does disabling the account, and signing out
  let session = await login(email, 'second-pass');
  assert.equal(session.status, 200);
  assert.equal((await call(accountPath, { method: 'PATCH', body: { is_active: false } })).status, 200);
  assert.equal((await call('/inbox/me', { cookie: session.cookie })).status, 401);
  assert.equal((await login(email, 'second-pass')).status, 403);
  await call(accountPath, { method: 'PATCH', body: { is_active: true } });
  session = await login(email, 'second-pass');
  assert.equal((await call('/inbox/logout', { method: 'POST', cookie: session.cookie })).status, 200);
  assert.equal((await call('/inbox/me', { cookie: session.cookie })).status, 401);

  // Repeated wrong passwords are throttled
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await login(email, 'wrong-pass')).status);
  assert.equal(statuses[0], 401);
  assert.equal(statuses.at(-1), 429);

  // Deleting the account keeps the emails
  assert.equal((await call(accountPath, { method: 'DELETE' })).status, 200);
  const kept = await getPool().query('SELECT 1 FROM received_emails WHERE id = $1', [direct]);
  assert.equal(kept.rowCount, 1);
});
