// An email to the reviewer when a model is uploaded, with a link to review it.
// Plain text only: the phrase, name and notes are the uploader's, so nothing of theirs is rendered as HTML.
//
//   REVIEW_MAIL     a send_email binding (Cloudflare Email Service). jjrpf.com routes its mail through
//                   Cloudflare, so it may send to the account's verified destination addresses, free; the
//                   binding in wrangler.jsonc is limited to the one address REVIEW_EMAIL names.
//   RESEND_API_KEY  otherwise, a Resend key that may send from jjrpf.com (secret); with neither, no email
//   REVIEW_EMAIL    where it goes (default hey@jjrpf.com)

export const FROM = 'AOP wake words <ai@jjrpf.com>';

export function uploadEmail(m, origin, to) {
  const link = `${origin}/AOP/models/review/#${m.id}`;
  const one = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const lines = [
    `A wake word was uploaded to the library and is waiting for review.`,
    ``,
    `Review it: ${link}`,
    ``,
    `The uploader's details, as they gave them:`,
    `  Phrase:    ${one(m.phrase)}`,
    `  Author:    ${one(m.author)}`,
    `  License:   ${m.license}`,
    `  Threshold: ${m.threshold}`,
    `  SHA-256:   ${m.sha256}`,
  ];
  if (m.description) lines.push(``, `About it:`, m.description);
  if (m.training) lines.push(``, `How it was trained:`, m.training);
  lines.push(``, `It is not listed until you approve it.`);
  return { from: FROM, to: [to], subject: `Wake word to review: ${one(m.phrase).slice(0, 60)}`, text: lines.join('\n') };
}

export async function notifyUpload(env, m, origin, fetcher = fetch) {
  const mail = uploadEmail(m, origin, env.REVIEW_EMAIL || 'hey@jjrpf.com');
  try {
    if (env.REVIEW_MAIL) {
      const r = await env.REVIEW_MAIL.send({
        from: { email: 'ai@jjrpf.com', name: 'AOP wake words' },
        to: mail.to[0], subject: mail.subject, text: mail.text,
      });
      return { sent: true, via: 'cloudflare', id: r && r.messageId };
    }
    if (!env.RESEND_API_KEY) return { sent: false, reason: 'no mail binding or key' };
    const r = await fetcher('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(mail),
    });
    if (!r.ok) console.log(`review email: Resend ${r.status}`);
    return { sent: r.ok, via: 'resend', status: r.status };
  } catch (e) {
    console.log(`review email failed: ${e}`);
    return { sent: false, reason: String(e) };
  }
}
