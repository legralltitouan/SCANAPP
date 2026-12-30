export type AiModelMode = 'auto' | 'manual';

export interface GeminiModelInfo {
  id: string;
  displayName: string;
  description?: string;
  tierScore: number;
}

export interface LocalAiPreferences {
  apiKey: string;
  modelMode: AiModelMode;
  selectedModel: string;
  updatedAt: string;
}

export interface SyncedAiPreferences {
  modelMode: AiModelMode;
  selectedModel: string;
  encryptedApiKey?: string;
  updatedAt: string;
}

const LOCAL_AI_PREFS_KEY = 'folioscan_ai_prefs_v1';
const CRYPTO_APP_SALT = 'folioscan-sync-v1-aistudio-key-wrap';

const RETIRED_MODEL_PATTERNS = [
  /gemini-1\.0/i,
  /gemini-1\.5/i,
  /gemini-pro(?:-vision)?$/i,
  /gemini-2\.0/i,
  /embedding/i,
  /aqa/i,
  /imagen/i,
  /veo/i,
  /lyria/i,
  /tts/i,
  /transcribe/i,
  /live/i,
];

export const DEFAULT_AUTO_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_ANALYSIS_MODEL = 'gemini-helium';

export function getDefaultAiPreferences(): LocalAiPreferences {
  return {
    apiKey: '',
    modelMode: 'auto',
    selectedModel: '',
    updatedAt: new Date(0).toISOString(),
  };
}

export function loadLocalAiPreferences(): LocalAiPreferences {
  try {
    const raw = localStorage.getItem(LOCAL_AI_PREFS_KEY);
    if (!raw) return getDefaultAiPreferences();
    const parsed = JSON.parse(raw) as Partial<LocalAiPreferences>;
    return {
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
      modelMode: parsed.modelMode === 'manual' ? 'manual' : 'auto',
      selectedModel: typeof parsed.selectedModel === 'string' ? parsed.selectedModel.trim() : '',
      updatedAt:
        typeof parsed.updatedAt === 'string' && !Number.isNaN(Date.parse(parsed.updatedAt))
          ? parsed.updatedAt
          : new Date(0).toISOString(),
    };
  } catch {
    return getDefaultAiPreferences();
  }
}

export function saveLocalAiPreferences(prefs: LocalAiPreferences): void {
  try {
    localStorage.setItem(LOCAL_AI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearLocalAiPreferences(): void {
  try {
    localStorage.removeItem(LOCAL_AI_PREFS_KEY);
  } catch {
    // Ignore
  }
}

export function maskApiKey(key: string): string {
  const clean = key.trim();
  if (!clean) return '';
  if (clean.length <= 10) return '••••••••';
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

export function normalizeModelId(rawName: string): string {
  return rawName.trim().replace(/^models\//i, '');
}

export function scoreGeminiModel(modelId: string): number {
  const id = normalizeModelId(modelId).toLowerCase();
  if (!id || !id.includes('gemini')) return -1;
  if (RETIRED_MODEL_PATTERNS.some((rx) => rx.test(id))) return -1;

  let score = 100;
  // Prefer newer generations first
  if (id.includes('gemini-4')) score += 45;
  else if (id.includes('helium')) score += 42;
  else if (id.includes('3.5')) score += 38;
  else if (id.includes('3.1') || id.includes('3.0') || id.includes('gemini-3')) score += 34;
  else if (id.includes('2.5')) score += 26;

  // Favor fast flash / balanced variants for scanning, OCR & real-time chat
  if (id.includes('flash-lite')) score += 16;
  else if (id.includes('flash') || id.includes('helium') || id.includes('hydrogen')) score += 20;
  else if (id.includes('neon') || id.includes('pro')) score += 12;
  else if (id.includes('carbon') || id.includes('argon')) score += 8;

  if (id.includes('preview') || id.includes('exp')) score -= 2;
  return score;
}

export function filterValidGeminiModels(
  rawModels: Array<{
    name?: string;
    id?: string;
    displayName?: string;
    description?: string;
    supportedGenerationMethods?: string[];
  }>
): GeminiModelInfo[] {
  const seen = new Set<string>();
  const valid: GeminiModelInfo[] = [];

  for (const item of rawModels) {
    const rawId = item.id || item.name || '';
    const id = normalizeModelId(rawId);
    if (!id || seen.has(id)) continue;

    if (
      Array.isArray(item.supportedGenerationMethods) &&
      item.supportedGenerationMethods.length > 0 &&
      !item.supportedGenerationMethods.includes('generateContent')
    ) {
      continue;
    }

    const tierScore = scoreGeminiModel(id);
    if (tierScore < 0) continue;

    seen.add(id);
    valid.push({
      id,
      displayName: (item.displayName || id).trim(),
      description: item.description?.trim(),
      tierScore,
    });
  }

  return valid.sort((a, b) => b.tierScore - a.tierScore || a.id.localeCompare(b.id));
}

export function pickBestAvailableModel(
  models: readonly GeminiModelInfo[],
  preferredModel?: string,
  mode: AiModelMode = 'auto'
): string {
  if (mode === 'manual' && preferredModel) {
    const normalized = normalizeModelId(preferredModel);
    const exact = models.find((m) => m.id === normalized);
    if (exact) return exact.id;
    if (scoreGeminiModel(normalized) >= 0) return normalized;
  }

  if (models.length > 0) {
    return models[0].id;
  }
  return DEFAULT_AUTO_MODEL;
}

async function deriveAccountKey(uid: string): Promise<CryptoKey> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto indisponible dans cet environnement.');
  }
  const enc = new TextEncoder();
  const baseKey = await subtle.importKey(
    'raw',
    enc.encode(`fs-uid:${uid}`),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: enc.encode(CRYPTO_APP_SALT),
      iterations: 60_000,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export async function encryptApiKeyForAccount(apiKey: string, uid: string): Promise<string> {
  const clean = apiKey.trim();
  if (!clean || !uid.trim()) return '';
  const key = await deriveAccountKey(uid.trim());
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(clean)
  );
  const payload = {
    v: 1,
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
  };
  return JSON.stringify(payload);
}

export async function decryptApiKeyForAccount(envelope: string, uid: string): Promise<string> {
  const raw = envelope.trim();
  if (!raw || !uid.trim()) return '';
  try {
    const parsed = JSON.parse(raw) as { v?: number; iv?: string; ct?: string };
    if (parsed.v !== 1 || !parsed.iv || !parsed.ct) return '';
    const key = await deriveAccountKey(uid.trim());
    const iv = base64ToBytes(parsed.iv);
    const ct = base64ToBytes(parsed.ct);
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      ct as unknown as BufferSource
    );
    return new TextDecoder().decode(plainBuf).trim();
  } catch {
    return '';
  }
}
