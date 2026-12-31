// Builds the outgoing email for a reply from a mailbox account

import { extractEmailAddresses, htmlToText } from './seda-email-parser.js';

const MAX_QUOTE_LENGTH = 20000;

function getHeader(headers, name) {
  const key = Object.keys(headers || {}).find(k => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

function textToHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, '<br>');
}

export function buildReply({ account, message, text }) {
  const name = (account.display_name || '').replace(/["\\<>\r\n]/g, '').trim();
  const [to] = [
    ...extractEmailAddresses(getHeader(message.headers, 'reply-to')),
    ...extractEmailAddresses(message.from_email),
  ];
  const subject = message.subject || '(no subject)';
  const original = (message.text_content || htmlToText(message.html_content || ''))
    .trim()
    .slice(0, MAX_QUOTE_LENGTH);
  const intro = `${message.from_email} wrote:`;

  // Lets the recipient's email app show the reply in the same conversation
  const references = [getHeader(message.headers, 'references'), message.message_id]
    .filter(Boolean).join(' ').replace(/\s+/g, ' ');

  return {
    from: name ? `"${name}" <${account.email}>` : account.email,
    to,
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    text: original
      ? `${text}\n\n${intro}\n${original.split(/\r?\n/).map(line => `> ${line}`).join('\n')}`
      : text,
    html: `<div>${textToHtml(text)}</div>` + (original
      ? `<br><div>${textToHtml(intro)}</div><blockquote style="margin:0 0 0 8px;padding-left:12px;border-left:2px solid #ccc">${textToHtml(original)}</blockquote>`
      : ''),
    ...(message.message_id && {
      headers: { 'In-Reply-To': message.message_id, References: references },
    }),
  };
}
