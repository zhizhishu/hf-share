// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - model adapted from src/lib/reply.ts:1-95 (read-only): WaftMail replies to a
//     MessageDetail inside a thread; ClawEmail has one flat MailDetail per message, so only
//     the field derivation (recipient, Re:/Fwd: subject, quoted body) is ported
//   - changes: no threadId/references (the ClawEmail send API takes no RFC headers), no
//     reply-all/cc (the compose modal collects recipients itself); quoteText is plain text
//     because the compose body is an editor the user can still trim, and a sanitised HTML
//     quote would have to be re-trusted by the TipTap schema
import type { MailDetail } from "../api";
import type { ReplyTarget } from "../store/types";

const REPLY_PREFIX = "Re:";
const FORWARD_PREFIX = "Fwd:";

/** "Subject" → "Re: Subject" without stacking Re: Re: / Re: Fwd:. */
export function replySubject(subject: string | null | undefined, prefix = REPLY_PREFIX): string {
  const value = (subject ?? "").trim();
  if (!value) return prefix;
  const lowered = value.toLowerCase();
  if (lowered.startsWith(prefix.toLowerCase())) return value;
  if (prefix === REPLY_PREFIX && lowered.startsWith(FORWARD_PREFIX.toLowerCase())) {
    return `${prefix} ${value.slice(FORWARD_PREFIX.length).trim()}`;
  }
  return `${prefix} ${value}`;
}

/**
 * The quoted excerpt shown under the caret: first non-empty lines of the plain-text body,
 * with the trailing whitespace of each line kept out so an HTML mail with a 4k-character
 * single line does not blow up the editor.
 */
export function quotePreview(text: string | null | undefined, maxLines = 6, maxChars = 900): string {
  const body = (text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!body) return "";
  const lines = body
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .filter((line) => line.trim().length > 0)
    .slice(0, maxLines);
  const joined = lines.join("\n");
  return joined.length > maxChars ? `${joined.slice(0, maxChars).trimEnd()}…` : joined;
}

/**
 * Who the reply goes to / is sent from, for one ClawEmail message.
 * - `to`: the original sender (`source`). When the message was sent *by* this mailbox (the Sent
 *   view normalises those to `source == mailbox_email`), the reply belongs to the recipients
 *   instead, so `address` is used.
 * - `from`: the mailbox the message belongs to (the address the user can actually send from).
 */
export function buildReplyTarget(mail: MailDetail, ownAddress?: string): ReplyTarget {
  const from = (ownAddress || mail.address || mail.mailbox_email || "").trim();
  const sender = (mail.source || "").trim();
  const self = (mail.mailbox_email || "").trim().toLowerCase();
  const to = sender && sender.toLowerCase() !== self ? sender : (mail.address || "").trim();
  return {
    from: from || undefined,
    to,
    subject: replySubject(mail.subject),
    messageId: mail.provider_mail_id || undefined,
    quoteText: quotePreview(mail.text)
  };
}

/** Forward keeps the original subject and quotes the same excerpt (no attachments API). */
export function buildForwardTarget(mail: MailDetail, ownAddress?: string): ReplyTarget {
  const from = (ownAddress || mail.address || mail.mailbox_email || "").trim();
  return {
    from: from || undefined,
    to: "",
    subject: replySubject(mail.subject, FORWARD_PREFIX),
    messageId: mail.provider_mail_id || undefined,
    quoteText: quotePreview(mail.text)
  };
}
