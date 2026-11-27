// Verification-code email: Brevo if configured (works with one verified sender address), else Resend.
// Codes are never echoed back to the page.

export const emailConfigured = (env) => !!((env.BREVO_API_KEY || env.RESEND_API_KEY) && env.MAIL_FROM);

const emailText = (code) => `你的验证码是 ${code}，5 分钟内有效。如果不是你本人操作，请忽略这封邮件。`;
const emailHtml = (code) => `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;font-size:14px;color:#1f2430">
  <p>你的验证码是</p>
  <p style="font-size:30px;font-weight:600;letter-spacing:6px;margin:8px 0">${code}</p>
  <p style="color:#8a90a0">5 分钟内有效。如果不是你本人操作，请忽略这封邮件。</p></div>`;

// "中转站 <a@b.com>" or "a@b.com" -> { name, email }
function parseFrom(from) {
  const m = String(from).match(/^\s*(.*?)\s*<\s*([^>]+)\s*>\s*$/);
  return m ? { name: m[1] || '星渡', email: m[2] } : { name: '星渡', email: String(from).trim() };
}

export async function sendEmailCode(env, to, code) {
  if (env.BREVO_API_KEY) {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: parseFrom(env.MAIL_FROM),
        to: [{ email: to }],
        subject: `验证码 ${code}`,
        textContent: emailText(code),
        htmlContent: emailHtml(code),
      }),
    });
    if (!res.ok) throw new Error(`Brevo ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return;
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject: `验证码 ${code}`, text: emailText(code), html: emailHtml(code) }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
}
