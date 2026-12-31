import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReply } from '../src/mailbox-reply.js';

const account = { email: 'ann@eternalgy.me', display_name: 'Ann "A" <x@y.com>\r\nBcc: z@z.com' };

test('reply uses reply-to, threads, quotes and escapes', () => {
  const reply = buildReply({
    account,
    message: {
      from_email: 'Bob <bob@example.com>',
      subject: 'Quote',
      html_content: '<p>Price?</p>',
      message_id: '<2@example.com>',
      headers: { 'Reply-To': 'Sales <sales@example.com>', References: '<1@example.com>' },
    },
    text: 'RM 5 <b>\nok',
  });
  assert.equal(reply.from, '"Ann A x@y.comBcc: z@z.com" <ann@eternalgy.me>');
  assert.equal(reply.to, 'sales@example.com');
  assert.equal(reply.subject, 'Re: Quote');
  assert.deepEqual(reply.headers, {
    'In-Reply-To': '<2@example.com>',
    References: '<1@example.com> <2@example.com>',
  });
  assert.equal(reply.text, 'RM 5 <b>\nok\n\nBob <bob@example.com> wrote:\n> Price?');
  assert.match(reply.html, /RM 5 &lt;b&gt;<br>ok/);
});

test('reply falls back to the sender and keeps an existing Re:', () => {
  const reply = buildReply({
    account: { email: 'ann@eternalgy.me' },
    message: { from_email: 'bob@example.com', subject: 'RE: Hi', headers: {} },
    text: 'ok',
  });
  assert.equal(reply.from, 'ann@eternalgy.me');
  assert.equal(reply.to, 'bob@example.com');
  assert.equal(reply.subject, 'RE: Hi');
  assert.equal(reply.text, 'ok');
  assert.equal('headers' in reply, false);
});
