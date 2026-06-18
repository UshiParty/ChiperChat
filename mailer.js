'use strict';
// ─── Transactional email (password resets) ────────────────────────────────────
// Uses nodemailer over SMTP when configured via env, otherwise a "dev" transport
// that logs the message and hands the reset link back to the caller so password
// reset is fully testable locally without an SMTP account.
//
//   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS  → real delivery
//   MAIL_FROM   → From: header           (default no-reply@cipherchat.local)
//   APP_URL     → base URL for the link  (default http://localhost:3000)

const nodemailer = require('nodemailer');

const {
  SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM, APP_URL,
} = process.env;

const hasSmtp = !!(SMTP_HOST && SMTP_USER && SMTP_PASS);
const appUrl  = (APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
const from    = MAIL_FROM || 'CipherChat <no-reply@cipherchat.local>';

let transport = null;
if (hasSmtp) {
  transport = nodemailer.createTransport({
    host:   SMTP_HOST,
    port:   Number(SMTP_PORT) || 587,
    secure: Number(SMTP_PORT) === 465,
    auth:   { user: SMTP_USER, pass: SMTP_PASS },
  });
}

const resetLink = token => `${appUrl}/?reset=${encodeURIComponent(token)}`;

async function sendResetEmail(email, token) {
  const link    = resetLink(token);
  const subject = 'Reset your CipherChat password';
  const text =
    `We received a request to reset your CipherChat password.\n\n` +
    `Reset it here (the link is valid for 1 hour):\n${link}\n\n` +
    `If you didn't request this, you can safely ignore this email.`;
  const html =
    `<div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:480px;margin:auto;color:#1a1a1a">
       <h2 style="margin:0 0 12px">Reset your CipherChat password</h2>
       <p>We received a request to reset your password. This link is valid for <b>1 hour</b>.</p>
       <p style="margin:24px 0">
         <a href="${link}" style="background:#4660F3;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">Reset password</a>
       </p>
       <p style="font-size:13px;color:#666">Or paste this link into your browser:<br><a href="${link}">${link}</a></p>
       <p style="font-size:13px;color:#666">If you didn't request this, you can safely ignore this email.</p>
     </div>`;

  if (!transport) {
    console.log(`\n[mailer:dev] Password reset requested for ${email}`);
    console.log(`[mailer:dev] Reset link → ${link}\n`);
    return { delivered: false, devLink: link };
  }
  await transport.sendMail({ from, to: email, subject, text, html });
  return { delivered: true };
}

module.exports = { sendResetEmail, resetLink, hasSmtp, appUrl };
