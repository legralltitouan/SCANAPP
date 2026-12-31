import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildModelCascadeCandidates,
  classifyGeminiError,
  extractJsonObject,
  extractJsonObjectOrRecoverBlocks,
  formatCascadeExhaustedMessage,
  getSafeThinkingLevel,
  isDeprecatedModel,
  ModelCooldownTracker,
} from './aiCascade';

test('isDeprecatedModel rejects legacy Gemini 1.x / 2.0 / gemini-pro models', () => {
  assert.equal(isDeprecatedModel('gemini-1.5-flash'), true);
  assert.equal(isDeprecatedModel('models/gemini-2.0-flash'), true);
  assert.equal(isDeprecatedModel('gemini-pro'), true);
  assert.equal(isDeprecatedModel('gemini-3.5-flash-lite'), false);
  assert.equal(isDeprecatedModel('gemini-helium'), false);
  assert.equal(isDeprecatedModel('gemini-4-hydrogen'), false);
});

test('getSafeThinkingLevel avoids minimal on Gemini 4 models', () => {
  assert.equal(getSafeThinkingLevel('gemini-3.5-flash-lite', 'minimal'), 'minimal');
  assert.equal(getSafeThinkingLevel('gemini-helium', 'minimal'), 'minimal');
  assert.equal(getSafeThinkingLevel('gemini-4-hydrogen', 'minimal'), 'low');
  assert.equal(getSafeThinkingLevel('gemini-4-helium', 'minimal'), 'low');
  assert.equal(getSafeThinkingLevel('gemini-4-carbon', 'minimal'), 'low');
  assert.equal(getSafeThinkingLevel('gemini-2.5-flash', 'minimal'), undefined);
  assert.equal(getSafeThinkingLevel('gemini-helium', undefined), undefined);
});

test('classifyGeminiError classifies quota, overload, timeout, not_found, invalid_json, and auth properly', () => {
  const quota = classifyGeminiError('429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric', 429);
  assert.equal(quota.kind, 'quota');
  assert.equal(quota.retryable, true);
  assert.ok(quota.cooldownMs >= 30_000);

  const overload = classifyGeminiError('503 Service Unavailable - model overloaded', 503);
  assert.equal(overload.kind, 'overload');
  assert.equal(overload.retryable, true);

  const timeout = classifyGeminiError(new Error('Délai dépassé (45 s).'));
  assert.equal(timeout.kind, 'timeout');
  assert.equal(timeout.retryable, true);

  const notFound = classifyGeminiError('Model not found', 404);
  assert.equal(notFound.kind, 'not_found');
  assert.equal(notFound.retryable, true);
  assert.ok(notFound.cooldownMs >= 300_000);

  const badJson = classifyGeminiError(new Error('Invalid JSON output: unterminated JSON object'));
  assert.equal(badJson.kind, 'invalid_json');
  assert.equal(badJson.retryable, true);

  const auth = classifyGeminiError('API_KEY_INVALID: API key not valid', 401);
  assert.equal(auth.kind, 'auth');
  assert.equal(auth.retryable, false);
});

test('ModelCooldownTracker isolates scopes and expires entries cleanly', () => {
  const tracker = new ModelCooldownTracker();
  tracker.markCooldown('server', 'gemini-3.5-flash-lite', 60_000, 1000);
  assert.equal(tracker.isCoolingDown('server', 'gemini-3.5-flash-lite', 30_000), true);
  assert.equal(tracker.isCoolingDown('user:abcd', 'gemini-3.5-flash-lite', 30_000), false);
  assert.equal(tracker.isCoolingDown('server', 'gemini-3.5-flash-lite', 62_000), false);

  tracker.markCooldown('server', 'gemini-helium', 30_000, 1000);
  tracker.clear('server', 'gemini-helium');
  assert.equal(tracker.isCoolingDown('server', 'gemini-helium', 5_000), false);
});

test('buildModelCascadeCandidates ranks task models, skips paid-only in auto mode, and pushes cooled models to end', () => {
  const cooldowns = new Map<string, number>([['gemini-3.5-flash-lite', 90_000]]);
  const ocrCandidates = buildModelCascadeCandidates({
    task: 'ocr',
    mode: 'auto',
    preferredModel: 'gemini-4-carbon', // paid-only excluded in auto
    liveModels: ['gemini-1.5-flash', 'gemini-helium', 'gemini-4-argon', 'gemini-4-hydrogen'],
    cooldownMap: cooldowns,
    now: 10_000,
    maxCandidates: 5,
  });

  assert.equal(ocrCandidates.includes('gemini-1.5-flash'), false);
  assert.equal(ocrCandidates.includes('gemini-4-carbon'), false);
  assert.equal(ocrCandidates.includes('gemini-4-argon'), false);
  assert.equal(ocrCandidates[0], 'gemini-helium');
  // Cooled model pushed after healthy alternatives
  assert.ok(ocrCandidates.indexOf('gemini-3.5-flash-lite') > ocrCandidates.indexOf('gemini-4-hydrogen'));

  const analysisCandidates = buildModelCascadeCandidates({
    task: 'analysis',
    mode: 'auto',
    now: 10_000,
  });
  assert.equal(analysisCandidates[0], 'gemini-helium');

  const manualCandidates = buildModelCascadeCandidates({
    task: 'chat',
    mode: 'manual',
    preferredModel: 'gemini-4-carbon',
    now: 10_000,
  });
  assert.equal(manualCandidates[0], 'gemini-4-carbon');
});

test('extractJsonObject strips markdown code fences and extracts balanced object', () => {
  const fenced = 'Voici le résultat:\n```json\n{"title":"Facture","nested":{"a":"{}"}}\n```\nMerci.';
  assert.deepEqual(JSON.parse(extractJsonObject(fenced)), {
    title: 'Facture',
    nested: { a: '{}' },
  });

  assert.throws(() => extractJsonObject('   '));
  assert.throws(() => extractJsonObject('No JSON here'));
  assert.throws(() => extractJsonObject('{"unterminated": true'));
});

test('formatCascadeExhaustedMessage returns helpful French guidance', () => {
  assert.match(formatCascadeExhaustedMessage('quota', '429', false), /Quota temporairement atteint/);
  assert.match(formatCascadeExhaustedMessage('auth', '401', true), /clé API Gemini semble invalide/);
  assert.match(formatCascadeExhaustedMessage('overload', '503', false), /surchargés/);
});

test('extractJsonObjectOrRecoverBlocks salvages completed OCR blocks when dense CJK JSON truncates mid-stream', () => {
  const truncated = `\`\`\`json
{"title":"Demande dossier médical","category":"Santé","language":"Chinois","summary":"Formulaire hospitalier.","blocks":[
  {"text":"臺大醫院病歷摘要及複製本申請書","box":[40,180,82,820],"bold":true},
  {"text":"一、領件時請備妥相關證件：","box":[110,90,132,390]},
  {"text":"二、作業程序及領件時間：","box":[360,90,382,380]`;
  const recovered = extractJsonObjectOrRecoverBlocks(truncated);
  assert.equal(recovered.title, 'Demande dossier médical');
  assert.equal(recovered.category, 'Santé');
  assert.equal(Array.isArray(recovered.blocks), true);
  assert.equal(recovered.blocks.length, 2);
  assert.equal(recovered.blocks[0].text, '臺大醫院病歷摘要及複製本申請書');
  assert.ok(recovered.ocrText.includes('一、領件時請備妥相關證件：'));
});
