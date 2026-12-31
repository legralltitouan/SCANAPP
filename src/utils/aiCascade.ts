export type AiTaskKind = 'ocr' | 'translate' | 'analysis' | 'recluster' | 'chat';

export type GeminiErrorKind =
  | 'quota'
  | 'overload'
  | 'timeout'
  | 'not_found'
  | 'bad_request'
  | 'auth'
  | 'invalid_json'
  | 'other';

export interface ClassifiedGeminiError {
  retryable: boolean;
  kind: GeminiErrorKind;
  cooldownMs: number;
  message: string;
}

export type SafeThinkingLevel = 'minimal' | 'low';

/**
 * Free-tier friendly default model ranking per task.
 * Paid-only models (gemini-4-carbon, gemini-4-neon, gemini-4-argon) are
 * intentionally excluded from the default auto cascade so free keys and
 * shared quotas stay fast and reliable.
 */
export const DEFAULT_CASCADE_ORDER: Record<AiTaskKind, readonly string[]> = {
  ocr: [
    'gemini-3.5-flash-lite',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-2.5-flash',
    'gemini-flash-latest',
  ],
  translate: [
    'gemini-3.5-flash-lite',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-2.5-flash',
    'gemini-flash-latest',
  ],
  chat: [
    'gemini-3.5-flash-lite',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-2.5-flash',
    'gemini-flash-latest',
  ],
  recluster: [
    'gemini-3.5-flash-lite',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-2.5-flash',
    'gemini-flash-latest',
  ],
  analysis: [
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-flash-latest',
  ],
};

const DEPRECATED_MODEL_PATTERN =
  /(^|\/)(gemini-(1\.0|1\.5|2\.0)\b|gemini-pro\b|text-bison|chat-bison|gemini-vision)/i;

const PAID_ONLY_AUTO_EXCLUDED = new Set([
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-argon',
]);

const MINIMAL_THINKING_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-helium',
]);

const LOW_THINKING_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-4-helium',
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-4-carbon',
]);

export function normalizeModelId(model: string | null | undefined): string {
  if (!model) return '';
  return model.trim().replace(/^models\//i, '').toLowerCase();
}

export function isDeprecatedModel(model: string | null | undefined): boolean {
  const clean = normalizeModelId(model);
  if (!clean) return true;
  return DEPRECATED_MODEL_PATTERN.test(clean);
}

export function isPaidOnlyAutoExcluded(model: string | null | undefined): boolean {
  const clean = normalizeModelId(model);
  return PAID_ONLY_AUTO_EXCLUDED.has(clean);
}

/**
 * Returns a model-safe thinking_level value for the Gemini Interactions API.
 * `'minimal'` is only supported on gemini-3.5-flash-lite and gemini-helium;
 * sending it to Gemini 4 models triggers HTTP 400.
 */
export function getSafeThinkingLevel(
  modelId: string,
  desired?: 'minimal' | 'low' | 'medium' | 'high'
): SafeThinkingLevel | undefined {
  const clean = normalizeModelId(modelId);
  if (!desired) return undefined;
  if (MINIMAL_THINKING_MODELS.has(clean)) {
    return desired === 'low' || desired === 'medium' || desired === 'high' ? 'low' : 'minimal';
  }
  if (LOW_THINKING_MODELS.has(clean) || clean.startsWith('gemini-4-')) {
    return 'low';
  }
  // Unknown or 2.5/alias models: omit thinking_level to avoid HTTP 400 mismatches
  return undefined;
}

export function classifyGeminiError(
  err: unknown,
  explicitStatus?: number
): ClassifiedGeminiError {
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : String(err ?? '');
  const lower = rawMessage.toLowerCase();

  let status = explicitStatus;
  if (status === undefined && err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.status === 'number') status = rec.status;
    else if (typeof rec.statusCode === 'number') status = rec.statusCode;
    else if (rec.response && typeof rec.response === 'object') {
      const resp = rec.response as Record<string, unknown>;
      if (typeof resp.status === 'number') status = resp.status;
    }
  }

  // Auth / invalid API key errors are NOT solved by switching models
  const isInvalidApiKey =
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('clé api invalide') ||
    lower.includes('unauthorized') ||
    lower.includes('permission_denied') ||
    status === 401 ||
    (status === 403 && !lower.includes('quota'));

  if (isInvalidApiKey) {
    return {
      retryable: false,
      kind: 'auth',
      cooldownMs: 0,
      message: rawMessage,
    };
  }

  // Quota / rate limit (429 / RESOURCE_EXHAUSTED)
  if (
    status === 429 ||
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('too many requests') ||
    lower.includes('exceeded')
  ) {
    return {
      retryable: true,
      kind: 'quota',
      cooldownMs: 60_000,
      message: rawMessage,
    };
  }

  // Model missing or unsupported (404 / not found / not supported)
  if (
    status === 404 ||
    lower.includes('not found') ||
    lower.includes('not_found') ||
    lower.includes('not supported') ||
    lower.includes('unsupported model') ||
    lower.includes('does not exist') ||
    lower.includes('is no longer available') ||
    lower.includes('model_not_found') ||
    lower.includes('invalid_model')
  ) {
    return {
      retryable: true,
      kind: 'not_found',
      cooldownMs: 600_000,
      message: rawMessage,
    };
  }

  // Overload / transient server failures (500/502/503/504)
  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    lower.includes('overloaded') ||
    lower.includes('unavailable') ||
    lower.includes('internal error') ||
    lower.includes('service unavailable') ||
    lower.includes('high demand') ||
    lower.includes('try again later') ||
    lower.includes('bad gateway') ||
    lower.includes('gateway timeout')
  ) {
    return {
      retryable: true,
      kind: 'overload',
      cooldownMs: 30_000,
      message: rawMessage,
    };
  }

  // Request timeout / abort from internal deadline
  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('délai dépassé') ||
    lower.includes('deadline exceeded') ||
    lower.includes('aborted')
  ) {
    return {
      retryable: true,
      kind: 'timeout',
      cooldownMs: 30_000,
      message: rawMessage,
    };
  }

  // Invalid/empty JSON output from a specific model
  if (
    lower.includes('json') &&
    (lower.includes('parse') ||
      lower.includes('syntax') ||
      lower.includes('unexpected') ||
      lower.includes('invalid') ||
      lower.includes('empty'))
  ) {
    return {
      retryable: true,
      kind: 'invalid_json',
      cooldownMs: 10_000,
      message: rawMessage,
    };
  }

  // Bad request due to thinking_level or parameter mismatch on a model
  if (
    status === 400 &&
    (lower.includes('thinking') ||
      lower.includes('unsupported') ||
      lower.includes('invalid argument') ||
      lower.includes('not supported') ||
      lower.includes('temperature') ||
      lower.includes('schema'))
  ) {
    return {
      retryable: true,
      kind: 'bad_request',
      cooldownMs: 30_000,
      message: rawMessage,
    };
  }

  if (status === 400) {
    return {
      retryable: false,
      kind: 'bad_request',
      cooldownMs: 0,
      message: rawMessage,
    };
  }

  return {
    retryable: false,
    kind: 'other',
    cooldownMs: 0,
    message: rawMessage,
  };
}

/**
 * In-memory circuit-breaker tracking temporary cooldowns per (scope, model).
 * `scope` separates shared server keys from individual personal API keys.
 */
export class ModelCooldownTracker {
  private readonly cooldowns = new Map<string, number>();

  private key(scope: string, model: string): string {
    return `${scope}::${normalizeModelId(model)}`;
  }

  markCooldown(scope: string, model: string, durationMs: number, now = Date.now()): void {
    if (durationMs <= 0) return;
    const clean = normalizeModelId(model);
    if (!clean) return;
    this.cooldowns.set(this.key(scope, clean), now + durationMs);
  }

  clear(scope: string, model?: string): void {
    if (model) {
      this.cooldowns.delete(this.key(scope, model));
      return;
    }
    const prefix = `${scope}::`;
    for (const k of this.cooldowns.keys()) {
      if (k.startsWith(prefix)) this.cooldowns.delete(k);
    }
  }

  isCoolingDown(scope: string, model: string, now = Date.now()): boolean {
    const k = this.key(scope, model);
    const until = this.cooldowns.get(k);
    if (until === undefined) return false;
    if (until <= now) {
      this.cooldowns.delete(k);
      return false;
    }
    return true;
  }

  getActiveCooldowns(scope: string, now = Date.now()): Map<string, number> {
    const result = new Map<string, number>();
    const prefix = `${scope}::`;
    for (const [k, until] of this.cooldowns.entries()) {
      if (!k.startsWith(prefix)) continue;
      if (until <= now) {
        this.cooldowns.delete(k);
        continue;
      }
      result.set(k.slice(prefix.length), until);
    }
    return result;
  }
}

export interface BuildCascadeOptions {
  task: AiTaskKind;
  preferredModel?: string | null;
  mode?: 'auto' | 'manual';
  liveModels?: readonly string[];
  cooldownMap?: ReadonlyMap<string, number>;
  now?: number;
  maxCandidates?: number;
}

/**
 * Produces an ordered, de-duplicated list of candidate Gemini models:
 * 1. Explicit manual choice first (if not deprecated).
 * 2. Task-ranked default free-tier models.
 * 3. Any additional live non-deprecated non-paid-only flash/helium/hydrogen models.
 * Models currently in cooldown are pushed to the end (not dropped completely,
 * so a single surviving model can still be retried if every alternative failed).
 */
export function buildModelCascadeCandidates(options: BuildCascadeOptions): string[] {
  const {
    task,
    preferredModel,
    mode = 'auto',
    liveModels = [],
    cooldownMap,
    now = Date.now(),
    maxCandidates = 5,
  } = options;

  const seen = new Set<string>();
  const ordered: string[] = [];

  const pushUnique = (raw: string | null | undefined, allowPaidOnly: boolean) => {
    const clean = normalizeModelId(raw);
    if (!clean || seen.has(clean)) return;
    if (isDeprecatedModel(clean)) return;
    if (!allowPaidOnly && isPaidOnlyAutoExcluded(clean)) return;
    seen.add(clean);
    ordered.push(clean);
  };

  if (preferredModel) {
    // Allow paid-only model if the user explicitly picked it in manual mode
    pushUnique(preferredModel, mode === 'manual');
  }

  for (const model of DEFAULT_CASCADE_ORDER[task]) {
    pushUnique(model, false);
  }

  // Append any extra non-deprecated flash/lite/helium/hydrogen models discovered live
  for (const raw of liveModels) {
    const clean = normalizeModelId(raw);
    if (!clean || !clean.startsWith('gemini-')) continue;
    if (
      clean.includes('image') ||
      clean.includes('tts') ||
      clean.includes('audio') ||
      clean.includes('embed') ||
      clean.includes('live') ||
      clean.includes('robotics') ||
      clean.includes('computer-use') ||
      clean.includes('veo') ||
      clean.includes('imagen') ||
      clean.includes('lyria') ||
      clean.includes('deep-research')
    ) {
      continue;
    }
    if (
      clean.includes('flash') ||
      clean.includes('helium') ||
      clean.includes('hydrogen')
    ) {
      pushUnique(clean, false);
    }
  }

  // Partition into healthy vs cooling-down (soonest expiry first)
  const healthy: string[] = [];
  const cooling: Array<{ model: string; until: number }> = [];

  for (const model of ordered) {
    const until = cooldownMap?.get(model) ?? 0;
    if (until > now) {
      cooling.push({ model, until });
    } else {
      healthy.push(model);
    }
  }

  cooling.sort((a, b) => a.until - b.until);
  const combined = [...healthy, ...cooling.map((c) => c.model)];

  return combined.slice(0, Math.max(1, maxCandidates));
}

/**
 * Strips markdown code fences and extracts the outermost balanced JSON object
 * from model text output so minor wrapper prose never crashes JSON.parse.
 */
export function extractJsonObject(rawText: string): string {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty JSON output from model');
  }

  // Remove ```json ... ``` or ``` ... ``` fences when present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    return candidate;
  }

  // Walk braces respecting JSON strings and escapes to isolate the first full object
  const start = candidate.indexOf('{');
  if (start === -1) {
    throw new Error('Invalid JSON output: no JSON object found');
  }

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }

  throw new Error('Invalid JSON output: unterminated JSON object');
}

/**
 * Parses an OCR JSON object, or if a dense document (e.g. multi-column CJK form)
 * caused the model to truncate mid-`"blocks"` array, salvages all complete block
 * objects `{ text, box, ... }` and partial metadata emitted before truncation.
 */
export function extractJsonObjectOrRecoverBlocks(rawText: string): Record<string, any> {
  try {
    const jsonText = extractJsonObject(rawText);
    const parsed = JSON.parse(jsonText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, any>;
    }
  } catch (err) {
    const trimmed = (rawText ?? '').trim();
    const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*)$/i);
    const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
    const blocksKeyIdx = candidate.search(/"blocks"\s*:\s*\[/);
    if (blocksKeyIdx === -1) {
      throw err;
    }

    const arrayStart = candidate.indexOf('[', blocksKeyIdx);
    if (arrayStart === -1) throw err;

    const salvagedBlocks: Record<string, unknown>[] = [];
    let i = arrayStart + 1;
    let inString = false;
    let escaped = false;
    let depth = 0;
    let objStart = -1;

    for (; i < candidate.length; i++) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        if (depth === 0) objStart = i;
        depth++;
      } else if (ch === '}') {
        if (depth > 0) {
          depth--;
          if (depth === 0 && objStart !== -1) {
            try {
              const obj = JSON.parse(candidate.slice(objStart, i + 1));
              if (obj && typeof obj === 'object' && typeof obj.text === 'string' && Array.isArray(obj.box)) {
                salvagedBlocks.push(obj as Record<string, unknown>);
              }
            } catch {
              // Ignore malformed partial object
            }
            objStart = -1;
          }
        }
      } else if (ch === ']' && depth === 0) {
        break;
      }
    }

    if (salvagedBlocks.length === 0) {
      throw err;
    }

    const extractStrField = (name: string): string => {
      const re = new RegExp(`"${name}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
      const m = candidate.slice(0, blocksKeyIdx).match(re);
      if (!m) return '';
      try {
        return JSON.parse(`"${m[1]}"`) as string;
      } catch {
        return m[1];
      }
    };

    const salvagedOcrText =
      extractStrField('ocrText') ||
      salvagedBlocks
        .map((b) => String(b.text || '').trim())
        .filter(Boolean)
        .join('\n');

    return {
      title: extractStrField('title') || 'Document scanné',
      category: extractStrField('category') || 'Autre',
      language: extractStrField('language') || '',
      summary: extractStrField('summary') || '',
      ocrText: salvagedOcrText,
      blocks: salvagedBlocks,
      keyFields: [],
      actionItems: [],
      tags: [],
    };
  }

  throw new Error('Invalid JSON output: expected JSON object');
}


export function formatCascadeExhaustedMessage(
  lastKind: GeminiErrorKind,
  lastMessage: string,
  hasPersonalKey: boolean
): string {
  if (lastKind === 'auth') {
    return hasPersonalKey
      ? 'Votre clé API Gemini semble invalide. Vérifiez-la dans le menu de votre compte.'
      : 'La clé API Gemini configurée sur le serveur semble invalide.';
  }
  if (lastKind === 'quota') {
    return hasPersonalKey
      ? 'Quota temporairement atteint sur tous les modèles disponibles pour votre clé Gemini. Réessayez dans une minute.'
      : 'Quota temporairement atteint sur tous les modèles Gemini disponibles. Réessayez dans une minute ou ajoutez votre clé API personnelle dans votre profil.';
  }
  if (lastKind === 'overload' || lastKind === 'timeout') {
    return 'Les modèles IA sont momentanément surchargés. Réessayez dans quelques instants.';
  }
  return lastMessage || 'Impossible de joindre l’IA pour le moment. Réessayez.';
}
