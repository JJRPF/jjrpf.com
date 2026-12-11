// An email to the reviewer when a model is uploaded, through Resend, with a link to review it.
// Plain text only: the phrase, name and notes are the uploader's, so nothing of theirs is rendered as HTML.
//
//   RESEND_API_KEY  a Resend key that may send from jjrpf.com (secret); without it no email is sent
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
  if (!env.RESEND_API_KEY) return { sent: false, reason: 'no key' };
  const mail = uploadEmail(m, origin, env.REVIEW_EMAIL || 'hey@jjrpf.com');
  try {
    const r = await fetcher('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(mail),
    });
    if (!r.ok) console.log(`review email: Resend ${r.status}`);
    return { sent: r.ok, status: r.status };
  } catch (e) {
    console.log(`review email failed: ${e}`);
    return { sent: false, reason: String(e) };
  }
}
