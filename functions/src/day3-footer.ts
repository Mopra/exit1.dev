// ============================================================================
// "SENT WITH DAY3" FOOTER
//
// Cross-promo line on every email exit1 sends through Day3. Added in
// sendDay3Email, not in each template, so a new template gets it for free and
// a message only says "Sent with Day3" when Day3 really carried it (a Resend
// fallback goes out without it).
//
// Placement: the very end of the message, under each template's own footer,
// never above the alert content. In a full HTML document it goes just before
// </body>; in a fragment it is appended. Small and grey so it reads as a
// signature, not a call to action.
//
// Pure and dependency free: alert-email.ts reaches it from the VPS runner.
// ============================================================================

/** The `ref` param is how Day3 counts clicks from exit1 mail. */
export const DAY3_FOOTER_URL = "https://day3.app/?ref=exit1-email";

export const DAY3_FOOTER_TEXT = `Sent with Day3: ${DAY3_FOOTER_URL}`;

export const DAY3_FOOTER_HTML =
  `<p style="margin:16px auto 0 auto;padding:0 16px;text-align:center;` +
  `font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;` +
  `font-size:11px;line-height:1.5;color:#94a3b8">` +
  `Sent with <a href="${DAY3_FOOTER_URL}" style="color:#94a3b8;text-decoration:underline">Day3</a></p>`;

/** Add the footer to an HTML body. Idempotent. */
export function withDay3FooterHtml(html: string): string {
  if (html.includes(DAY3_FOOTER_URL)) return html;
  const bodyClose = html.toLowerCase().lastIndexOf("</body>");
  if (bodyClose === -1) return `${html}\n${DAY3_FOOTER_HTML}`;
  return `${html.slice(0, bodyClose)}${DAY3_FOOTER_HTML}\n${html.slice(bodyClose)}`;
}

/** Add the footer to a plain-text body, after a blank line. Idempotent. */
export function withDay3FooterText(text: string): string {
  if (text.includes(DAY3_FOOTER_URL)) return text;
  return `${text.replace(/\s+$/, "")}\n\n${DAY3_FOOTER_TEXT}\n`;
}
