import type { ScannedDocument } from '../types';
import {
  decryptApiKeyForAccount,
  encryptApiKeyForAccount,
  type LocalAiPreferences,
  type SyncedAiPreferences,
} from './aiSettings';

export const FOLIOSCAN_DRIVE_FOLDER_NAME = 'FolioScan';
export const FOLIOSCAN_SYNC_FILENAME = 'folioscan-sync.json';
const LOCAL_HAS_USER_EDITS_KEY = 'folioscan_user_modified_v1';
const LAST_SYNCED_UID_KEY = 'folioscan_last_uid_v1';

export const STARTER_DOC_IDS = new Set([
  'doc-invoice-luna',
  'doc-notes-phase2',
  'doc-contract-service',
  'doc-receipt-cafe',
]);

function isJsonResponse(res: Response): boolean {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('application/json');
}

export interface CloudSyncPayload {
  version: 1;
  updatedAt: string;
  theme: 'light' | 'dark';
  documents: ScannedDocument[];
  aiConfig: SyncedAiPreferences;
}

export function markLocalLibraryTouched(): void {
  try {
    localStorage.setItem(LOCAL_HAS_USER_EDITS_KEY, '1');
  } catch {
    // Ignore storage errors
  }
}

export function hasLocalLibraryEdits(): boolean {
  try {
    return localStorage.getItem(LOCAL_HAS_USER_EDITS_KEY) === '1';
  } catch {
    return false;
  }
}

export function clearLocalLibraryTouched(): void {
  try {
    localStorage.removeItem(LOCAL_HAS_USER_EDITS_KEY);
  } catch {
    // Ignore
  }
}

export function getLastSyncedAccountUid(): string | null {
  try {
    const uid = localStorage.getItem(LAST_SYNCED_UID_KEY);
    return uid && uid.trim() ? uid.trim() : null;
  } catch {
    return null;
  }
}

export function setLastSyncedAccountUid(uid: string | null): void {
  try {
    if (uid && uid.trim()) {
      localStorage.setItem(LAST_SYNCED_UID_KEY, uid.trim());
    } else {
      localStorage.removeItem(LAST_SYNCED_UID_KEY);
    }
  } catch {
    // Ignore
  }
}

export function compactDocumentsForSync(docs: readonly ScannedDocument[]): ScannedDocument[] {
  return docs.map((d) => ({
    ...d,
    originalBase64: undefined,
    pages: Array.isArray(d.pages) ? d.pages : [],
  }));
}

export function excludeStarterSampleDocs(docs: readonly ScannedDocument[]): ScannedDocument[] {
  return docs.filter((d) => d && typeof d.id === 'string' && !STARTER_DOC_IDS.has(d.id));
}

export function isStarterSampleOnly(docs: readonly ScannedDocument[]): boolean {
  if (docs.length === 0) return false;
  return docs.every((d) => STARTER_DOC_IDS.has(d.id));
}

/**
 * Resolves which local documents may enter a Google-synced account:
 * untouched guest state or starter demo samples are always removed so every
 * newly connected account starts cleanly with 0 documents unless the user
 * explicitly scanned/imported their own documents beforehand.
 */
export function prepareLocalDocsForAccount(
  localDocs: readonly ScannedDocument[],
  localEditedByUser: boolean
): ScannedDocument[] {
  if (!localEditedByUser) return [];
  return compactDocumentsForSync(excludeStarterSampleDocs(localDocs));
}

export function mergeDocumentsForAccount(
  localDocs: readonly ScannedDocument[],
  cloudDocs: readonly ScannedDocument[],
  localEditedByUser: boolean
): ScannedDocument[] {
  const nonStarterLocalDocs = excludeStarterSampleDocs(localDocs);
  if (cloudDocs.length === 0) {
    return localEditedByUser ? compactDocumentsForSync(nonStarterLocalDocs) : [];
  }
  if (nonStarterLocalDocs.length === 0) {
    return compactDocumentsForSync(cloudDocs);
  }
  // Fresh device with untouched local docs -> load the signed-in account's real cloud documents cleanly
  if (!localEditedByUser && isStarterSampleOnly(localDocs)) {
    return compactDocumentsForSync(cloudDocs);
  }

  const byId = new Map<string, ScannedDocument>();
  for (const doc of cloudDocs) {
    if (doc && typeof doc.id === 'string') {
      byId.set(doc.id, doc);
    }
  }
  for (const doc of nonStarterLocalDocs) {
    if (!doc || typeof doc.id !== 'string') continue;
    const existing = byId.get(doc.id);
    if (!existing) {
      byId.set(doc.id, doc);
      continue;
    }
    const localTime = Date.parse(doc.updatedAt || doc.createdAt || '') || 0;
    const cloudTime = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
    if (localTime >= cloudTime) {
      byId.set(doc.id, doc);
    }
  }

  return compactDocumentsForSync(Array.from(byId.values()));
}

export async function buildCloudSyncPayload(params: {
  uid: string;
  theme: 'light' | 'dark';
  documents: readonly ScannedDocument[];
  aiPrefs: LocalAiPreferences;
}): Promise<CloudSyncPayload> {
  const encryptedApiKey = params.aiPrefs.apiKey
    ? await encryptApiKeyForAccount(params.aiPrefs.apiKey, params.uid)
    : '';
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    theme: params.theme,
    documents: compactDocumentsForSync(params.documents),
    aiConfig: {
      modelMode: params.aiPrefs.modelMode,
      selectedModel: params.aiPrefs.selectedModel,
      ...(encryptedApiKey ? { encryptedApiKey } : {}),
      updatedAt: params.aiPrefs.updatedAt || new Date().toISOString(),
    },
  };
}

export async function resolveSyncedAiPreferences(
  cloudConfig: SyncedAiPreferences | undefined,
  localPrefs: LocalAiPreferences,
  uid: string
): Promise<LocalAiPreferences> {
  if (!cloudConfig) return localPrefs;
  const localTs = Date.parse(localPrefs.updatedAt || '') || 0;
  const cloudTs = Date.parse(cloudConfig.updatedAt || '') || 0;

  let cloudKey = '';
  if (cloudConfig.encryptedApiKey) {
    cloudKey = await decryptApiKeyForAccount(cloudConfig.encryptedApiKey, uid);
  }

  if (cloudTs > localTs || (!localPrefs.apiKey && Boolean(cloudKey))) {
    return {
      apiKey: cloudKey || localPrefs.apiKey,
      modelMode: cloudConfig.modelMode === 'manual' ? 'manual' : 'auto',
      selectedModel: cloudConfig.selectedModel || '',
      updatedAt: cloudConfig.updatedAt || new Date().toISOString(),
    };
  }
  return localPrefs;
}

// --- Direct Google Drive API helpers (used both natively on static GitHub Pages and when backend routes return 404/405) ---

async function findFolioScanFoldersDirect(accessToken: string): Promise<Array<{ id: string; name: string }>> {
  const q = `mimeType='application/vnd.google-apps.folder' and name='${FOLIOSCAN_DRIVE_FOLDER_NAME}' and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?pageSize=20&fields=files(id,name)&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) throw new Error('AUTH_EXPIRED');
  if (!res.ok) throw new Error('Impossible de lire Google Drive.');
  const data = (await res.json()) as { files?: Array<{ id: string; name: string }> };
  return Array.isArray(data.files) ? data.files : [];
}

async function ensureFolioScanFolderDirect(accessToken: string): Promise<string> {
  const existing = await findFolioScanFoldersDirect(accessToken);
  if (existing.length > 0) return existing[0].id;
  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: FOLIOSCAN_DRIVE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  if (createRes.status === 401) throw new Error('AUTH_EXPIRED');
  if (!createRes.ok) throw new Error('Impossible de créer le dossier FolioScan sur Drive.');
  const created = (await createRes.json()) as { id: string };
  return created.id;
}

async function findSyncFileInFolderDirect(
  accessToken: string,
  folderId: string
): Promise<string | null> {
  const q = `'${folderId}' in parents and name='${FOLIOSCAN_SYNC_FILENAME}' and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?pageSize=5&fields=files(id,name)&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) throw new Error('AUTH_EXPIRED');
  if (!res.ok) return null;
  const data = (await res.json()) as { files?: Array<{ id: string }> };
  return data.files?.[0]?.id ?? null;
}

export async function loadDriveSyncState(
  accessToken: string
): Promise<CloudSyncPayload | null> {
  // Try backend route first (when running with server.ts), fall back seamlessly to direct Drive API (GitHub Pages)
  try {
    const res = await fetch('/api/workspace/drive/sync', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 401) throw new Error('AUTH_EXPIRED');
    const jsonOk = isJsonResponse(res);
    if (res.ok && jsonOk) {
      const data = (await res.json()) as { payload?: CloudSyncPayload | null };
      return data?.payload ?? null;
    }
    if (res.status !== 404 && res.status !== 405 && jsonOk) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData?.error || 'Synchronisation Drive impossible.');
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'AUTH_EXPIRED') throw err;
  }

  const folders = await findFolioScanFoldersDirect(accessToken);
  if (folders.length === 0) return null;
  const fileId = await findSyncFileInFolderDirect(accessToken, folders[0].id);
  if (!fileId) return null;
  const dl = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (dl.status === 401) throw new Error('AUTH_EXPIRED');
  if (!dl.ok) return null;
  return (await dl.json()) as CloudSyncPayload;
}

export async function saveDriveSyncState(
  accessToken: string,
  payload: CloudSyncPayload
): Promise<void> {
  const jsonStr = JSON.stringify(payload);
  try {
    const res = await fetch('/api/workspace/drive/sync', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: jsonStr,
    });
    if (res.status === 401) throw new Error('AUTH_EXPIRED');
    const jsonOk = isJsonResponse(res);
    if (res.ok && jsonOk) return;
    if (res.status !== 404 && res.status !== 405 && jsonOk) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData?.error || 'Enregistrement Drive impossible.');
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'AUTH_EXPIRED') throw err;
  }

  const folderId = await ensureFolioScanFolderDirect(accessToken);
  const existingFileId = await findSyncFileInFolderDirect(accessToken, folderId);

  const boundary = `fs_sync_${Date.now().toString(16)}`;
  const metadata = JSON.stringify(
    existingFileId
      ? { name: FOLIOSCAN_SYNC_FILENAME, mimeType: 'application/json' }
      : { name: FOLIOSCAN_SYNC_FILENAME, mimeType: 'application/json', parents: [folderId] }
  );
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${jsonStr}\r\n` +
    `--${boundary}--`;

  const uploadUrl = existingFileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${existingFileId}?uploadType=multipart`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

  const up = await fetch(uploadUrl, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  if (up.status === 401) throw new Error('AUTH_EXPIRED');
  if (!up.ok) throw new Error('Échec de synchronisation vers Google Drive.');
}

export async function purgeDriveFolioScanFolder(
  accessToken: string
): Promise<{ deletedCount: number }> {
  try {
    const res = await fetch('/api/workspace/drive/sync', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 401) throw new Error('AUTH_EXPIRED');
    const jsonOk = isJsonResponse(res);
    if (res.ok && jsonOk) {
      return (await res.json()) as { deletedCount: number };
    }
    if (res.status !== 404 && res.status !== 405 && jsonOk) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData?.error || 'Suppression du dossier Drive impossible.');
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'AUTH_EXPIRED') throw err;
  }

  const folders = await findFolioScanFoldersDirect(accessToken);
  let deletedCount = 0;

  for (const folder of folders) {
    const q = `'${folder.id}' in parents and trashed=false`;
    const listRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?pageSize=100&fields=files(id)&q=${encodeURIComponent(q)}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (listRes.status === 401) throw new Error('AUTH_EXPIRED');
    if (listRes.ok) {
      const listData = (await listRes.json()) as { files?: Array<{ id: string }> };
      for (const file of listData.files ?? []) {
        const delChild = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (delChild.ok) deletedCount++;
      }
    }

    const delFolder = await fetch(`https://www.googleapis.com/drive/v3/files/${folder.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (delFolder.status === 401) throw new Error('AUTH_EXPIRED');
    if (delFolder.ok) deletedCount++;
  }

  return { deletedCount };
}
