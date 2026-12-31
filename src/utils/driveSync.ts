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
const PENDING_SYNC_UID_PREFIX = 'folioscan_pending_sync_v1_';
const DEFAULT_MAX_SYNC_BYTES = 18_000_000;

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

export function setPendingDriveSync(uid: string | null): void {
  if (!uid || !uid.trim()) return;
  try {
    localStorage.setItem(`${PENDING_SYNC_UID_PREFIX}${uid.trim()}`, '1');
  } catch {
    // Ignore
  }
}

export function hasPendingDriveSync(uid: string | null): boolean {
  if (!uid || !uid.trim()) return false;
  try {
    return localStorage.getItem(`${PENDING_SYNC_UID_PREFIX}${uid.trim()}`) === '1';
  } catch {
    return false;
  }
}

export function clearPendingDriveSync(uid: string | null): void {
  if (!uid || !uid.trim()) return;
  try {
    localStorage.removeItem(`${PENDING_SYNC_UID_PREFIX}${uid.trim()}`);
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

export function fitPayloadWithinSyncLimit(
  payload: CloudSyncPayload,
  maxBytes = DEFAULT_MAX_SYNC_BYTES
): CloudSyncPayload {
  const serialized = JSON.stringify(payload);
  if (serialized.length <= maxBytes) return payload;

  // Strip redundant raw camera originals ONLY on pages that already have a rendered flatbed scan
  const slimDocs: ScannedDocument[] = payload.documents.map((doc) => ({
    ...doc,
    originalBase64: undefined,
    pages: (doc.pages || []).map((page) =>
      page.processedDataUrl && page.processedDataUrl !== page.rawDataUrl
        ? { ...page, rawDataUrl: page.processedDataUrl }
        : page
    ),
  }));

  return {
    ...payload,
    documents: slimDocs,
  };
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
    if (doc && typeof doc.id === 'string' && !STARTER_DOC_IDS.has(doc.id)) {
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

  return compactDocumentsForSync(
    Array.from(byId.values()).sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return tb - ta;
    })
  );
}

/**
 * Merges multiple CloudSyncPayloads found across duplicate `FolioScan` folders
 * or sync files on Google Drive so mobile and PC never diverge on split folders.
 */
export function mergeCloudPayloads(
  payloads: readonly (CloudSyncPayload | null | undefined)[]
): CloudSyncPayload | null {
  const valid = payloads.filter(
    (p): p is CloudSyncPayload => Boolean(p && typeof p === 'object' && Array.isArray(p.documents))
  );
  if (valid.length === 0) return null;
  if (valid.length === 1) {
    return {
      version: 1,
      updatedAt: valid[0].updatedAt || new Date().toISOString(),
      theme: valid[0].theme === 'dark' ? 'dark' : 'light',
      documents: compactDocumentsForSync(excludeStarterSampleDocs(valid[0].documents)),
      aiConfig: valid[0].aiConfig ?? { modelMode: 'auto', selectedModel: '', updatedAt: '' },
    };
  }

  const sortedByAge = [...valid].sort((a, b) => {
    const ta = Date.parse(a.updatedAt || '') || 0;
    const tb = Date.parse(b.updatedAt || '') || 0;
    return tb - ta;
  });

  const byId = new Map<string, ScannedDocument>();
  for (const p of valid) {
    for (const doc of p.documents) {
      if (!doc || typeof doc.id !== 'string' || STARTER_DOC_IDS.has(doc.id)) continue;
      const existing = byId.get(doc.id);
      if (!existing) {
        byId.set(doc.id, doc);
        continue;
      }
      const docTime = Date.parse(doc.updatedAt || doc.createdAt || '') || 0;
      const curTime = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
      if (docTime > curTime) {
        byId.set(doc.id, doc);
      }
    }
  }

  const mergedDocs = compactDocumentsForSync(
    Array.from(byId.values()).sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return tb - ta;
    })
  );

  // Pick newest aiConfig (retaining encryptedApiKey if newest omits it)
  let bestAi: SyncedAiPreferences = { modelMode: 'auto', selectedModel: '', updatedAt: '' };
  let bestAiTime = -1;
  let fallbackEncryptedKey = '';
  for (const p of sortedByAge) {
    const cfg = p.aiConfig;
    if (!cfg) continue;
    if (!fallbackEncryptedKey && cfg.encryptedApiKey) {
      fallbackEncryptedKey = cfg.encryptedApiKey;
    }
    const ts = Date.parse(cfg.updatedAt || p.updatedAt || '') || 0;
    if (ts > bestAiTime) {
      bestAiTime = ts;
      bestAi = { ...cfg };
    }
  }
  if (!bestAi.encryptedApiKey && fallbackEncryptedKey) {
    bestAi.encryptedApiKey = fallbackEncryptedKey;
  }

  const newest = sortedByAge[0];
  return {
    version: 1,
    updatedAt: newest.updatedAt || new Date().toISOString(),
    theme: newest.theme === 'dark' ? 'dark' : 'light',
    documents: mergedDocs,
    aiConfig: bestAi,
  };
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
    documents: compactDocumentsForSync(excludeStarterSampleDocs(params.documents)),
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
  const url = `https://www.googleapis.com/drive/v3/files?pageSize=20&orderBy=modifiedTime desc&fields=files(id,name)&q=${encodeURIComponent(q)}`;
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

async function findSyncFilesInFolderDirect(
  accessToken: string,
  folderId: string
): Promise<string[]> {
  const q = `'${folderId}' in parents and name='${FOLIOSCAN_SYNC_FILENAME}' and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?pageSize=10&orderBy=modifiedTime desc&fields=files(id,name)&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 401) throw new Error('AUTH_EXPIRED');
  if (!res.ok) return [];
  const data = (await res.json()) as { files?: Array<{ id: string }> };
  return Array.isArray(data.files) ? data.files.map((f) => f.id).filter(Boolean) : [];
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

  const collectedPayloads: CloudSyncPayload[] = [];
  for (const folder of folders.slice(0, 5)) {
    const fileIds = await findSyncFilesInFolderDirect(accessToken, folder.id);
    for (const fileId of fileIds.slice(0, 3)) {
      const dl = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (dl.status === 401) throw new Error('AUTH_EXPIRED');
      if (!dl.ok) continue;
      const parsed = (await dl.json().catch(() => null)) as CloudSyncPayload | null;
      if (parsed && Array.isArray(parsed.documents)) {
        collectedPayloads.push(parsed);
      }
    }
  }

  return mergeCloudPayloads(collectedPayloads);
}

export async function saveDriveSyncState(
  accessToken: string,
  payload: CloudSyncPayload
): Promise<void> {
  const safePayload = fitPayloadWithinSyncLimit(payload);
  const jsonStr = JSON.stringify(safePayload);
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
  const existingFileIds = await findSyncFilesInFolderDirect(accessToken, folderId);
  const existingFileId = existingFileIds[0] ?? null;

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
