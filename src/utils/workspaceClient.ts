import type { WorkspaceDriveFile } from '../types';
import { buildGmailDraftOpenUrl, buildRawMimeEmail, type EmailAttachment } from './gmailMime';

function isJsonResponse(res: Response): boolean {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('application/json');
}

export async function listWorkspaceDriveFiles(accessToken: string): Promise<{
  status: number;
  files: WorkspaceDriveFile[];
  error?: string;
}> {
  try {
    const res = await fetch('/api/workspace/drive/files', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status !== 404 && res.status !== 405 && isJsonResponse(res)) {
      const data = await res.json();
      if (!res.ok) {
        return {
          status: res.status,
          files: [],
          error: data?.error?.message || data?.error || 'Impossible de lire Google Drive.',
        };
      }
      return { status: res.status, files: Array.isArray(data.files) ? data.files : [] };
    }
  } catch {
    // Fall back to direct Google Drive API (static GitHub Pages)
  }

  const url =
    'https://www.googleapis.com/drive/v3/files?pageSize=25&orderBy=modifiedTime%20desc&fields=files(id,name,mimeType,modifiedTime,size,webViewLink)&q=trashed%3Dfalse';
  const upstream = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await upstream.json();
  if (!upstream.ok) {
    return {
      status: upstream.status,
      files: [],
      error: data?.error?.message || 'Impossible de lire Google Drive.',
    };
  }
  return { status: upstream.status, files: Array.isArray(data.files) ? data.files : [] };
}

export async function listWorkspaceDriveFolders(
  accessToken: string,
  parentId: string | null
): Promise<{
  status: number;
  folders: Array<{ id: string; name: string }>;
  error?: string;
}> {
  try {
    const qs = parentId ? `?parentId=${encodeURIComponent(parentId)}` : '';
    const res = await fetch(`/api/workspace/drive/folders${qs}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status !== 404 && res.status !== 405 && isJsonResponse(res)) {
      const data = await res.json();
      if (!res.ok) {
        return {
          status: res.status,
          folders: [],
          error: data?.error?.message || data?.error || 'Impossible de parcourir Google Drive.',
        };
      }
      return { status: res.status, folders: Array.isArray(data.files) ? data.files : [] };
    }
  } catch {
    // Static hosting fallback
  }

  const safeParent = parentId && /^[a-zA-Z0-9_-]{4,120}$/.test(parentId) ? parentId : 'root';
  const q = `mimeType='application/vnd.google-apps.folder' and '${safeParent}' in parents and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?pageSize=50&orderBy=name&fields=files(id,name)&q=${encodeURIComponent(q)}`;
  const upstream = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await upstream.json();
  if (!upstream.ok) {
    return {
      status: upstream.status,
      folders: [],
      error: data?.error?.message || 'Impossible de parcourir Google Drive.',
    };
  }
  return { status: upstream.status, folders: Array.isArray(data.files) ? data.files : [] };
}

export async function uploadFileToDrive(params: {
  accessToken: string;
  filename: string;
  mimeType: string;
  base64: string;
  folderId?: string | null;
}): Promise<{
  status: number;
  data?: { id?: string; name?: string; webViewLink?: string };
  error?: string;
}> {
  try {
    const res = await fetch('/api/workspace/drive/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.accessToken}`,
      },
      body: JSON.stringify({
        filename: params.filename,
        mimeType: params.mimeType,
        base64: params.base64,
        ...(params.folderId ? { folderId: params.folderId } : {}),
      }),
    });
    if (res.status !== 404 && res.status !== 405 && isJsonResponse(res)) {
      const data = await res.json();
      if (!res.ok) {
        return {
          status: res.status,
          error: data?.error?.message || data?.error || 'Échec upload Google Drive.',
        };
      }
      return { status: res.status, data };
    }
  } catch {
    // Static hosting fallback
  }

  const boundary = `fs_drive_${Date.now().toString(16)}`;
  const safeFolder =
    params.folderId && /^[a-zA-Z0-9_-]{4,120}$/.test(params.folderId.trim())
      ? params.folderId.trim()
      : null;
  const metadata = JSON.stringify({
    name: params.filename.slice(0, 120),
    mimeType: params.mimeType,
    ...(safeFolder ? { parents: [safeFolder] } : {}),
  });

  const binary = atob(params.base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  const enc = new TextEncoder();
  const preamble = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${params.mimeType}\r\n\r\n`
  );
  const closing = enc.encode(`\r\n--${boundary}--`);
  const body = new Blob([preamble, bytes, closing]);

  const upstream = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,parents',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    }
  );
  const data = (await upstream.json().catch(() => ({}))) as {
    id?: string;
    name?: string;
    webViewLink?: string;
    error?: { message?: string };
  };
  if (!upstream.ok) {
    return {
      status: upstream.status,
      error: data?.error?.message || 'Échec upload Google Drive.',
    };
  }
  return { status: upstream.status, data };
}

export async function createGmailDraftWithAttachment(params: {
  accessToken: string;
  to: string;
  subject: string;
  body: string;
  userEmail: string;
  attachments: EmailAttachment[];
}): Promise<{
  status: number;
  messageId?: string;
  openUrl?: string;
  error?: string;
}> {
  try {
    const res = await fetch('/api/workspace/gmail/draft', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.accessToken}`,
      },
      body: JSON.stringify({
        to: params.to,
        subject: params.subject,
        body: params.body,
        userEmail: params.userEmail,
        attachments: params.attachments,
      }),
    });
    if (res.status !== 404 && res.status !== 405 && isJsonResponse(res)) {
      const data = await res.json();
      if (!res.ok) {
        return {
          status: res.status,
          error: data?.error?.message || data?.error || 'Erreur Gmail.',
        };
      }
      return {
        status: res.status,
        messageId: data?.messageId || data?.message?.id || '',
        openUrl: data?.openUrl,
      };
    }
  } catch {
    // Static hosting fallback
  }

  const rawMime = buildRawMimeEmail({
    to: params.to,
    subject: params.subject,
    body: params.body,
    attachments: params.attachments,
  });

  const upstream = await fetch(
    'https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts?uploadType=media',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'message/rfc822',
      },
      body: rawMime,
    }
  );
  const data = (await upstream.json().catch(() => ({}))) as {
    message?: { id?: string };
    error?: { message?: string };
  };
  if (!upstream.ok) {
    return {
      status: upstream.status,
      error: data?.error?.message || 'Erreur de création du brouillon Gmail.',
    };
  }
  const messageId = typeof data?.message?.id === 'string' ? data.message.id : '';
  const openUrl = buildGmailDraftOpenUrl(messageId, params.userEmail);
  return { status: upstream.status, messageId, openUrl };
}
