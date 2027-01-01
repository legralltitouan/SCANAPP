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
const LOCAL_DELETED_TOMBSTONES_KEY = 'folioscan_deleted_docs_v1';
const LAST_SYNCED_UID_KEY = 'folioscan_last_uid_v1';
const PENDING_SYNC_UID_PREFIX = 'folioscan_pending_sync_v1_';
const DEFAULT_MAX_SYNC_BYTES = 18_000_000;
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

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

export interface DeletedDocTombstone {
  id: string;
  deletedAt: string;
}

export interface CloudSyncPayload {
  version: 1;
  updatedAt: string;
  theme: 'light' | 'dark';
  themeUpdatedAt?: string;
  galleryOrder?: string[];
  orderUpdatedAt?: string;
  documents: ScannedDocument[];
  deletedDocIds?: DeletedDocTombstone[];
  aiConfig: SyncedAiPreferences;
}

export function getMonotonicIsoTimestamp(...existingIsoValues: Array<string | undefined | null>): string {
  let maxMs = Date.now();
  for (const val of existingIsoValues) {
    const parsed = Date.parse(val || '');
    if (Number.isFinite(parsed) && parsed >= maxMs) {
      maxMs = parsed + 1;
    }
  }
  return new Date(maxMs).toISOString();
}

export function normalizeDeletedTombstones(
  list: readonly DeletedDocTombstone[] | undefined,
  nowMs = Date.now()
): DeletedDocTombstone[] {
  if (!Array.isArray(list) || list.length === 0) return [];
  const byId = new Map<string, DeletedDocTombstone>();
  for (const item of list) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
    if (STARTER_DOC_IDS.has(item.id)) continue;
    const ts = Date.parse(item.deletedAt || '');
    if (!Number.isFinite(ts)) continue;
    if (nowMs - ts > TOMBSTONE_RETENTION_MS) continue;
    const existing = byId.get(item.id);
    if (!existing || ts > (Date.parse(existing.deletedAt) || 0)) {
      byId.set(item.id, { id: item.id, deletedAt: new Date(ts).toISOString() });
    }
  }
  return Array.from(byId.values()).sort(
    (a, b) => (Date.parse(b.deletedAt) || 0) - (Date.parse(a.deletedAt) || 0)
  );
}

export function mergeDeletedTombstones(
  a: readonly DeletedDocTombstone[] | undefined,
  b: readonly DeletedDocTombstone[] | undefined,
  nowMs = Date.now()
): DeletedDocTombstone[] {
  return normalizeDeletedTombstones([...(a ?? []), ...(b ?? [])], nowMs);
}

export function loadLocalDeletedTombstones(): DeletedDocTombstone[] {
  try {
    const raw = localStorage.getItem(LOCAL_DELETED_TOMBSTONES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? normalizeDeletedTombstones(parsed) : [];
  } catch {
    return [];
  }
}

export function saveLocalDeletedTombstones(list: readonly DeletedDocTombstone[]): void {
  try {
    const normalized = normalizeDeletedTombstones(list);
    if (normalized.length === 0) {
      localStorage.removeItem(LOCAL_DELETED_TOMBSTONES_KEY);
    } else {
      localStorage.setItem(LOCAL_DELETED_TOMBSTONES_KEY, JSON.stringify(normalized));
    }
  } catch {
    // Ignore storage errors
  }
}

export function recordLocalDeletedTombstone(docId: string, deletedAt = new Date().toISOString()): DeletedDocTombstone[] {
  const next = mergeDeletedTombstones(loadLocalDeletedTombstones(), [{ id: docId, deletedAt }]);
  saveLocalDeletedTombstones(next);
  return next;
}

export function removeLocalDeletedTombstone(docIds: string | readonly string[]): DeletedDocTombstone[] {
  const idsToRemove = new Set(
    (Array.isArray(docIds) ? docIds : [docIds])
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter(Boolean)
  );
  if (idsToRemove.size === 0) return loadLocalDeletedTombstones();
  const next = loadLocalDeletedTombstones().filter((t) => !idsToRemove.has(t.id));
  saveLocalDeletedTombstones(next);
  return next;
}

export function clearLocalDeletedTombstones(): void {
  try {
    localStorage.removeItem(LOCAL_DELETED_TOMBSTONES_KEY);
  } catch {
    // Ignore
  }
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

export function computeDocsSyncSignature(docs: readonly ScannedDocument[]): string {
  return docs
    .map((d) => {
      const pageSig = (d.pages || [])
        .map(
          (p) =>
            `${p.id}:${p.look}:${p.rotation}:${p.translatedDataUrl ? 1 : 0}:${p.ocrBlocks?.length || 0}`
        )
        .join(',');
      return [
        d.id,
        d.updatedAt || d.createdAt || '',
        d.starred ? '1' : '0',
        d.hasCustomTitle ? '1' : '0',
        d.title || '',
        d.category || 'Autre',
        (d.tags || []).join(';'),
        (d.summary || '').length,
        (d.ocrText || '').length,
        d.keyFields?.length || 0,
        d.actionItems?.length || 0,
        pageSig,
      ].join(':');
    })
    .join('|');
}

export function fitPayloadWithinSyncLimit(
  payload: CloudSyncPayload,
  maxBytes = DEFAULT_MAX_SYNC_BYTES
): CloudSyncPayload {
  const serialized = JSON.stringify(payload);
  if (serialized.length <= maxBytes) return payload;

  // Step 1: Strip redundant raw camera originals ONLY on pages that already have a rendered flatbed scan
  const slimDocs: ScannedDocument[] = payload.documents.map((doc) => ({
    ...doc,
    originalBase64: undefined,
    pages: (doc.pages || []).map((page) =>
      page.processedDataUrl && page.processedDataUrl !== page.rawDataUrl
        ? { ...page, rawDataUrl: page.processedDataUrl }
        : page
    ),
  }));

  const step1Payload: CloudSyncPayload = {
    ...payload,
    documents: slimDocs,
  };
  if (JSON.stringify(step1Payload).length <= maxBytes) return step1Payload;

  // Step 2: Strip heavy cached translatedDataUrl images if cumulative gallery still exceeds limit
  // (translatedBlocks are preserved so translations can still be re-rendered locally)
  const slimDocsNoTranslatedImg: ScannedDocument[] = slimDocs.map((doc) => ({
    ...doc,
    pages: doc.pages.map((page) => ({
      ...page,
      translatedDataUrl: undefined,
    })),
  }));
  return {
    ...step1Payload,
    documents: slimDocsNoTranslatedImg,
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

function isDeletedByTombstone(
  doc: ScannedDocument,
  tombstoneMap: ReadonlyMap<string, number>
): boolean {
  const delTs = tombstoneMap.get(doc.id);
  if (delTs === undefined) return false;
  const docTs = Date.parse(doc.updatedAt || doc.createdAt || '') || 0;
  return delTs >= docTs;
}

export interface MergeDocumentsOptions {
  preferredOrderIds?: readonly string[];
  protectedLocalIds?: ReadonlySet<string>;
}

export function mergeDocumentsForAccount(
  localDocs: readonly ScannedDocument[],
  cloudDocs: readonly ScannedDocument[],
  localEditedByUser: boolean,
  tombstones?: readonly DeletedDocTombstone[],
  options?: MergeDocumentsOptions
): ScannedDocument[] {
  const tombstoneMap = new Map<string, number>();
  for (const t of normalizeDeletedTombstones(tombstones)) {
    tombstoneMap.set(t.id, Date.parse(t.deletedAt) || 0);
  }

  const filterAlive = (docs: readonly ScannedDocument[]) =>
    excludeStarterSampleDocs(docs).filter((d) => !isDeletedByTombstone(d, tombstoneMap));

  const nonStarterLocalDocs = filterAlive(localDocs);
  const aliveCloudDocs = filterAlive(cloudDocs);
  const protectedLocalIds = options?.protectedLocalIds;

  const sortMerged = (docsList: ScannedDocument[]): ScannedDocument[] => {
    const orderIds = options?.preferredOrderIds;
    if (orderIds && orderIds.length > 0) {
      const rank = new Map<string, number>();
      orderIds.forEach((id, idx) => {
        if (!rank.has(id)) rank.set(id, idx);
      });
      return docsList.sort((a, b) => {
        const ra = rank.get(a.id);
        const rb = rank.get(b.id);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined && rb === undefined) {
          // Brand-new docs added after the saved order stay visible at the very top
          return 1;
        }
        if (ra === undefined && rb !== undefined) {
          return -1;
        }
        const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
        const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
        return tb - ta;
      });
    }
    return docsList.sort((a, b) => {
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return tb - ta;
    });
  };

  if (aliveCloudDocs.length === 0) {
    return localEditedByUser ? compactDocumentsForSync(sortMerged([...nonStarterLocalDocs])) : [];
  }
  if (nonStarterLocalDocs.length === 0) {
    return compactDocumentsForSync(sortMerged([...aliveCloudDocs]));
  }
  // Fresh device with untouched local docs -> load the signed-in account's real cloud documents cleanly
  if (!localEditedByUser && isStarterSampleOnly(localDocs)) {
    return compactDocumentsForSync(sortMerged([...aliveCloudDocs]));
  }

  const byId = new Map<string, ScannedDocument>();
  for (const doc of aliveCloudDocs) {
    byId.set(doc.id, doc);
  }
  for (const doc of nonStarterLocalDocs) {
    const existing = byId.get(doc.id);
    if (!existing) {
      byId.set(doc.id, doc);
      continue;
    }
    // Always protect docs modified locally and not yet acknowledged by Drive (immune to clock skew)
    if (protectedLocalIds && protectedLocalIds.has(doc.id)) {
      byId.set(doc.id, doc);
      continue;
    }
    const localTime = Date.parse(doc.updatedAt || doc.createdAt || '') || 0;
    const cloudTime = Date.parse(existing.updatedAt || existing.createdAt || '') || 0;
    if (localTime >= cloudTime) {
      byId.set(doc.id, doc);
    }
  }

  return compactDocumentsForSync(sortMerged(Array.from(byId.values())));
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

  const mergedTombstones = normalizeDeletedTombstones(
    valid.flatMap((p) => (Array.isArray(p.deletedDocIds) ? p.deletedDocIds : []))
  );
  const tombstoneMap = new Map<string, number>();
  for (const t of mergedTombstones) {
    tombstoneMap.set(t.id, Date.parse(t.deletedAt) || 0);
  }

  if (valid.length === 1) {
    const single = valid[0];
    return {
      version: 1,
      updatedAt: single.updatedAt || new Date().toISOString(),
      theme: single.theme === 'dark' ? 'dark' : 'light',
      ...(single.themeUpdatedAt ? { themeUpdatedAt: single.themeUpdatedAt } : {}),
      ...(Array.isArray(single.galleryOrder) ? { galleryOrder: single.galleryOrder } : {}),
      ...(single.orderUpdatedAt ? { orderUpdatedAt: single.orderUpdatedAt } : {}),
      documents: compactDocumentsForSync(
        excludeStarterSampleDocs(single.documents).filter(
          (d) => !isDeletedByTombstone(d, tombstoneMap)
        )
      ),
      ...(mergedTombstones.length > 0 ? { deletedDocIds: mergedTombstones } : {}),
      aiConfig: single.aiConfig ?? { modelMode: 'auto', selectedModel: '', updatedAt: '' },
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
      if (isDeletedByTombstone(doc, tombstoneMap)) continue;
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

  // Pick newest explicit galleryOrder if any payload specifies one
  let bestOrder: string[] | undefined;
  let bestOrderTime = -1;
  for (const p of sortedByAge) {
    if (!Array.isArray(p.galleryOrder) || p.galleryOrder.length === 0) continue;
    const ts = Date.parse(p.orderUpdatedAt || p.updatedAt || '') || 0;
    if (ts > bestOrderTime) {
      bestOrderTime = ts;
      bestOrder = p.galleryOrder;
    }
  }

  const mergedDocs = compactDocumentsForSync(
    Array.from(byId.values()).sort((a, b) => {
      if (bestOrder && bestOrder.length > 0) {
        const ra = bestOrder.indexOf(a.id);
        const rb = bestOrder.indexOf(b.id);
        if (ra !== -1 && rb !== -1) return ra - rb;
        if (ra !== -1) return 1;
        if (rb !== -1) return -1;
      }
      const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      return tb - ta;
    })
  );

  // Pick newest theme based on themeUpdatedAt (falling back to updatedAt)
  let bestTheme: 'light' | 'dark' = sortedByAge[0].theme === 'dark' ? 'dark' : 'light';
  let bestThemeUpdatedAt = sortedByAge[0].themeUpdatedAt || sortedByAge[0].updatedAt || '';
  let bestThemeTime = Date.parse(bestThemeUpdatedAt) || -1;
  for (const p of sortedByAge) {
    const candidateIso = p.themeUpdatedAt || '';
    if (!candidateIso) continue;
    const ts = Date.parse(candidateIso) || 0;
    if (ts > bestThemeTime) {
      bestThemeTime = ts;
      bestTheme = p.theme === 'dark' ? 'dark' : 'light';
      bestThemeUpdatedAt = candidateIso;
    }
  }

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
    theme: bestTheme,
    ...(bestThemeUpdatedAt ? { themeUpdatedAt: bestThemeUpdatedAt } : {}),
    ...(bestOrder ? { galleryOrder: bestOrder, orderUpdatedAt: new Date(Math.max(0, bestOrderTime)).toISOString() } : {}),
    documents: mergedDocs,
    ...(mergedTombstones.length > 0 ? { deletedDocIds: mergedTombstones } : {}),
    aiConfig: bestAi,
  };
}

export async function buildCloudSyncPayload(params: {
  uid: string;
  theme: 'light' | 'dark';
  themeUpdatedAt?: string;
  galleryOrder?: string[];
  orderUpdatedAt?: string;
  documents: readonly ScannedDocument[];
  deletedDocIds?: readonly DeletedDocTombstone[];
  aiPrefs: LocalAiPreferences;
}): Promise<CloudSyncPayload> {
  const encryptedApiKey = params.aiPrefs.apiKey
    ? await encryptApiKeyForAccount(params.aiPrefs.apiKey, params.uid)
    : '';
  const tombstones = normalizeDeletedTombstones(params.deletedDocIds);
  const docs = compactDocumentsForSync(excludeStarterSampleDocs(params.documents));
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    theme: params.theme,
    ...(params.themeUpdatedAt ? { themeUpdatedAt: params.themeUpdatedAt } : {}),
    galleryOrder: params.galleryOrder ?? docs.map((d) => d.id),
    ...(params.orderUpdatedAt ? { orderUpdatedAt: params.orderUpdatedAt } : {}),
    documents: docs,
    ...(tombstones.length > 0 ? { deletedDocIds: tombstones } : {}),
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
    cache: 'no-store',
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
    cache: 'no-store',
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
      cache: 'no-store',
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
        cache: 'no-store',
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

async function createFolioScanFolderDirect(accessToken: string): Promise<string> {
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

async function uploadSyncFileMultipartDirect(params: {
  accessToken: string;
  folderId: string;
  existingFileId: string | null;
  jsonStr: string;
}): Promise<Response> {
  const { accessToken, folderId, existingFileId, jsonStr } = params;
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

  return fetch(uploadUrl, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
}

export async function saveDriveSyncState(
  accessToken: string,
  payload: CloudSyncPayload,
  options?: { keepalive?: boolean }
): Promise<void> {
  const safePayload = fitPayloadWithinSyncLimit(payload);
  const jsonStr = JSON.stringify(safePayload);
  const canKeepalive = Boolean(options?.keepalive && jsonStr.length < 60_000);
  try {
    const res = await fetch('/api/workspace/drive/sync', {
      method: 'PUT',
      keepalive: canKeepalive,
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

  const folders = await findFolioScanFoldersDirect(accessToken);
  let folderId = folders[0]?.id ?? (await ensureFolioScanFolderDirect(accessToken));
  const existingFileIds = await findSyncFilesInFolderDirect(accessToken, folderId);
  const existingFileId = existingFileIds[0] ?? null;

  let up = await uploadSyncFileMultipartDirect({
    accessToken,
    folderId,
    existingFileId,
    jsonStr,
  });
  if (up.status === 401) throw new Error('AUTH_EXPIRED');

  // Recover automatically if existing file is read-only / deleted on another origin
  if (!up.ok && existingFileId && (up.status === 403 || up.status === 404)) {
    up = await uploadSyncFileMultipartDirect({
      accessToken,
      folderId,
      existingFileId: null,
      jsonStr,
    });
    if (up.status === 401) throw new Error('AUTH_EXPIRED');
  }

  // Recover if the folder itself isn't writable with drive.file scope
  if (!up.ok && (up.status === 403 || up.status === 404)) {
    folderId = await createFolioScanFolderDirect(accessToken);
    up = await uploadSyncFileMultipartDirect({
      accessToken,
      folderId,
      existingFileId: null,
      jsonStr,
    });
    if (up.status === 401) throw new Error('AUTH_EXPIRED');
  }

  if (!up.ok) throw new Error('Échec de synchronisation vers Google Drive.');

  // Clean up duplicate sync files so split mobile/PC folders never leave stale snapshots
  try {
    const uploadedMeta = (await up.clone().json().catch(() => ({}))) as { id?: string };
    const writtenFileId = uploadedMeta?.id || existingFileId;
    const duplicateFileIds: string[] = existingFileIds.filter((id) => id !== writtenFileId);
    for (const extraFolder of folders) {
      if (extraFolder.id === folderId) continue;
      const extraSyncIds = await findSyncFilesInFolderDirect(accessToken, extraFolder.id);
      duplicateFileIds.push(...extraSyncIds.filter((id) => id !== writtenFileId));
    }
    for (const dupId of duplicateFileIds) {
      await fetch(`https://www.googleapis.com/drive/v3/files/${dupId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      }).catch(() => undefined);
    }
  } catch {
    // Non-critical cleanup; primary write already succeeded
  }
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
