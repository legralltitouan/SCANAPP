export interface EmailAttachment {
  base64: string;
  filename: string;
  mimeType?: string;
}

export interface BuildRawMimeEmailParams {
  to: string;
  subject: string;
  body: string;
  attachmentBase64?: string;
  attachmentFilename?: string;
  attachmentMimeType?: string;
  attachments?: EmailAttachment[];
  boundary?: string;
}

export function sanitizeEmailHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export function stripBase64PrefixAndWhitespace(raw: string): string {
  const trimmed = raw.trim();
  const withoutPrefix =
    trimmed.startsWith('data:') && trimmed.includes(',')
      ? trimmed.slice(trimmed.indexOf(',') + 1)
      : trimmed;
  return withoutPrefix.replace(/\s+/g, '');
}

export function wrapBase64Lines(b64: string, width = 76): string[] {
  if (!b64) return [];
  return b64.match(new RegExp(`.{1,${width}}`, 'g')) ?? [];
}

export function toAsciiFilename(filename: string): string {
  const normalized = sanitizeEmailHeader(filename)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized || 'document.pdf';
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function buildRawMimeEmail(params: BuildRawMimeEmailParams): string {
  const boundary =
    params.boundary ||
    `folioscan_${Date.now().toString(16)}_${Math.random().toString(16).slice(2, 8)}`;
  const cleanSubject = sanitizeEmailHeader(params.subject || 'Document FolioScan');
  const encodedSubject = `=?UTF-8?B?${utf8ToBase64(cleanSubject)}?=`;

  const lines: string[] = [
    ...(params.to.trim() ? [`To: ${sanitizeEmailHeader(params.to.trim())}`] : []),
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
  ];

  const allAttachments: EmailAttachment[] = [];
  if (Array.isArray(params.attachments)) {
    for (const att of params.attachments) {
      if (att?.base64 && att?.filename) allAttachments.push(att);
    }
  } else if (params.attachmentBase64 && params.attachmentFilename) {
    allAttachments.push({
      base64: params.attachmentBase64,
      filename: params.attachmentFilename,
      mimeType: params.attachmentMimeType,
    });
  }

  const bodyB64Lines = wrapBase64Lines(utf8ToBase64(params.body || ''));

  if (allAttachments.length > 0) {
    lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    lines.push('');
    lines.push(`--${boundary}`);
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(...bodyB64Lines);
    lines.push('');
    for (const att of allAttachments) {
      const cleanUtf8Name = sanitizeEmailHeader(att.filename).replace(/["\\]/g, '_');
      const asciiName = toAsciiFilename(cleanUtf8Name);
      const rfc2231Name = encodeURIComponent(cleanUtf8Name).replace(/'/g, '%27');
      const safeMime = sanitizeEmailHeader(att.mimeType || 'application/pdf');
      const cleanB64 = stripBase64PrefixAndWhitespace(att.base64);
      lines.push(`--${boundary}`);
      lines.push(`Content-Type: ${safeMime}; name="${asciiName}"`);
      lines.push('Content-Transfer-Encoding: base64');
      lines.push(
        `Content-Disposition: attachment; filename="${asciiName}"; filename*=UTF-8''${rfc2231Name}`
      );
      lines.push('');
      lines.push(...wrapBase64Lines(cleanB64));
      lines.push('');
    }
    lines.push(`--${boundary}--`);
  } else {
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(...bodyB64Lines);
  }

  return lines.join('\r\n');
}

export function buildGmailDraftOpenUrl(messageId: string, userEmail?: string): string {
  const cleanEmail =
    typeof userEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(userEmail.trim())
      ? userEmail.trim()
      : '';
  const base = cleanEmail
    ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(cleanEmail)}`
    : 'https://mail.google.com/mail/u/0/';
  const cleanId = messageId.trim();
  return cleanId ? `${base}#inbox?compose=${encodeURIComponent(cleanId)}` : `${base}#drafts`;
}

export type MobilePlatform = 'ios' | 'android' | 'desktop';

export function detectMobilePlatform(
  userAgent?: string,
  platform?: string,
  maxTouchPoints?: number
): MobilePlatform {
  const ua =
    typeof userAgent === 'string'
      ? userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  const plat =
    typeof platform === 'string'
      ? platform
      : typeof navigator !== 'undefined'
        ? navigator.platform || ''
        : '';
  const touches =
    typeof maxTouchPoints === 'number'
      ? maxTouchPoints
      : typeof navigator !== 'undefined'
        ? navigator.maxTouchPoints || 0
        : 0;

  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  // iPadOS 13+ reports MacIntel with touch points
  if (/mac/i.test(plat) && touches > 1) return 'ios';
  return 'desktop';
}

export function buildGmailMobileAppUrl(
  platform: MobilePlatform,
  fallbackWebUrl?: string
): string {
  const safeFallback =
    fallbackWebUrl?.trim() || 'https://mail.google.com/mail/u/0/#drafts';
  if (platform === 'ios') {
    return 'googlegmail://';
  }
  if (platform === 'android') {
    // Android Gmail (com.google.android.gm) does NOT support googlegmail:// scheme;
    // using scheme=googlegmail forces Android Chrome to redirect to Google Play Store.
    // Launching MAIN/LAUNCHER on com.google.android.gm with S.browser_fallback_url opens
    // the installed Gmail app directly, or falls back cleanly to Gmail web draft if absent.
    return `intent:#Intent;action=android.intent.action.MAIN;category=android.intent.category.LAUNCHER;package=com.google.android.gm;S.browser_fallback_url=${encodeURIComponent(safeFallback)};end`;
  }
  return safeFallback;
}


