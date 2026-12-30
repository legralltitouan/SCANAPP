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
