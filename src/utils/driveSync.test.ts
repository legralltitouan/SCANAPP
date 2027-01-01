import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScannedDocument } from '../types';
import {
  decryptApiKeyForAccount,
  encryptApiKeyForAccount,
  filterValidGeminiModels,
  maskApiKey,
  pickBestAvailableModel,
} from './aiSettings';
import {
  buildCloudSyncPayload,
  excludeStarterSampleDocs,
  mergeDocumentsForAccount,
  prepareLocalDocsForAccount,
  resolveSyncedAiPreferences,
} from './driveSync';

function makeDoc(id: string, title: string, updatedAt: string): ScannedDocument {
  return {
    id,
    title,
    category: 'Autre',
    createdAt: updatedAt,
    updatedAt,
    sourceType: 'scan',
    mimeType: 'image/jpeg',
    sizeBytes: 1000,
    pages: [],
    ocrText: title,
    summary: '',
    language: 'Français',
    keyFields: [],
    actionItems: [],
    tags: [],
  };
}

test('filterValidGeminiModels excludes retired and non-text models and ranks newer ones first', () => {
  const models = filterValidGeminiModels([
    { name: 'models/gemini-1.5-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.0-pro', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
    { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-helium', displayName: 'Gemini Helium', supportedGenerationMethods: ['generateContent'] },
  ]);

  assert.equal(models.some((m) => m.id.includes('1.5') || m.id.includes('2.0')), false);
  assert.equal(models.some((m) => m.id.includes('embedding')), false);
  assert.equal(models[0].id, 'gemini-4-hydrogen');
  assert.equal(pickBestAvailableModel(models, '', 'auto'), 'gemini-4-hydrogen');
  assert.equal(pickBestAvailableModel(models, 'gemini-2.5-flash', 'manual'), 'gemini-2.5-flash');
});

test('encryptApiKeyForAccount and decryptApiKeyForAccount isolate keys per Google UID', async () => {
  const secret = 'AIzaSyTestFakeKeyForUnitTestOnly123456';
  const encrypted = await encryptApiKeyForAccount(secret, 'google-uid-alice');
  assert.ok(encrypted.length > 20);
  assert.equal(encrypted.includes(secret), false);

  const decryptedAlice = await decryptApiKeyForAccount(encrypted, 'google-uid-alice');
  assert.equal(decryptedAlice, secret);

  const decryptedBob = await decryptApiKeyForAccount(encrypted, 'google-uid-bob');
  assert.equal(decryptedBob, '');

  assert.equal(maskApiKey(secret), 'AIzaSy••••3456');
});

test('mergeDocumentsForAccount replaces untouched starter docs with cloud library', () => {
  const starter = [makeDoc('doc-invoice-luna', 'Starter', '2026-01-01T00:00:00.000Z')];
  const cloud = [makeDoc('doc-user-99', 'Bail appart', '2026-05-01T10:00:00.000Z')];
  const merged = mergeDocumentsForAccount(starter, cloud, false);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'doc-user-99');
});

test('prepareLocalDocsForAccount and mergeDocumentsForAccount never seed starter demo docs into new or empty accounts', () => {
  const starter = [
    makeDoc('doc-invoice-luna', 'Starter 1', '2026-01-01T00:00:00.000Z'),
    makeDoc('doc-notes-phase2', 'Starter 2', '2026-01-01T00:00:00.000Z'),
  ];
  assert.deepEqual(excludeStarterSampleDocs(starter), []);
  assert.deepEqual(prepareLocalDocsForAccount(starter, false), []);
  assert.deepEqual(prepareLocalDocsForAccount(starter, true), []);
  assert.deepEqual(mergeDocumentsForAccount(starter, [], false), []);
  assert.deepEqual(mergeDocumentsForAccount(starter, [], true), []);

  const userScan = makeDoc('doc-custom-scan-1', 'Mon Passeport', '2026-06-01T12:00:00.000Z');
  const prepared = prepareLocalDocsForAccount([...starter, userScan], true);
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].id, 'doc-custom-scan-1');
});

test('mergeDocumentsForAccount keeps newest updatedAt when merging across two active devices', () => {
  const local = [
    makeDoc('doc-1', 'Version locale plus récente', '2026-05-02T12:00:00.000Z'),
    makeDoc('doc-2', 'Nouveau scan local', '2026-05-02T12:05:00.000Z'),
  ];
  const cloud = [
    makeDoc('doc-1', 'Ancienne version cloud', '2026-05-01T09:00:00.000Z'),
    makeDoc('doc-3', 'Scan depuis téléphone', '2026-05-02T08:00:00.000Z'),
  ];
  const merged = mergeDocumentsForAccount(local, cloud, true);
  assert.equal(merged.length, 3);
  assert.equal(merged.find((d) => d.id === 'doc-1')?.title, 'Version locale plus récente');
  assert.ok(merged.find((d) => d.id === 'doc-3'));
});

test('buildCloudSyncPayload and resolveSyncedAiPreferences round-trip encrypted user API key', async () => {
  const payload = await buildCloudSyncPayload({
    uid: 'uid-sync-1',
    theme: 'dark',
    documents: [],
    aiPrefs: {
      apiKey: 'AIzaSySyncKeyExample999',
      modelMode: 'manual',
      selectedModel: 'gemini-helium',
      updatedAt: '2026-05-02T12:00:00.000Z',
    },
  });
  const resolved = await resolveSyncedAiPreferences(
    payload.aiConfig,
    {
      apiKey: '',
      modelMode: 'auto',
      selectedModel: '',
      updatedAt: '1970-01-01T00:00:00.000Z',
    },
    'uid-sync-1'
  );
  assert.equal(resolved.apiKey, 'AIzaSySyncKeyExample999');
  assert.equal(resolved.modelMode, 'manual');
  assert.equal(resolved.selectedModel, 'gemini-helium');
});

import {
  fitPayloadWithinSyncLimit,
  mergeCloudPayloads,
  type CloudSyncPayload,
} from './driveSync';

test('mergeCloudPayloads unifies split Drive folders without dropping mobile or desktop scans', () => {
  const mobilePayload: CloudSyncPayload = {
    version: 1,
    updatedAt: '2026-06-10T10:00:00.000Z',
    theme: 'dark',
    documents: [makeDoc('doc-mobile-1', 'Scan Mobile 1', '2026-06-10T10:00:00.000Z')],
    aiConfig: { modelMode: 'auto', selectedModel: '', updatedAt: '2026-06-09T09:00:00.000Z' },
  };
  const pcPayload: CloudSyncPayload = {
    version: 1,
    updatedAt: '2026-06-10T12:00:00.000Z',
    theme: 'light',
    documents: [
      makeDoc('doc-pc-1', 'Scan PC 1', '2026-06-10T12:00:00.000Z'),
      makeDoc('doc-invoice-luna', 'Starter Demo Should Be Stripped', '2026-01-01T00:00:00.000Z'),
    ],
    aiConfig: {
      modelMode: 'manual',
      selectedModel: 'gemini-4-hydrogen',
      encryptedApiKey: 'enc-key-blob',
      updatedAt: '2026-06-10T12:00:00.000Z',
    },
  };

  const merged = mergeCloudPayloads([mobilePayload, pcPayload]);
  assert.ok(merged !== null);
  assert.equal(merged.documents.length, 2);
  assert.ok(merged.documents.some((d) => d.id === 'doc-mobile-1'));
  assert.ok(merged.documents.some((d) => d.id === 'doc-pc-1'));
  assert.equal(merged.documents.some((d) => d.id === 'doc-invoice-luna'), false);
  assert.equal(merged.aiConfig.encryptedApiKey, 'enc-key-blob');
  assert.equal(merged.theme, 'light');
});

test('fitPayloadWithinSyncLimit strips redundant rawDataUrl only when JSON exceeds limit', () => {
  const payload: CloudSyncPayload = {
    version: 1,
    updatedAt: '2026-06-10T12:00:00.000Z',
    theme: 'light',
    aiConfig: { modelMode: 'auto', selectedModel: '', updatedAt: '2026-06-10T12:00:00.000Z' },
    documents: [
      {
        ...makeDoc('doc-big', 'Gros scan', '2026-06-10T12:00:00.000Z'),
        pages: [
          {
            id: 'p1',
            rawDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(2000),
            processedDataUrl: 'data:image/jpeg;base64,PROCESSED',
            quad: [
              { x: 0, y: 0 },
              { x: 1, y: 0 },
              { x: 1, y: 1 },
              { x: 0, y: 1 },
            ],
            ocrBlocks: [],
            look: 'auto',
            rotation: 0,
            width: 800,
            height: 1100,
          },
        ],
      },
    ],
  };

  const kept = fitPayloadWithinSyncLimit(payload, 100_000);
  assert.ok(kept.documents[0].pages[0].rawDataUrl.includes('AAAA'));

  const compacted = fitPayloadWithinSyncLimit(payload, 500);
  assert.equal(compacted.documents[0].pages[0].rawDataUrl, 'data:image/jpeg;base64,PROCESSED');
  assert.equal(compacted.documents[0].pages[0].processedDataUrl, 'data:image/jpeg;base64,PROCESSED');
});

import {
  computeDocsSyncSignature,
  normalizeDeletedTombstones,
  recordLocalDeletedTombstone,
  removeLocalDeletedTombstone,
  loadLocalDeletedTombstones,
} from './driveSync';

test('mergeDocumentsForAccount and mergeCloudPayloads honor deletedDocIds tombstones while preserving newer mobile scans', () => {
  const now = Date.now();
  const isoAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();

  const pcLocal = [
    makeDoc('doc-pc-1', 'Scan PC', isoAgo(3)),
  ];
  const remoteFromMobile = [
    makeDoc('doc-pc-1', 'Scan PC', isoAgo(3)),
    makeDoc('doc-mobile-new', 'Scan Mobile Récent', isoAgo(0.5)),
    makeDoc('doc-deleted-on-pc', 'Ancien doc supprimé', isoAgo(4)),
  ];
  const merged = mergeDocumentsForAccount(pcLocal, remoteFromMobile, true, [
    { id: 'doc-deleted-on-pc', deletedAt: isoAgo(2) },
  ]);
  assert.equal(merged.length, 2);
  assert.ok(merged.some((d) => d.id === 'doc-mobile-new'));
  assert.ok(merged.some((d) => d.id === 'doc-pc-1'));
  assert.equal(merged.some((d) => d.id === 'doc-deleted-on-pc'), false);

  // Restoring a deleted doc bumps updatedAt newer than deletedAt so merge keeps the restored doc
  const restoredVersion = makeDoc('doc-deleted-on-pc', 'Doc restauré', isoAgo(0.1));
  const mergedAfterRestore = mergeDocumentsForAccount([restoredVersion], pcLocal, true, [
    { id: 'doc-deleted-on-pc', deletedAt: isoAgo(2) },
  ]);
  assert.ok(mergedAfterRestore.some((d) => d.id === 'doc-deleted-on-pc'));

  const cloudMerged = mergeCloudPayloads([
    {
      version: 1,
      updatedAt: isoAgo(1),
      theme: 'light',
      documents: remoteFromMobile,
      deletedDocIds: [],
      aiConfig: { modelMode: 'auto', selectedModel: '', updatedAt: isoAgo(2) },
    },
    {
      version: 1,
      updatedAt: isoAgo(0.5),
      theme: 'light',
      documents: pcLocal,
      deletedDocIds: [{ id: 'doc-deleted-on-pc', deletedAt: isoAgo(2) }],
      aiConfig: { modelMode: 'auto', selectedModel: '', updatedAt: isoAgo(2) },
    },
  ]);
  assert.ok(cloudMerged !== null);
  assert.equal(cloudMerged.documents.length, 2);
  assert.ok(cloudMerged.documents.some((d) => d.id === 'doc-mobile-new'));
  assert.equal(cloudMerged.documents.some((d) => d.id === 'doc-deleted-on-pc'), false);

  const pruned = normalizeDeletedTombstones(
    [
      { id: 'old-expired', deletedAt: new Date(now - 35 * 86_400_000).toISOString() },
      { id: 'fresh-tombstone', deletedAt: isoAgo(1) },
    ],
    now
  );
  assert.deepEqual(pruned.map((t) => t.id), ['fresh-tombstone']);
});

test('computeDocsSyncSignature reflects starred, title, and category changes cleanly', () => {
  const docA = makeDoc('doc-1', 'Facture Eau', '2026-07-01T10:00:00.000Z');
  const sigInitial = computeDocsSyncSignature([docA]);

  const docStarred = { ...docA, starred: true };
  assert.notEqual(computeDocsSyncSignature([docStarred]), sigInitial);

  const docRecategorized = { ...docA, category: 'Logement' };
  assert.notEqual(computeDocsSyncSignature([docRecategorized]), sigInitial);
});

test('removeLocalDeletedTombstone clears tombstones cleanly upon restore', () => {
  const backing = new Map<string, string>();
  const originalLocalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => backing.set(k, String(v)),
      removeItem: (k: string) => backing.delete(k),
    },
  });

  try {
    recordLocalDeletedTombstone('doc-temp-1');
    recordLocalDeletedTombstone('doc-temp-2');
    assert.equal(loadLocalDeletedTombstones().length, 2);
    removeLocalDeletedTombstone('doc-temp-1');
    assert.deepEqual(
      loadLocalDeletedTombstones().map((t) => t.id),
      ['doc-temp-2']
    );
  } finally {
    if (originalLocalStorage !== undefined) {
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: originalLocalStorage,
      });
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }
});

test('mergeDocumentsForAccount honors protectedLocalIds against clock-skewed cloud docs and preserves preferredOrderIds', () => {
  const localDocA = {
    ...makeDoc('doc-a', 'Titre local renommé', '2026-12-01T10:00:00.000Z'),
    starred: true,
    hasCustomTitle: true,
  };
  const localDocB = makeDoc('doc-b', 'Doc B', '2026-12-01T10:05:00.000Z');
  // Simulate cloud clock skewed ahead by +10 minutes
  const cloudDocA = {
    ...makeDoc('doc-a', 'Ancien titre cloud', '2026-12-01T10:10:00.000Z'),
    starred: false,
  };
  const cloudDocB = makeDoc('doc-b', 'Doc B', '2026-12-01T10:05:00.000Z');
  const cloudDocC = makeDoc('doc-c', 'Nouveau scan mobile', '2026-12-01T10:06:00.000Z');

  const merged = mergeDocumentsForAccount(
    [localDocB, localDocA],
    [cloudDocA, cloudDocB, cloudDocC],
    true,
    [],
    {
      protectedLocalIds: new Set(['doc-a']),
      preferredOrderIds: ['doc-b', 'doc-a'],
    }
  );
  assert.equal(merged.find((d) => d.id === 'doc-a')?.title, 'Titre local renommé');
  assert.equal(merged.find((d) => d.id === 'doc-a')?.starred, true);
  // Brand-new cloud doc (not yet in preferredOrderIds) stays at top; existing docs keep custom order
  assert.deepEqual(merged.map((d) => d.id), ['doc-c', 'doc-b', 'doc-a']);
});

test('computeDocsSyncSignature is order-sensitive and detects gallery reordering', () => {
  const docA = makeDoc('doc-a', 'A', '2026-12-01T10:00:00.000Z');
  const docB = makeDoc('doc-b', 'B', '2026-12-01T10:00:00.000Z');
  assert.notEqual(
    computeDocsSyncSignature([docA, docB]),
    computeDocsSyncSignature([docB, docA])
  );
});

test('mergeCloudPayloads picks theme by themeUpdatedAt and preserves newest galleryOrder', () => {
  const olderPayload: CloudSyncPayload = {
    version: 1,
    updatedAt: '2026-12-01T12:00:00.000Z',
    theme: 'light',
    themeUpdatedAt: '2026-12-01T09:00:00.000Z',
    galleryOrder: ['doc-1', 'doc-2'],
    orderUpdatedAt: '2026-12-01T12:00:00.000Z',
    documents: [
      makeDoc('doc-1', 'Doc 1', '2026-12-01T10:00:00.000Z'),
      makeDoc('doc-2', 'Doc 2', '2026-12-01T10:00:00.000Z'),
    ],
    aiConfig: { modelMode: 'auto', selectedModel: '', updatedAt: '2026-12-01T09:00:00.000Z' },
  };
  const newerThemePayload: CloudSyncPayload = {
    version: 1,
    updatedAt: '2026-12-01T11:00:00.000Z',
    theme: 'dark',
    themeUpdatedAt: '2026-12-01T11:00:00.000Z',
    galleryOrder: ['doc-2', 'doc-1'],
    orderUpdatedAt: '2026-12-01T10:30:00.000Z',
    documents: [
      makeDoc('doc-1', 'Doc 1', '2026-12-01T10:00:00.000Z'),
      makeDoc('doc-2', 'Doc 2', '2026-12-01T10:00:00.000Z'),
    ],
    aiConfig: { modelMode: 'auto', selectedModel: '', updatedAt: '2026-12-01T09:00:00.000Z' },
  };

  const merged = mergeCloudPayloads([olderPayload, newerThemePayload]);
  assert.ok(merged !== null);
  assert.equal(merged.theme, 'dark');
  assert.equal(merged.themeUpdatedAt, '2026-12-01T11:00:00.000Z');
  assert.deepEqual(merged.galleryOrder, ['doc-1', 'doc-2']);
  assert.equal(merged.orderUpdatedAt, '2026-12-01T12:00:00.000Z');
});


