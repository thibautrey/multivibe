import { escapeHtml } from "./templates.js";

/**
 * Dependency-free HTML shell for the unsubscribe pages.
 *
 * Every list of emails renders the same card, so a member who follows a footer
 * link from any message lands on a page that belongs to the dashboard. The
 * caller supplies the copy; the shell only escapes it and sets the document
 * metadata (no scripts, no external resources).
 */
export function unsubscribePageShell(
  title: string,
  body: string,
  lang = "en",
): string {
  return `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)} · MultiVibe</title>
</head>
<body style="margin:0;padding:0;background:#0b1210;color:#edf5f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#0b1210;">
<tr>
<td align="center" style="padding:48px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;background:#141d19;border:1px solid #2c3930;border-radius:16px;">
<tr>
<td style="padding:30px 32px 32px;">
<div style="font-size:22px;line-height:28px;font-weight:800;letter-spacing:-0.02em;">Multi<span style="color:#72f7b9;">Vibe</span></div>
<h1 style="margin:22px 0 12px;font-size:22px;line-height:30px;font-weight:800;">${escapeHtml(title)}</h1>
${body}
</td>
</tr>
</table>
</td>
</tr>
</table>
</body>
</html>`;
}
