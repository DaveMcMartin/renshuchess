import { escapeHtml } from './util.js';

export async function sendMagicLink(env, { to, link }) {
  const from = env.SEND_FROM || 'login@renshuchess.davidmartins.net';
  const subject = 'Your Renshuchess sign-in link';
  const text = `Sign in to Renshuchess:\n\n${link}\n\nThis link expires in 15 minutes and can only be used once.\nIf you did not request it, you can ignore this email.`;
  const html = `<!doctype html>
<html><body style="margin:0;padding:32px 16px;background:#f4efe4;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#1e1b16">
  <div style="max-width:480px;margin:0 auto;background:#fffdf8;border:1px solid #ddd2bd;border-radius:16px;padding:32px">
    <div style="font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:#2f5d46;font-weight:600">Renshuchess</div>
    <h1 style="font-family:Georgia,serif;font-size:26px;line-height:1.2;margin:14px 0 10px">Your sign-in link</h1>
    <p style="font-size:15px;line-height:1.6;color:#4c463b;margin:0 0 22px">Tap the button below to sign in. The link works once and expires in 15 minutes.</p>
    <a href="${escapeHtml(link)}" style="display:inline-block;background:#2f5d46;color:#fdfaf2;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:10px">Sign in to Renshuchess</a>
    <p style="font-size:13px;line-height:1.5;color:#7a7264;margin:24px 0 0">If you did not request this email, ignore it. Nobody can sign in without this link.</p>
  </div>
</body></html>`;
  if (!env.EMAIL) {
    console.log(`[email:dev] magic link for ${to}: ${link}`);
    return;
  }
  try {
    const result = await env.EMAIL.send({ to, from, subject, text, html });
    console.log(`[email] sent ${result?.messageId || ''}`);
  } catch (error) {
    console.error('[email] send failed', error);
  }
}
