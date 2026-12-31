import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { cosineSimilarity, normalizeCategoryTag, stripBoldMarkers } from './src/utils/scannerMath.js';
import { buildGmailDraftOpenUrl, buildRawMimeEmail } from './src/utils/gmailMime.js';
import { filterValidGeminiModels, normalizeModelId, pickBestAvailableModel, scoreGeminiModel } from './src/utils/aiSettings.js';
import {
  buildModelCascadeCandidates,
  classifyGeminiError,
  extractJsonObject,
  extractJsonObjectOrRecoverBlocks,
  formatCascadeExhaustedMessage,
  getSafeThinkingLevel,
  ModelCooldownTracker,
  type AiTaskKind,
  type GeminiErrorKind,
} from './src/utils/aiCascade.js';
import {
  assessOcrCoverage,
  pickRicherOcrResult,
  sanitizeOcrBlocks,
} from './src/utils/ocrCoverage.js';
import {
  FOLIOSCAN_DRIVE_FOLDER_NAME,
  FOLIOSCAN_SYNC_FILENAME,
  fitPayloadWithinSyncLimit,
  mergeCloudPayloads,
  type CloudSyncPayload,
} from './src/utils/driveSync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const apiKey = process.env.GEMINI_API_KEY || '';

// Shared default Gemini client (v1 in @google/genai >= 3.x)
const ai = new GoogleGenAI({
  apiKey,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const serverCooldowns = new ModelCooldownTracker();
const liveModelsCache = new Map<string, { models: string[]; fetchedAt: number }>();
const LIVE_MODELS_CACHE_TTL_MS = 10 * 60 * 1000;

function serverScopeKey(userKey: string): string {
  return userKey ? `user:${userKey.slice(-10)}` : 'server';
}

function getCachedLiveModels(scope: string): string[] {
  const entry = liveModelsCache.get(scope);
  if (!entry) return [];
  if (Date.now() - entry.fetchedAt > LIVE_MODELS_CACHE_TTL_MS) {
    liveModelsCache.delete(scope);
    return [];
  }
  return entry.models;
}

class CascadeExhaustedError extends Error {
  readonly kind: GeminiErrorKind;
  readonly status: number;
  readonly hasPersonalKey: boolean;
  constructor(kind: GeminiErrorKind, message: string, hasPersonalKey: boolean) {
    super(message);
    this.kind = kind;
    this.hasPersonalKey = hasPersonalKey;
    this.status =
      kind === 'quota'
        ? 429
        : kind === 'auth'
          ? 400
          : kind === 'overload' || kind === 'timeout'
            ? 503
            : 500;
  }
}

function getUserGeminiKey(req: Request): string {
  const raw = req.headers['x-user-gemini-key'];
  return typeof raw === 'string' && raw.trim().length > 10 ? raw.trim() : '';
}

function getAiClientAndModel(
  req: Request,
  defaultModel: string
): {
  client: GoogleGenAI;
  model: string;
  mode: 'auto' | 'manual';
  hasKey: boolean;
  hasPersonalKey: boolean;
  scope: string;
} {
  const userKey = getUserGeminiKey(req);
  const rawModel = req.headers['x-user-gemini-model'];
  const requestedModel = typeof rawModel === 'string' ? normalizeModelId(rawModel) : '';
  const isManual = Boolean(requestedModel && scoreGeminiModel(requestedModel) >= 0);
  const model = isManual ? requestedModel : defaultModel;
  const effectiveKey = userKey || apiKey;
  const client = userKey
    ? new GoogleGenAI({
        apiKey: userKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      })
    : ai;
  return {
    client,
    model,
    mode: isManual ? 'manual' : 'auto',
    hasKey: Boolean(effectiveKey),
    hasPersonalKey: Boolean(userKey),
    scope: serverScopeKey(userKey),
  };
}

function withSafeThinkingConfig(
  baseConfig: Record<string, unknown> | undefined,
  modelId: string,
  desired?: 'minimal' | 'low' | 'medium' | 'high'
): Record<string, unknown> | undefined {
  const safeLevel = getSafeThinkingLevel(modelId, desired);
  const next: Record<string, unknown> = { ...(baseConfig ?? {}) };
  if (safeLevel) {
    next.thinking_level = safeLevel;
  } else {
    delete next.thinking_level;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

async function callAiInteractionWithFallback<T = any>(options: {
  client: GoogleGenAI;
  scope: string;
  task: AiTaskKind;
  primaryModel: string;
  mode: 'auto' | 'manual';
  hasPersonalKey: boolean;
  createParams: Record<string, any>;
  desiredThinking?: 'minimal' | 'low' | 'medium' | 'high';
  requireJson?: boolean;
  recoverTruncatedBlocks?: boolean;
  timeoutMs?: number;
}): Promise<{ interaction: T; model: string; parsedJson?: Record<string, any> }> {
  const {
    client,
    scope,
    task,
    primaryModel,
    mode,
    hasPersonalKey,
    createParams,
    desiredThinking,
    requireJson = false,
    recoverTruncatedBlocks = false,
    timeoutMs = 45_000,
  } = options;

  const candidates = buildModelCascadeCandidates({
    task,
    preferredModel: mode === 'manual' ? primaryModel : undefined,
    mode,
    liveModels: getCachedLiveModels(scope),
    cooldownMap: serverCooldowns.getActiveCooldowns(scope),
  });

  let lastKind: GeminiErrorKind = 'other';
  let lastMessage = 'Erreur IA temporaire.';

  for (const m of candidates) {
    try {
      const generationConfig = withSafeThinkingConfig(
        createParams.generation_config as Record<string, unknown> | undefined,
        m,
        desiredThinking
      );
      const payload: Record<string, any> = {
        ...createParams,
        model: m,
      };
      if (generationConfig) {
        payload.generation_config = generationConfig;
      } else {
        delete payload.generation_config;
      }

      const interaction = (await withTimeout(
        client.interactions.create(payload as any),
        timeoutMs
      )) as unknown as T & { output_text?: string };

      if (requireJson) {
        const parsedJson = recoverTruncatedBlocks
          ? extractJsonObjectOrRecoverBlocks(interaction.output_text || '')
          : (JSON.parse(extractJsonObject(interaction.output_text || '')) as Record<string, any>);
        serverCooldowns.clear(scope, m);
        return { interaction, model: m, parsedJson };
      }

      serverCooldowns.clear(scope, m);
      return { interaction, model: m };
    } catch (err) {
      const classified = classifyGeminiError(err);
      lastKind = classified.kind;
      lastMessage = classified.message;
      if (classified.cooldownMs > 0) {
        serverCooldowns.markCooldown(scope, m, classified.cooldownMs);
      }
      if (classified.retryable) {
        continue;
      }
      throw new CascadeExhaustedError(
        lastKind,
        formatCascadeExhaustedMessage(lastKind, lastMessage, hasPersonalKey),
        hasPersonalKey
      );
    }
  }

  throw new CascadeExhaustedError(
    lastKind,
    formatCascadeExhaustedMessage(lastKind, lastMessage, hasPersonalKey),
    hasPersonalKey
  );
}


const ALLOWED_DOC_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/msword',
  'application/vnd.oasis.opendocument.text',
  'application/rtf',
  'text/rtf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.presentation',
  'text/plain',
  'text/csv',
  'text/tab-separated-values',
  'text/markdown',
  'text/html',
  'application/json',
  'application/xml',
  'text/xml',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/gif',
  'image/bmp',
  'image/tiff',
  'image/svg+xml',
  'image/x-icon',
  'image/jxl',
]);

function formatGeminiError(err: unknown, hasKey = Boolean(process.env.GEMINI_API_KEY)): { status: number; message: string; code: string } {
  if (!hasKey) {
    return {
      status: 503,
      code: 'MISSING_API_KEY',
      message: 'Clé API non configurée. Ajoutez votre clé Gemini dans votre profil.',
    };
  }
  if (err instanceof CascadeExhaustedError) {
    const code =
      err.kind === 'quota'
        ? 'RESOURCE_EXHAUSTED'
        : err.kind === 'auth'
          ? 'API_KEY_INVALID'
          : err.kind === 'overload'
            ? 'MODEL_OVERLOADED'
            : err.kind === 'timeout'
              ? 'TIMEOUT'
              : 'UPSTREAM_ERROR';
    return { status: err.status, code, message: err.message };
  }
  const raw = err instanceof Error ? err.message : String(err);
  const classified = classifyGeminiError(err);
  if (classified.kind === 'auth') {
    return {
      status: 400,
      code: 'API_KEY_INVALID',
      message: 'Clé API invalide. Vérifiez vos réglages.',
    };
  }
  if (classified.kind === 'quota') {
    return {
      status: 429,
      code: 'RESOURCE_EXHAUSTED',
      message: 'Quota temporairement atteint sur les modèles Gemini disponibles. Réessayez dans une minute.',
    };
  }
  if (classified.kind === 'overload' || classified.kind === 'timeout') {
    return {
      status: 503,
      code: classified.kind === 'timeout' ? 'TIMEOUT' : 'MODEL_OVERLOADED',
      message: 'Les modèles IA sont momentanément surchargés. Réessayez dans quelques instants.',
    };
  }
  const statusMatch = raw.match(/\b(400|401|403|404|429|500|503)\b/);
  const status = statusMatch ? Number(statusMatch[1]) : 500;
  return {
    status: status >= 400 && status < 600 ? status : 500,
    code: 'UPSTREAM_ERROR',
    message: raw.slice(0, 240),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label = 'Délai dépassé'): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} (${Math.round(ms / 1000)} s).`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function getBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 10 ? token : null;
}

function normalizeBox(raw: unknown): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const ymin = Math.max(0, Math.min(990, Math.round(nums[0])));
  const xmin = Math.max(0, Math.min(990, Math.round(nums[1])));
  const ymax = Math.max(ymin + 8, Math.min(1000, Math.round(nums[2])));
  const xmax = Math.max(xmin + 12, Math.min(1000, Math.round(nums[3])));
  return [ymin, xmin, ymax, xmax];
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, hasServerKey: Boolean(process.env.GEMINI_API_KEY) });
  });

  // 0. Live available Gemini models discovery (respects optional user API key, never leaks server key)
  app.get('/api/ai/models', async (req: Request, res: Response) => {
    const userKey = getUserGeminiKey(req);
    const effectiveKey = userKey || apiKey;
    const source = userKey ? 'user-key' : 'server';

    if (!effectiveKey) {
      res.status(400).json({
        models: [],
        bestModel: 'gemini-3.5-flash-lite',
        source: 'fallback',
        error: 'Aucune clé API Gemini disponible.',
      });
      return;
    }

    try {
      const upstream = await withTimeout(
        fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(effectiveKey)}&pageSize=60`
        ),
        10_000,
        'Récupération des modèles trop longue'
      );
      const data = (await upstream.json().catch(() => ({}))) as {
        models?: Array<{
          name?: string;
          displayName?: string;
          description?: string;
          supportedGenerationMethods?: string[];
        }>;
        error?: { message?: string };
      };
      if (!upstream.ok) {
        res.status(upstream.status).json({
          models: [],
          bestModel: 'gemini-3.5-flash-lite',
          source,
          error: data.error?.message || 'Clé API Gemini invalide ou refusée.',
        });
        return;
      }

      const models = filterValidGeminiModels(data.models || []);
      if (models.length > 0) {
        liveModelsCache.set(serverScopeKey(userKey), {
          models: models.map((m) => m.id),
          fetchedAt: Date.now(),
        });
      }
      const bestModel = pickBestAvailableModel(models);
      res.json({ models, bestModel, source });
    } catch (err) {
      res.status(500).json({
        models: [],
        bestModel: 'gemini-3.5-flash-lite',
        source,
        error: err instanceof Error ? err.message : 'Erreur lors du chargement des modèles.',
      });
    }
  });

  // 1. Layout-aware OCR + metadata extraction on rectified flatbed scan (with coverage self-check & recovery pass)
  app.post('/api/ai/ocr-layout', async (req: Request, res: Response) => {
    const {
      imageBase64,
      mimeType = 'image/jpeg',
      existingCategories = [],
      galleryContext = [],
      focusRegionOnly = false,
      handwritingMode = false,
    } = req.body ?? {};
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      res.status(400).json({ error: 'Image manquante pour l’OCR.' });
      return;
    }
    const allowedImageMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);
    const safeMime = allowedImageMimes.has(mimeType) ? mimeType : 'image/jpeg';
    const knownTags = !focusRegionOnly && Array.isArray(existingCategories)
      ? existingCategories
          .filter((c): c is string => typeof c === 'string' && c.trim().length > 0 && c !== 'Tous' && c !== 'Autre')
          .slice(0, 25)
      : [];
    const peerOthers = !focusRegionOnly && Array.isArray(galleryContext)
      ? galleryContext
          .filter(
            (d: { id?: unknown; title?: unknown; category?: unknown; summary?: unknown }) =>
              d && typeof d.id === 'string' && normalizeCategoryTag(d.category) === 'Autre'
          )
          .slice(0, 16)
          .map((d: { id: string; title?: string; summary?: string }) => ({
            id: d.id,
            title: String(d.title || '').slice(0, 60),
            summary: String(d.summary || '').slice(0, 120),
          }))
      : [];
    const categoryHint = focusRegionOnly
      ? `Réponds exactement "Autre".`
      : [
          `Catégories françaises précises recommandées : Factures, Reçus, Contrats, Santé, Identité, Notes, Courriers, Banque, Impôts, Logement, Formulaires (UNIQUEMENT pour de vrais formulaires administratifs à remplir — ne mets JAMAIS une facture, note, lettre ou document généraliste dans "Formulaires" !), ou "Autre".`,
          knownTags.length > 0
            ? `Catégories déjà présentes dans la galerie : ${knownTags.join(', ')}. Réutilise EXACTEMENT l'une d'elles UNIQUEMENT si ce document appartient clairement au même type précis ; sinon choisis sa vraie catégorie spécifique ou "Autre".`
            : '',
          peerOthers.length > 0
            ? `Documents actuellement dans "Autre" : ${JSON.stringify(peerOthers)}. Si ce nouveau document partage clairement le MÊME sujet/type métier spécifique avec un ou plusieurs d'entre eux (jamais un fourre-tout comme "Formulaires" ou "Documents"), indique cette catégorie et leurs id dans "promotedDocIds".`
            : '',
        ]
          .filter(Boolean)
          .join(' ');
    const { client: activeAi, model, mode, hasKey, hasPersonalKey, scope } = getAiClientAndModel(req, 'gemini-3.5-flash-lite');

    const ocrSchema = {
      type: 'object',
      properties: {
        title: { type: 'string' },
        category: { type: 'string' },
        promotedDocIds: {
          type: 'array',
          items: { type: 'string' },
        },
        language: { type: 'string' },
        summary: { type: 'string' },
        ocrText: { type: 'string' },
        blocks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              box: {
                type: 'array',
                items: { type: 'number' },
              },
              bold: { type: 'boolean' },
              italic: { type: 'boolean' },
              underline: { type: 'boolean' },
              fontStyle: {
                type: 'string',
                enum: ['sans', 'serif', 'mono'],
              },
              weight: {
                type: 'string',
                enum: ['normal', 'medium', 'semibold', 'bold'],
              },
              align: {
                type: 'string',
                enum: ['left', 'center', 'right'],
              },
              angleDeg: { type: 'number' },
            },
            required: ['text', 'box'],
          },
        },
        keyFields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              value: { type: 'string' },
            },
            required: ['label', 'value'],
          },
        },
        actionItems: {
          type: 'array',
          items: { type: 'string' },
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      required: ['title', 'category', 'language', 'summary', 'ocrText', 'blocks', 'keyFields', 'actionItems', 'tags'],
    };

    const buildOcrCreateParams = (recoveryHint?: string) => ({
      system_instruction:
        'Tu es un moteur OCR géométrique, multilingue (latin, chinois/japonais/coréen CJK, arabe) et manuscrit EXHAUSTIF de classe mondiale. RÈGLES ABSOLUES : (1) Ne saute AUCUNE ligne visible — imprimée, formulaire tableau dense CJK OU manuscrite au stylo/crayon (même écriture cursive, rapide, difficile, penchée, pâle, annotée en marge ou dans une case de formulaire, en bas de page, dans un en-tête, un badge, un tampon, un tableau, ou sur une deuxième colonne). (2) Pour l’écriture manuscrite difficile, déchiffre chaque mot lettre par lettre en t’appuyant sur les traits du stylo et le contexte sans inventer de texte absent. (3) STRICTEMENT 1 ligne ou cellule visuelle = 1 objet dans "blocks" : ne fusionne JAMAIS deux lignes empilées ni deux colonnes adjacentes ! Dans un tableau ou formulaire CJK à cases, chaque "box" [ymin,xmin,ymax,xmax] doit rester STRICTEMENT à l’intérieur des bordures de sa case (sans jamais traverser une ligne verticale | ou horizontale —). (4) Chaque ligne présente dans "blocks" doit aussi apparaître dans "ocrText" dans l’ordre naturel (colonne de gauche de haut en bas, puis droite). (5) Les coordonnées [ymin, xmin, ymax, xmax] sur 0..1000 doivent épouser AU PIXEL PRÈS les majuscules, accents, jambages, caractères CJK et le premier/dernier caractère de chaque segment. (6) Si certains mots sont en gras, entoure UNIQUEMENT ces mots avec **...** dans text. (7) Ne traduis rien : transcris dans la langue d’origine.',
      input: [
        {
          type: 'image',
          mime_type: safeMime,
          data: imageBase64,
        },
        {
          type: 'text',
          text: [
            focusRegionOnly
              ? 'Cette image est un zoom haute netteté sur une zone précise d’un document. Extrais ABSOLUMENT TOUTES les lignes lisibles (imprimées, caractères chinois/japonais/coréens ET manuscrites au stylo/crayon, même cursives/difficiles, petites, badges, tampons, annotations) avec STRICTEMENT 1 boîte [ymin,xmin,ymax,xmax] serrée à l’intérieur de chaque case sur 0..1000.'
              : 'Analyse intégralement cette image du haut jusqu’en bas ET de gauche à droite (TOUTES les colonnes, cases de tableau CJK et lignes manuscrites au stylo/crayon) sans oublier aucune ligne.',
            handwritingMode
              ? 'MODE MANUSCRIT & FORMULAIRE DENSE ACTIF : inspecte soigneusement chaque trait de stylo (bleu, noir, gris, crayon), chaque caractère chinois/japonais/coréen, même fin ou cursif, dans les champs vides, sur les lignes soulignées, dans les cases de formulaire et dans les marges.'
              : '',
            recoveryHint || '',
            `Retourne un JSON contenant: title (titre concis en français), category (${categoryHint}), promotedDocIds (liste des id de documents "Autre" à regrouper, ou []), language (ex: Français, Anglais, Chinois, Japonais, Arabe), summary (résumé clair en 2 phrases max), ocrText (TOUT le texte visible ligne par ligne, dans l’ordre de lecture par colonne), blocks (liste EXHAUSTIVE ordonnée avec STRICTEMENT 1 ligne visuelle ou cellule par entrée — même nombre de lignes que ocrText ! — avec text fidèle dans la langue d’origine — mots partiellement en gras entourés de **mot** —, box [ymin,xmin,ymax,xmax] TRÈS serrée collant aux caractères entre 0 et 1000 sans chevaucher les lignes de tableau, bold boolean si la ligne entière est en gras, italic boolean si italique, underline boolean si souligné, fontStyle "sans"|"serif"|"mono", weight "normal"|"medium"|"semibold"|"bold", align "left"|"center"|"right", angleDeg nombre précis entre -45 et 45 mesurant la pente de la ligne de base : négatif si la ligne MONTE vers la droite, positif si elle DESCEND vers la droite, 0 si strictement horizontale), keyFields (max 5 champs clés label/value), actionItems (max 3 actions utiles), tags (max 4 mots-clés courts).`,
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      ],
      generation_config: {
        temperature: 0,
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: ocrSchema,
      },
      store: false,
    });

    const parseOcrPayload = (parsed: Record<string, any>) => {
      const blocks = sanitizeOcrBlocks(Array.isArray(parsed.blocks) ? parsed.blocks : []);
      const extractedText = stripBoldMarkers(
        typeof parsed.ocrText === 'string' && parsed.ocrText.trim()
          ? parsed.ocrText
          : blocks.map((b) => b.text).join('\n')
      );
      return {
        parsed,
        blocks,
        ocrText: extractedText,
      };
    };

    try {
      const firstCall = await callAiInteractionWithFallback<any>({
        client: activeAi,
        scope,
        task: 'ocr',
        primaryModel: model,
        mode,
        hasPersonalKey,
        desiredThinking: handwritingMode ? 'medium' : 'low',
        requireJson: true,
        recoverTruncatedBlocks: true,
        timeoutMs: handwritingMode ? 55_000 : 45_000,
        createParams: buildOcrCreateParams(),
      });

      let usedModel = firstCall.model;
      let best = parseOcrPayload(firstCall.parsedJson ?? {});
      const firstCoverage = assessOcrCoverage(best.blocks, best.ocrText);

      // Automatic second-pass recovery when blocks clearly missed lines from ocrText (e.g. partial lite-model JSON)
      if (!focusRegionOnly && firstCoverage.shouldRetryStronger && mode === 'auto') {
        const allCandidates = buildModelCascadeCandidates({
          task: 'ocr',
          mode: 'auto',
          liveModels: getCachedLiveModels(scope),
          cooldownMap: serverCooldowns.getActiveCooldowns(scope),
        });
        const altModel = allCandidates.find((m) => m !== firstCall.model) || firstCall.model;
        if (altModel) {
          try {
            const recoveryHint =
              firstCoverage.reason === 'missing_blocks'
                ? `ATTENTION : une passe précédente a extrait ${firstCoverage.ocrWordCount} mots dans ocrText mais 0 bloc localisé. Tu DOIS remplir le tableau "blocks" avec CHAQUE ligne et ses coordonnées [ymin,xmin,ymax,xmax] précises.`
                : firstCoverage.reason === 'empty'
                ? `ATTENTION : vérifie très attentivement l’image (texte pâle, petit, incliné, CJK/asiatique, manuscrit, tableau ou en bord de page) et extrais toute ligne réellement lisible.`
                : `ATTENTION : une passe précédente n’a localisé que ${firstCoverage.blockCount} blocs (${Math.round(firstCoverage.coverageRatio * 100)}% du texte). Parcours chaque paragraphe, marge, tableau, badge et pied de page du haut jusqu’en bas pour ne manquer AUCUNE ligne.`;
            const retryCall = await callAiInteractionWithFallback<any>({
              client: activeAi,
              scope,
              task: 'ocr',
              primaryModel: altModel,
              mode: 'manual',
              hasPersonalKey,
              desiredThinking: 'low',
              requireJson: true,
              recoverTruncatedBlocks: true,
              timeoutMs: 45_000,
              createParams: buildOcrCreateParams(recoveryHint),
            });
            const second = parseOcrPayload(retryCall.parsedJson ?? {});
            const merged = pickRicherOcrResult(best, second);
            if (merged !== best) {
              best = merged;
              usedModel = retryCall.model;
            }
          } catch {
            // Keep first pass result if recovery pass fails
          }
        }
      }

      const parsed = best.parsed ?? {};
      const blocks = best.blocks;
      const extractedText = best.ocrText;
      const cleanCategory = normalizeCategoryTag(parsed.category);
      const validPeerIds = new Set(peerOthers.map((p: { id: string }) => p.id));
      const promotedDocIds = Array.isArray(parsed.promotedDocIds)
        ? parsed.promotedDocIds.filter((id: unknown): id is string => typeof id === 'string' && validPeerIds.has(id))
        : [];

      res.json({
        result: {
          title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : 'Document scanné',
          category: cleanCategory,
          promotedDocIds,
          language: typeof parsed.language === 'string' ? parsed.language : 'Français',
          summary: typeof parsed.summary === 'string' ? parsed.summary : '',
          ocrText: extractedText,
          blocks,
          keyFields: Array.isArray(parsed.keyFields) ? parsed.keyFields.slice(0, 6) : [],
          actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems.slice(0, 5) : [],
          tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 5) : [],
        },
        model: usedModel,
      });
    } catch (err) {
      const formatted = formatGeminiError(err, hasKey);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 2. Translate OCR blocks 1-to-1 preserving bounding box coordinates, rotation & word-level bold for in-place visual translation
  app.post('/api/ai/translate-blocks', async (req: Request, res: Response) => {
    const { blocks = [], targetLanguage = 'Français' } = req.body ?? {};
    if (!Array.isArray(blocks) || blocks.length === 0) {
      res.status(400).json({ error: 'Aucun bloc texte à traduire.' });
      return;
    }

    const safeBlocks = blocks
      .slice(0, 240)
      .map(
        (
          b: {
            text?: unknown;
            formattedText?: unknown;
            box?: unknown;
            bold?: unknown;
            italic?: unknown;
            underline?: unknown;
            fontStyle?: unknown;
            weight?: unknown;
            align?: unknown;
            angleDeg?: unknown;
          },
          i: number
        ) => {
          const angleRaw = Number(b.angleDeg);
          const angleDeg =
            Number.isFinite(angleRaw) && Math.abs(angleRaw) >= 1.2
              ? Math.max(-45, Math.min(45, Math.round(angleRaw * 10) / 10))
              : 0;
          const fontStyle = b.fontStyle === 'serif' || b.fontStyle === 'mono' ? b.fontStyle : 'sans';
          const weight =
            b.weight === 'bold' || b.weight === 'semibold' || b.weight === 'medium'
              ? b.weight
              : b.bold
              ? 'bold'
              : 'normal';
          const plain = stripBoldMarkers(String(b.text || '').trim());
          const formatted =
            typeof b.formattedText === 'string' && b.formattedText.trim()
              ? b.formattedText.trim()
              : plain;
          return {
            index: i,
            text: plain,
            formattedText: formatted,
            box: normalizeBox(b.box) ?? [0, 0, 40, 1000],
            bold: Boolean(b.bold || weight === 'bold'),
            italic: Boolean(b.italic),
            underline: Boolean(b.underline),
            fontStyle,
            weight,
            align: b.align === 'center' || b.align === 'right' ? b.align : 'left',
            angleDeg,
          };
        }
      );

    const { client: activeAi, model, mode, hasKey, hasPersonalKey, scope } = getAiClientAndModel(req, 'gemini-3.5-flash-lite');
    try {
      const CHUNK_SIZE = 55;
      const chunks: typeof safeBlocks[] = [];
      for (let start = 0; start < safeBlocks.length; start += CHUNK_SIZE) {
        chunks.push(safeBlocks.slice(start, start + CHUNK_SIZE));
      }

      let usedModel = model;
      const translatedByIndex = new Map<number, string>();

      for (const chunk of chunks) {
        const callRes = await callAiInteractionWithFallback<any>({
          client: activeAi,
          scope,
          task: 'translate',
          primaryModel: model,
          mode,
          hasPersonalKey,
          desiredThinking: 'minimal',
          requireJson: true,
          timeoutMs: 42_000,
          createParams: {
            system_instruction: `Tu es un traducteur éditorial de précision. Traduis chaque élément vers "${String(targetLanguage).slice(0, 40)}" en gardant une longueur compacte qui tient visuellement à la place du texte d’origine. RÈGLE CRITIQUE : traduis STRICTEMENT le texte de l’élément "index" correspondant sans JAMAIS recopier ou mélanger le texte d’un autre index ! Si un élément est déjà dans la langue cible "${String(targetLanguage).slice(0, 40)}", conserve-le proprement tel quel. Conserve exactement les nombres, devises, dates, noms propres et sigles. IMPORTANT POUR LE GRAS : si un élément contient des mots entourés de **...** dans son texte source, entoure EXACTEMENT les mots ou expressions correspondants en gras dans la traduction avec **...**. Retourne exactement le même nombre d’éléments dans le même ordre avec les mêmes valeurs de "index".`,
            input: JSON.stringify(
              chunk.map((b) => ({
                index: b.index,
                text: b.formattedText,
                ...(b.bold ? { bold: true } : {}),
              }))
            ),
            generation_config: {
              temperature: 0.1,
            },
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        index: { type: 'number' },
                        text: { type: 'string' },
                      },
                      required: ['index', 'text'],
                    },
                  },
                },
                required: ['items'],
              },
            },
            store: false,
          },
        });
        usedModel = callRes.model || usedModel;
        const parsed = callRes.parsedJson ?? {};
        const items = Array.isArray(parsed.items) ? parsed.items : [];
        for (const item of items) {
          if (typeof item?.index === 'number' && typeof item?.text === 'string') {
            translatedByIndex.set(item.index, item.text.trim());
          }
        }
      }

      const translatedBlocks = safeBlocks.map((orig, idx) => {
        const rawOut = translatedByIndex.get(orig.index) || translatedByIndex.get(idx) || orig.formattedText || orig.text;
        const cleanOut = stripBoldMarkers(rawOut);
        return {
          text: cleanOut,
          ...(rawOut !== cleanOut ? { formattedText: rawOut } : {}),
          box: orig.box,
          bold: orig.bold,
          italic: orig.italic,
          underline: orig.underline,
          fontStyle: orig.fontStyle,
          weight: orig.weight,
          align: orig.align,
          angleDeg: orig.angleDeg,
        };
      });

      res.json({
        translatedBlocks,
        translatedText: translatedBlocks.map((b) => b.text).join('\n'),
        targetLanguage,
        model: usedModel,
      });
    } catch (err) {
      const formatted = formatGeminiError(err, hasKey);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 3. Analyze imported PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx) with gemini-helium + emergent clustering
  app.post('/api/ai/analyze-doc', async (req: Request, res: Response) => {
    const {
      fileBase64,
      mimeType,
      fileName,
      existingCategories = [],
      galleryContext = [],
    } = req.body ?? {};
    if (!fileBase64 || typeof fileBase64 !== 'string' || !mimeType || typeof mimeType !== 'string') {
      res.status(400).json({ error: 'Fichier ou type MIME manquant.' });
      return;
    }
    if (!ALLOWED_DOC_MIMES.has(mimeType)) {
      res.status(400).json({ error: `Format non pris en charge (${mimeType}).` });
      return;
    }

    const knownTags = Array.isArray(existingCategories)
      ? existingCategories
          .filter((c): c is string => typeof c === 'string' && c.trim().length > 0 && c !== 'Tous' && c !== 'Autre')
          .slice(0, 25)
      : [];
    const peerOthers = Array.isArray(galleryContext)
      ? galleryContext
          .filter(
            (d: { id?: unknown; category?: unknown }) =>
              d && typeof d.id === 'string' && normalizeCategoryTag(d.category) === 'Autre'
          )
          .slice(0, 16)
          .map((d: { id: string; title?: string; summary?: string }) => ({
            id: d.id,
            title: String(d.title || '').slice(0, 60),
            summary: String(d.summary || '').slice(0, 120),
          }))
      : [];
    const categoryHint = [
      `Catégories françaises précises recommandées : Factures, Reçus, Contrats, Santé, Identité, Notes, Courriers, Banque, Impôts, Logement, Formulaires (uniquement pour un vrai formulaire administratif à remplir), ou "Autre".`,
      knownTags.length > 0
        ? `Catégories déjà existantes : ${knownTags.join(', ')}. Réutilise EXACTEMENT l'une d'elles UNIQUEMENT si ce document correspond réellement à ce type précis.`
        : '',
      peerOthers.length > 0
        ? `Documents non classés ("Autre") : ${JSON.stringify(peerOthers)}. Si ce document forme un groupe spécifique évident avec au moins 1 d'entre eux (jamais un fourre-tout "Formulaires" ou "Documents"), indique ce tag dans "category" et leurs id dans "promotedDocIds".`
        : '',
    ]
      .filter(Boolean)
      .join(' ');

    const { client: activeAi, model, mode, hasKey, hasPersonalKey, scope } = getAiClientAndModel(req, 'gemini-helium');
    try {
      const { model: usedModel, parsedJson } = await callAiInteractionWithFallback<any>({
        client: activeAi,
        scope,
        task: 'analysis',
        primaryModel: model,
        mode,
        hasPersonalKey,
        requireJson: true,
        timeoutMs: 45_000,
        createParams: {
          system_instruction:
            'Tu es un analyste documentaire rigoureux. Extrais les informations clés en français sans inventer de données.',
          input: [
          {
            type: 'document',
            mime_type: mimeType,
            data: fileBase64,
          },
          {
            type: 'text',
            text: `Fichier: ${fileName || 'document'}. Extrais le titre concis, la catégorie (${categoryHint}), promotedDocIds (ids de documents "Autre" similaires à regrouper ou []), la langue, un résumé de 2 phrases, le texte principal, les champs clés et les actions recommandées.`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              category: { type: 'string' },
              promotedDocIds: {
                type: 'array',
                items: { type: 'string' },
              },
              language: { type: 'string' },
              summary: { type: 'string' },
              ocrText: { type: 'string' },
              keyFields: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    value: { type: 'string' },
                  },
                  required: ['label', 'value'],
                },
              },
              actionItems: {
                type: 'array',
                items: { type: 'string' },
              },
              tags: {
                type: 'array',
                items: { type: 'string' },
              },
            },
            required: ['title', 'category', 'language', 'summary', 'ocrText', 'keyFields', 'actionItems', 'tags'],
          },
        },
        store: false,
        },
      });

      const parsed = parsedJson ?? {};
      const validPeerIds = new Set(peerOthers.map((p: { id: string }) => p.id));
      const promotedDocIds = Array.isArray(parsed.promotedDocIds)
        ? parsed.promotedDocIds.filter((id: unknown): id is string => typeof id === 'string' && validPeerIds.has(id))
        : [];
      res.json({
        result: {
          ...parsed,
          category: normalizeCategoryTag(parsed.category),
          promotedDocIds,
        },
        model: usedModel,
      });
    } catch (err) {
      const formatted = formatGeminiError(err, hasKey);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 3b. Emergent dynamic gallery clustering: inspects uncategorized ("Autre") documents & existing categories
  app.post('/api/ai/recluster-categories', async (req: Request, res: Response) => {
    const { documents = [] } = req.body ?? {};
    if (!Array.isArray(documents) || documents.length === 0) {
      res.json({ assignments: [] });
      return;
    }

    const existingTags = Array.from(
      new Set(
        documents
          .map((d: { category?: unknown }) => normalizeCategoryTag(d?.category))
          .filter((c) => c !== 'Autre')
      )
    );
    const others = documents
      .filter(
        (d: { id?: unknown; category?: unknown }) =>
          d && typeof d.id === 'string' && normalizeCategoryTag(d.category) === 'Autre'
      )
      .slice(0, 24)
      .map((d: { id: string; title?: string; summary?: string; tags?: string[] }) => ({
        id: d.id,
        title: String(d.title || '').slice(0, 80),
        summary: String(d.summary || '').slice(0, 140),
        tags: Array.isArray(d.tags) ? d.tags.slice(0, 4) : [],
      }));

    if (others.length === 0) {
      res.json({ assignments: [] });
      return;
    }

    const { client: activeAi, model, mode, hasPersonalKey, scope } = getAiClientAndModel(req, 'gemini-3.5-flash-lite');
    try {
      const { parsedJson } = await callAiInteractionWithFallback<any>({
        client: activeAi,
        scope,
        task: 'recluster',
        primaryModel: model,
        mode,
        hasPersonalKey,
        desiredThinking: 'low',
        requireJson: true,
        timeoutMs: 22_000,
        createParams: {
          system_instruction:
            'Tu organises dynamiquement une bibliothèque de documents en catégories françaises précises (ex: Factures, Reçus, Contrats, Santé, Identité, Notes, Courriers, Banque, Impôts). RÈGLE STRICTE : n’invente JAMAIS une catégorie fourre-tout comme "Formulaires", "Documents", "Scans", "Fichiers" ou "Papiers" pour regrouper des documents variés. N’utilise "Formulaires" que pour de vrais formulaires administratifs à remplir. Ne regroupe ensemble que des documents partageant réellement le même domaine précis, et ne force jamais un document isolé dans une catégorie existante qui ne correspond pas exactement — laisse-le dans "Autre".',
          input: JSON.stringify({
            existingCategories: existingTags,
            uncategorizedDocuments: others,
          }),
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                groups: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      category: { type: 'string' },
                      docIds: {
                        type: 'array',
                        items: { type: 'string' },
                      },
                    },
                    required: ['category', 'docIds'],
                  },
                },
              },
              required: ['groups'],
            },
          },
          store: false,
        },
      });

      const parsed = parsedJson ?? {};
      const groups = Array.isArray(parsed.groups) ? parsed.groups : [];
      const validIds = new Set(others.map((o: { id: string }) => o.id));
      const existingSet = new Set(existingTags);

      const assignments: Array<{ category: string; docIds: string[] }> = [];
      for (const g of groups) {
        const cat = normalizeCategoryTag(g?.category);
        if (cat === 'Autre') continue;
        const ids = Array.isArray(g?.docIds)
          ? g.docIds.filter((id: unknown): id is string => typeof id === 'string' && validIds.has(id))
          : [];
        // Never batch-collapse unrelated docs into Formulaires via background clustering; require >= 2 clear peers
        if (cat.toLowerCase() === 'formulaires' && ids.length < 2) continue;
        if (ids.length >= 2 || (ids.length === 1 && existingSet.has(cat) && cat.toLowerCase() !== 'formulaires')) {
          assignments.push({ category: cat, docIds: ids });
        }
      }

      res.json({ assignments });
    } catch {
      res.json({ assignments: [] });
    }
  });

  // 4. Streaming inline contextual Q&A + real function-calling actions for the active document
  const CHAT_ACTION_TOOLS = [
    {
      type: 'function' as const,
      name: 'translate_document',
      description: 'Traduit visuellement la page active du document directement sur l’image dans la langue demandée.',
      parameters: {
        type: 'object',
        properties: {
          language: {
            type: 'string',
            enum: ['Anglais', 'Français', 'Espagnol', 'Allemand', 'Italien', 'Portugais', 'Arabe', 'Japonais'],
            description: 'Langue cible de la traduction.',
          },
        },
        required: ['language'],
      },
    },
    {
      type: 'function' as const,
      name: 'rename_document',
      description: 'Renomme immédiatement le titre du document actif.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Nouveau titre clair et concis en français.' },
        },
        required: ['title'],
      },
    },
    {
      type: 'function' as const,
      name: 'change_category',
      description: 'Change la catégorie du document actif (ex: Factures, Santé, Formulaires, Contrats, Reçus, Courriers, Identité, Notes, Autre).',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', description: 'Tag catégorie court en français.' },
        },
        required: ['category'],
      },
    },
    {
      type: 'function' as const,
      name: 'apply_filter',
      description: 'Change le rendu papier du scan (Original couleur propre ou Noir & Blanc haute netteté).',
      parameters: {
        type: 'object',
        properties: {
          look: { type: 'string', enum: ['auto', 'bw'], description: '"auto" pour Original couleur propre, "bw" pour Noir & Blanc.' },
        },
        required: ['look'],
      },
    },
    {
      type: 'function' as const,
      name: 'rotate_page',
      description: 'Fait pivoter la page active de 90, 180 ou -90 degrés.',
      parameters: {
        type: 'object',
        properties: {
          degrees: { type: 'number', enum: [90, 180, -90], description: 'Angle de rotation horaire en degrés.' },
        },
        required: ['degrees'],
      },
    },
    {
      type: 'function' as const,
      name: 'export_pdf',
      description: 'Télécharge immédiatement un PDF HD avec texte sélectionnable.',
      parameters: {
        type: 'object',
        properties: {
          useTranslated: { type: 'boolean', description: 'True pour exporter la version traduite si disponible.' },
        },
      },
    },
    {
      type: 'function' as const,
      name: 'export_image',
      description: 'Télécharge ou partage la page active en image JPG, PNG ou WebP.',
      parameters: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['jpg', 'png', 'webp'], description: 'Format image souhaité.' },
        },
        required: ['format'],
      },
    },
    {
      type: 'function' as const,
      name: 'copy_text',
      description: 'Copie le texte détecté (ou traduit) du document dans le presse-papiers.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['current', 'original', 'translated'], description: 'Version du texte à copier.' },
        },
      },
    },
    {
      type: 'function' as const,
      name: 'toggle_translation_view',
      description: 'Bascule l’affichage entre l’image originale et la version traduite.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['original', 'translated'] },
        },
        required: ['mode'],
      },
    },
    {
      type: 'function' as const,
      name: 'save_to_drive',
      description: 'Enregistre le PDF du document sur Google Drive (ouvre le sélecteur ou sauvegarde si connecté).',
      parameters: {
        type: 'object',
        properties: {
          openFolderPicker: { type: 'boolean', description: 'True pour laisser l’utilisateur choisir le dossier Drive.' },
        },
      },
    },
    {
      type: 'function' as const,
      name: 'open_gmail_draft',
      description: 'Crée un brouillon Gmail avec le PDF du document joint et ouvre Gmail directement.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Adresse email destinataire optionnelle.' },
          subject: { type: 'string', description: 'Objet optionnel de l’email.' },
          body: { type: 'string', description: 'Corps optionnel du message en français.' },
        },
      },
    },
    {
      type: 'function' as const,
      name: 'update_summary',
      description: 'Met à jour le résumé enregistré du document actif.',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: 'Nouveau résumé clair en français.' },
        },
        required: ['summary'],
      },
    },
    {
      type: 'function' as const,
      name: 'add_tag',
      description: 'Ajoute un mot-clé (tag) au document actif.',
      parameters: {
        type: 'object',
        properties: {
          tag: { type: 'string', description: 'Mot-clé court.' },
        },
        required: ['tag'],
      },
    },
    {
      type: 'function' as const,
      name: 'add_action_item',
      description: 'Ajoute une tâche à faire sur le document actif.',
      parameters: {
        type: 'object',
        properties: {
          item: { type: 'string', description: 'Action concrète à effectuer.' },
        },
        required: ['item'],
      },
    },
    {
      type: 'function' as const,
      name: 'complete_action_item',
      description: 'Supprime / marque comme terminée une tâche à faire par son index (0-based).',
      parameters: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'Index de la tâche dans la liste actionItems.' },
        },
        required: ['index'],
      },
    },
    {
      type: 'function' as const,
      name: 'switch_panel',
      description: 'Ouvre ou ferme un panneau d’outils dans l’éditeur (retouch, translate, insights, export, none).',
      parameters: {
        type: 'object',
        properties: {
          panel: { type: 'string', enum: ['retouch', 'translate', 'insights', 'export', 'none'] },
        },
        required: ['panel'],
      },
    },
    {
      type: 'function' as const,
      name: 'reorder_pages',
      description:
        'Réorganise les pages du document actif (par un ordre 1-based explicite, un déplacement moveFrom->moveTo, ou une inversion).',
      parameters: {
        type: 'object',
        properties: {
          order: {
            type: 'array',
            items: { type: 'number' },
            description: 'Nouvel ordre complet des numéros de page (1-based, ex: [2, 1, 3]).',
          },
          moveFrom: { type: 'number', description: 'Numéro de page source (1-based).' },
          moveTo: { type: 'number', description: 'Position cible souhaitée (1-based).' },
          reverse: { type: 'boolean', description: 'True pour inverser l’ordre de toutes les pages.' },
        },
      },
    },
    {
      type: 'function' as const,
      name: 'delete_pages',
      description: 'Supprime une ou plusieurs pages précises du document actif selon leurs numéros (1-based).',
      parameters: {
        type: 'object',
        properties: {
          pageNumbers: {
            type: 'array',
            items: { type: 'number' },
            description: 'Liste des numéros de pages à supprimer (1-based).',
          },
        },
        required: ['pageNumbers'],
      },
    },
    {
      type: 'function' as const,
      name: 'delete_document',
      description:
        'Supprime le document actif ou un ou plusieurs documents précis de la galerie (avec possibilité de restauration pendant 1 minute).',
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string', description: 'ID exact du document à supprimer (omise = document actif).' },
          docIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Liste d’IDs exacts pour supprimer plusieurs documents en une seule action.',
          },
        },
      },
    },
    {
      type: 'function' as const,
      name: 'go_to_page',
      description: 'Affiche directement une page précise (1-based) dans l’aperçu du document.',
      parameters: {
        type: 'object',
        properties: {
          pageNumber: { type: 'number', description: 'Numéro de page à afficher (1-based).' },
        },
        required: ['pageNumber'],
      },
    },
    {
      type: 'function' as const,
      name: 'retouch_page',
      description: 'Applique un filtre (auto ou bw) et/ou une rotation sur une page précise (1-based) ou sur toutes les pages.',
      parameters: {
        type: 'object',
        properties: {
          pageNumber: { type: 'number', description: 'Numéro de page (1-based). Omis = page active.' },
          look: { type: 'string', enum: ['auto', 'bw'], description: 'Rendu couleur ou Noir & Blanc.' },
          rotation: { type: 'number', enum: [90, 180, -90], description: 'Rotation en degrés.' },
          applyToAllPages: { type: 'boolean', description: 'True pour appliquer à toutes les pages.' },
        },
      },
    },
    {
      type: 'function' as const,
      name: 'translate_all_pages',
      description: 'Lance la traduction visuelle de toutes les pages du document actif vers la langue choisie.',
      parameters: {
        type: 'object',
        properties: {
          language: {
            type: 'string',
            enum: ['Anglais', 'Français', 'Espagnol', 'Allemand', 'Italien', 'Portugais', 'Arabe', 'Japonais'],
          },
        },
        required: ['language'],
      },
    },
    {
      type: 'function' as const,
      name: 'propose_retake',
      description:
        'Ouvre directement dans la discussion un aperçu caméra interactif permettant de refaire et réanalyser une page précise (ou le document entier) jugée floue, coupée, sombre ou illisible.',
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string', description: 'ID du document concerné (omise = document actif).' },
          pageNumber: { type: 'number', description: 'Numéro exact de la page à refaire (1-based).' },
          reason: { type: 'string', description: 'Explication concise de ce qui pose problème sur ce scan.' },
        },
        required: ['reason'],
      },
    },
    {
      type: 'function' as const,
      name: 'audit_quality',
      description:
        'Inspecte la lisibilité de toutes les pages du document actif ou de toute la galerie pour détecter les scans flous, vides ou douteux.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['current', 'gallery'], description: 'Périmètre de l’audit.' },
        },
        required: ['scope'],
      },
    },
    {
      type: 'function' as const,
      name: 'sort_gallery',
      description:
        'Réorganise tous les documents de la galerie dans un ordre précis selon le critère demandé (urgence, montant, date, qualité, importance, thème, ordre alphabétique…).',
      parameters: {
        type: 'object',
        properties: {
          orderedDocIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Liste ordonnée des IDs de documents de la galerie, du 1er au dernier.',
          },
          sortLabel: {
            type: 'string',
            description: 'Libellé court décrivant le critère de tri appliqué (ex: "Par urgence").',
          },
        },
        required: ['orderedDocIds', 'sortLabel'],
      },
    },
    {
      type: 'function' as const,
      name: 'move_document_position',
      description: 'Déplace un document précis de la galerie à une nouvelle position (1 = tout en haut / en premier).',
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string', description: 'ID du document à déplacer.' },
          targetPosition: { type: 'number', description: 'Position cible 1-based (ex: 1 pour mettre en premier).' },
        },
        required: ['docId', 'targetPosition'],
      },
    },
    {
      type: 'function' as const,
      name: 'open_document',
      description: 'Ouvre un autre document de la galerie dans la vue d’édition.',
      parameters: {
        type: 'object',
        properties: {
          docId: { type: 'string', description: 'ID exact du document à ouvrir.' },
        },
        required: ['docId'],
      },
    },
    {
      type: 'function' as const,
      name: 'batch_categorize',
      description: 'Classe et attribue des catégories cohérentes à plusieurs documents de la galerie en une fois.',
      parameters: {
        type: 'object',
        properties: {
          assignments: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                docId: { type: 'string' },
                category: { type: 'string' },
              },
              required: ['docId', 'category'],
            },
          },
        },
        required: ['assignments'],
      },
    },
    {
      type: 'function' as const,
      name: 'merge_document_pages',
      description: 'Fusionne les pages d’un autre document de la galerie à la fin du document actif.',
      parameters: {
        type: 'object',
        properties: {
          sourceDocId: { type: 'string', description: 'ID du document source à ajouter au document actif.' },
        },
        required: ['sourceDocId'],
      },
    },
    {
      type: 'function' as const,
      name: 'update_key_field',
      description: 'Ajoute ou met à jour une information clé (label + valeur) sur le document actif.',
      parameters: {
        type: 'object',
        properties: {
          label: { type: 'string', description: 'Nom du champ (ex: Montant, Échéance, Référence).' },
          value: { type: 'string', description: 'Valeur extraite ou corrigée.' },
        },
        required: ['label', 'value'],
      },
    },
    {
      type: 'function' as const,
      name: 'remove_tag',
      description: 'Retire un mot-clé (tag) existant du document actif.',
      parameters: {
        type: 'object',
        properties: {
          tag: { type: 'string' },
        },
        required: ['tag'],
      },
    },
    {
      type: 'function' as const,
      name: 'toggle_star',
      description: 'Marque ou retire un document comme favori / prioritaire.',
      parameters: {
        type: 'object',
        properties: {
          starred: { type: 'boolean' },
          docId: { type: 'string', description: 'ID optionnel (omise = document actif).' },
        },
        required: ['starred'],
      },
    },
    {
      type: 'function' as const,
      name: 'copy_structured_brief',
      description: 'Copie une fiche récapitulative structurée (titre, résumé, champs clés, actions) dans le presse-papiers.',
      parameters: {
        type: 'object',
        properties: {
          includeFullText: { type: 'boolean', description: 'True pour inclure le texte OCR complet.' },
        },
      },
    },
  ];

  app.post('/api/ai/chat', async (req: Request, res: Response) => {
    const {
      messages = [],
      documentContext = '',
      galleryContext = '',
      qualityContext = '',
      isGalleryMode = false,
    } = req.body ?? {};
    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: 'Question vide.' });
      return;
    }

    const cleanHistory = messages
      .slice(-12)
      .map((m: { role?: string; content?: string }) => ({
        role: m?.role === 'assistant' ? 'assistant' : 'user',
        content: String(m?.content || '').trim(),
      }))
      .filter((m: { content: string }) => m.content.length > 0);

    if (cleanHistory.length === 0) {
      res.status(400).json({ error: 'Question vide.' });
      return;
    }

    const { client: activeAi, model, hasKey } = getAiClientAndModel(req, 'gemini-3.5-flash-lite');
    const sys = [
      'Tu es l’assistant intelligent intégré de FolioScan. Tu réponds en français clair, naturel et précis (1 à 6 phrases), et tu exécutes DE VRAIES ACTIONS sur le document actif et sur l’ensemble de la galerie grâce aux outils fournis.',
      'Règles strictes : n’invente jamais de chiffre, date, nom ou contenu absent du contexte ; cite uniquement des éléments vérifiés. Si une action est demandée (ou évidente), appelle IMMÉDIATEMENT l’outil correspondant — tu peux enchaîner plusieurs appels d’outils en une seule réponse.',
      'Liens cliquables vers les documents : dès que tu parles ou recommandes un document existant de la galerie dans ta réponse écrite, cite son titre exact accompagné de son marqueur [[doc:ID_EXACT]] (ex: **Facture Atelier Luna** [[doc:doc-123]]) pour afficher automatiquement une carte cliquable vers ce document.',
      'Suppression & restauration : si l’utilisateur demande de supprimer un ou plusieurs documents, appelle immédiatement `delete_document` (avec `docId` ou `docIds`) et précise que la restauration reste possible pendant 1 minute.',
      'Lisibilité & reprise caméra : vérifie toujours le bloc "Diagnostic de lisibilité" ci-dessous. Si une page ou un document y est signalé illisible, vide, flou ou douteux (ou si l’utilisateur signale un problème de lisibilité/netteté), préviens clairement quel document / quelle page exacte pose problème ET appelle IMMÉDIATEMENT `propose_retake` pour ouvrir l’aperçu caméra de reprise directement dans la discussion !',
      isGalleryMode
        ? 'Mode Galerie globale actif : l’utilisateur s’adresse à toute sa bibliothèque. Utilise `sort_gallery`, `move_document_position`, `batch_categorize`, `delete_document`, `open_document`, `audit_quality`, `propose_retake` et `toggle_star`. Pour trier la galerie selon un critère (montants, échéances, urgence, dates, taille, qualité, catégories…), passe TOUS les `docId` concernés dans `orderedDocIds`.'
        : 'Capacités sur le document et la galerie : traduire (1 page ou toutes les pages), renommer, classer, retoucher N&B/pivoter, naviguer vers une page, réordonner ou supprimer des pages, supprimer le document actif ou d’autres documents (`delete_document`), fusionner un autre document, mettre à jour résumé/champs clés/tags/tâches/favoris, copier texte ou fiche Markdown, exporter PDF/image, enregistrer sur Drive, préparer un brouillon Gmail, auditer la lisibilité avec reprise caméra intégrée, et trier ou ouvrir des documents de la galerie.',
    ];
    if (typeof documentContext === 'string' && documentContext.trim()) {
      sys.push(`\n\nContenu et état du document actif :\n${documentContext.slice(0, 18000)}`);
    }
    if (typeof qualityContext === 'string' && qualityContext.trim()) {
      sys.push(`\n\nDiagnostic de lisibilité détecté :\n${qualityContext.slice(0, 6000)}`);
    }
    if (typeof galleryContext === 'string' && galleryContext.trim()) {
      sys.push(`\n\nVue d’ensemble de tous les documents de la galerie (avec IDs exacts) :\n${galleryContext.slice(0, 14000)}`);
    }

    let promptInput: string;
    if (cleanHistory.length === 1) {
      promptInput = cleanHistory[0].content;
    } else {
      const prior = cleanHistory.slice(0, -1);
      const last = cleanHistory[cleanHistory.length - 1];
      const transcript = prior
        .map((m: { role: string; content: string }) =>
          `${m.role === 'assistant' ? 'Assistant' : 'Utilisateur'} : ${m.content}`
        )
        .join('\n');
      promptInput = `Historique récent de la conversation :\n${transcript}\n\nNouvelle demande de l’utilisateur :\n${last.content}`;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    if (!res.writableEnded && !res.destroyed) {
      res.write(': connected\n\n');
    }

    const sendEvent = (payload: Record<string, unknown>) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    let clientClosed = false;
    let timedOut = false;
    const hardTimer = setTimeout(() => {
      timedOut = true;
      if (!clientClosed && !res.writableEnded) {
        sendEvent({
          type: 'error',
          code: 'TIMEOUT',
          error: 'La réponse a pris trop de temps. Réessayez.',
        });
        res.end();
      }
    }, 38_000);

    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        clearTimeout(hardTimer);
      }
    });

    try {
      if (!hasKey) {
        clearTimeout(hardTimer);
        sendEvent({
          type: 'error',
          code: 'MISSING_API_KEY',
          error: 'Clé API non configurée. Ajoutez votre clé Gemini dans votre profil.',
        });
        res.end();
        return;
      }

      let stream: any;
      let usedModel = model;
      const chatScope = serverScopeKey(getUserGeminiKey(req));
      const chatHasPersonalKey = Boolean(getUserGeminiKey(req));
      const chatRawModel = req.headers['x-user-gemini-model'];
      const chatRequestedModel = typeof chatRawModel === 'string' ? normalizeModelId(chatRawModel) : '';
      const chatMode: 'auto' | 'manual' =
        chatRequestedModel && scoreGeminiModel(chatRequestedModel) >= 0 ? 'manual' : 'auto';
      const chatModelsToTry = buildModelCascadeCandidates({
        task: 'chat',
        preferredModel: chatMode === 'manual' ? chatRequestedModel : undefined,
        mode: chatMode,
        liveModels: getCachedLiveModels(chatScope),
        cooldownMap: serverCooldowns.getActiveCooldowns(chatScope),
      });
      let lastChatKind: GeminiErrorKind = 'other';
      let lastChatMsg = 'Erreur IA temporaire.';
      for (const m of chatModelsToTry) {
        try {
          const genConfig = withSafeThinkingConfig(undefined, m, 'minimal');
          stream = await withTimeout(
            activeAi.interactions.create({
              model: m,
              system_instruction: sys.join(''),
              input: promptInput,
              tools: CHAT_ACTION_TOOLS,
              ...(genConfig ? { generation_config: genConfig } : {}),
              stream: true,
              store: false,
            } as any),
            22_000,
            'Connexion au modèle trop longue'
          );
          usedModel = m;
          serverCooldowns.clear(chatScope, m);
          break;
        } catch (err) {
          const classified = classifyGeminiError(err);
          lastChatKind = classified.kind;
          lastChatMsg = classified.message;
          if (classified.cooldownMs > 0) {
            serverCooldowns.markCooldown(chatScope, m, classified.cooldownMs);
          }
          if (classified.retryable) {
            continue;
          }
          throw new CascadeExhaustedError(
            lastChatKind,
            formatCascadeExhaustedMessage(lastChatKind, lastChatMsg, chatHasPersonalKey),
            chatHasPersonalKey
          );
        }
      }
      if (!stream) {
        throw new CascadeExhaustedError(
          lastChatKind,
          formatCascadeExhaustedMessage(lastChatKind, lastChatMsg, chatHasPersonalKey),
          chatHasPersonalKey
        );
      }

      let emittedChars = 0;
      const detectedCalls: Array<{ id?: string; name: string; arguments: Record<string, unknown> }> = [];
      const detectedCallIds = new Set<string>();
      const thoughtSteps = new Map<number, { type: 'thought'; signature?: string }>();
      const streamingCalls = new Map<
        number,
        { id?: string; name: string; argsBuffer: string; initialArgs?: Record<string, unknown>; flushed?: boolean }
      >();

      const flushStreamingCall = (idx: number) => {
        const entry = streamingCalls.get(idx);
        if (!entry || entry.flushed) return;
        entry.flushed = true;
        let parsedArgs: Record<string, unknown> = entry.initialArgs ? { ...entry.initialArgs } : {};
        const rawBuf = entry.argsBuffer.trim();
        if (rawBuf) {
          try {
            const obj = JSON.parse(rawBuf);
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
              parsedArgs = obj as Record<string, unknown>;
            }
          } catch {
            // Keep initialArgs fallback if JSON chunk was malformed
          }
        }
        const callKey = entry.id || `${idx}:${entry.name}:${JSON.stringify(parsedArgs)}`;
        if (detectedCallIds.has(callKey)) return;
        detectedCallIds.add(callKey);
        const finalizedCall = {
          id: entry.id || `call-${Date.now()}-${idx}`,
          name: entry.name,
          arguments: parsedArgs,
        };
        detectedCalls.push(finalizedCall);
        if (!clientClosed && !timedOut && !res.writableEnded) {
          sendEvent({
            type: 'action',
            callId: finalizedCall.id,
            name: finalizedCall.name,
            args: finalizedCall.arguments,
          });
        }
      };

      for await (const event of stream) {
        if (clientClosed || timedOut || res.writableEnded) break;
        const ev = event as {
          event_type?: string;
          index?: number;
          delta?: { type?: string; text?: string; arguments?: string; signature?: string };
          output_text?: string;
          step?: { type?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
          interaction?: { steps?: unknown[]; output_text?: string };
        };
        const stepIdx = typeof ev.index === 'number' ? ev.index : -1;

        if (ev.event_type === 'step.start' && stepIdx >= 0) {
          if (ev.step?.type === 'thought') {
            thoughtSteps.set(stepIdx, { type: 'thought' });
          } else if (ev.step?.type === 'function_call' && ev.step.name) {
            streamingCalls.set(stepIdx, {
              id: ev.step.id,
              name: ev.step.name,
              argsBuffer: '',
              initialArgs:
                ev.step.arguments && typeof ev.step.arguments === 'object'
                  ? ev.step.arguments
                  : undefined,
            });
          }
        } else if (ev.event_type === 'step.delta') {
          if (ev.delta?.type === 'text' && ev.delta.text) {
            emittedChars += ev.delta.text.length;
            sendEvent({ type: 'delta', text: ev.delta.text });
          } else if (ev.delta?.type === 'arguments_delta' && stepIdx >= 0 && ev.delta.arguments) {
            const entry = streamingCalls.get(stepIdx);
            if (entry) entry.argsBuffer += ev.delta.arguments;
          } else if (ev.delta?.type === 'thought_signature' && stepIdx >= 0 && ev.delta.signature) {
            const t = thoughtSteps.get(stepIdx) ?? { type: 'thought' as const };
            t.signature = ev.delta.signature;
            thoughtSteps.set(stepIdx, t);
          }
        } else if (ev.event_type === 'step.stop' && stepIdx >= 0) {
          if (streamingCalls.has(stepIdx)) {
            flushStreamingCall(stepIdx);
          }
        } else if (ev.event_type === 'interaction.completed') {
          // Flush any open streamed calls first
          for (const idx of streamingCalls.keys()) {
            flushStreamingCall(idx);
          }
          // Fallback in case a non-streamed completed event carries interaction.steps
          const steps = Array.isArray(ev.interaction?.steps) ? ev.interaction.steps : [];
          for (let i = 0; i < steps.length; i++) {
            const s = steps[i] as {
              type?: string;
              id?: string;
              name?: string;
              arguments?: Record<string, unknown>;
            };
            if (s?.type === 'function_call' && s.name) {
              const argsObj = s.arguments && typeof s.arguments === 'object' ? s.arguments : {};
              const callKey = s.id || `${i}:${s.name}:${JSON.stringify(argsObj)}`;
              if (!detectedCallIds.has(callKey)) {
                detectedCallIds.add(callKey);
                const finalizedCall = {
                  id: s.id || `call-${Date.now()}-${i}`,
                  name: s.name,
                  arguments: argsObj,
                };
                detectedCalls.push(finalizedCall);
                if (!clientClosed && !timedOut && !res.writableEnded) {
                  sendEvent({
                    type: 'action',
                    callId: finalizedCall.id,
                    name: finalizedCall.name,
                    args: finalizedCall.arguments,
                  });
                }
              }
            }
          }
          if (emittedChars === 0 && (ev.output_text || ev.interaction?.output_text)) {
            const text = ev.output_text || ev.interaction?.output_text || '';
            if (text) {
              emittedChars += text.length;
              sendEvent({ type: 'delta', text });
            }
          }
        }
      }

      // Safety flush in case stream closed cleanly without step.stop
      for (const idx of streamingCalls.keys()) {
        flushStreamingCall(idx);
      }

      // If the model executed actions without companion prose, run a crisp Turn 2 confirmation reply
      if (detectedCalls.length > 0 && emittedChars === 0 && !clientClosed && !timedOut && !res.writableEnded) {
        try {
          const orderedThoughtSteps = Array.from(thoughtSteps.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([, val]) => val);
          const callSteps = detectedCalls.map((call, idx) => ({
            type: 'function_call' as const,
            id: call.id || `call-${idx}`,
            name: call.name,
            arguments: call.arguments,
          }));
          const resultSteps = detectedCalls.map((call, idx) => ({
            type: 'function_result' as const,
            call_id: call.id || `call-${idx}`,
            name: call.name,
            result: JSON.stringify({ status: 'dispatched', action: call.name, args: call.arguments }),
          }));
          const followUpGenConfig = withSafeThinkingConfig(undefined, usedModel, 'minimal');
          const followUp = await withTimeout(
            activeAi.interactions.create({
              model: usedModel,
              system_instruction:
                'Confirme en 1 à 2 phrases naturelles et concises en français les actions que tu viens de déclencher sur le document.',
              input: [
                { type: 'user_input', content: [{ type: 'text', text: promptInput }] },
                ...(orderedThoughtSteps as []),
                ...(callSteps as []),
                ...(resultSteps as []),
              ],
              tools: CHAT_ACTION_TOOLS,
              ...(followUpGenConfig ? { generation_config: followUpGenConfig } : {}),
              stream: false,
              store: false,
            } as any),
            10_000,
            'Confirmation trop longue'
          );
          const reply = followUp.output_text?.trim();
          if (reply) {
            emittedChars += reply.length;
            sendEvent({ type: 'delta', text: reply });
          } else {
            const fallback =
              detectedCalls.length === 1
                ? 'C’est fait, l’action a été exécutée sur ce document.'
                : `C’est fait, ${detectedCalls.length} actions ont été exécutées sur ce document.`;
            emittedChars += fallback.length;
            sendEvent({ type: 'delta', text: fallback });
          }
        } catch {
          // Graceful fallback text when actions were already dispatched successfully
          const fallback =
            detectedCalls.length === 1
              ? 'C’est fait, l’action a été exécutée sur ce document.'
              : `C’est fait, ${detectedCalls.length} actions ont été exécutées sur ce document.`;
          emittedChars += fallback.length;
          sendEvent({ type: 'delta', text: fallback });
        }
      }

      clearTimeout(hardTimer);
      if (!clientClosed && !timedOut && !res.writableEnded) {
        if (emittedChars === 0 && detectedCalls.length === 0) {
          sendEvent({
            type: 'error',
            code: 'EMPTY_RESPONSE',
            error: 'Aucune réponse reçue pour cette question. Réessayez.',
          });
        } else {
          sendEvent({ type: 'done', model: usedModel, actionCount: detectedCalls.length });
        }
        res.end();
      }
    } catch (err) {
      clearTimeout(hardTimer);
      console.error('[/api/ai/chat] error:', err);
      if (!clientClosed && !timedOut && !res.writableEnded) {
        const formatted = formatGeminiError(err, hasKey);
        sendEvent({
          type: 'error',
          code: formatted.code,
          error: formatted.message,
        });
        res.end();
      }
    }
  });

  // 5. Semantic search across documents
  app.post('/api/ai/embed-search', async (req: Request, res: Response) => {
    const { query, documents = [] } = req.body ?? {};
    if (!query || typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: 'Requête vide.' });
      return;
    }
    if (!Array.isArray(documents) || documents.length === 0) {
      res.json({ results: [] });
      return;
    }

    const { client: activeAi, hasKey } = getAiClientAndModel(req, 'gemini-3.5-flash-lite');
    try {
      const texts = [
        query.trim(),
        ...documents.slice(0, 25).map((d: { title?: string; summary?: string; ocrText?: string; tags?: string[] }) =>
          `${d.title || ''}\n${d.summary || ''}\n${(d.tags || []).join(' ')}\n${(d.ocrText || '').slice(0, 1200)}`
        ),
      ];

      const embedRes = await activeAi.models.embedContent({
        model: 'gemini-embedding-2',
        contents: texts,
      });

      const embeddings = embedRes.embeddings ?? [];
      if (embeddings.length < 2 || !embeddings[0]?.values) {
        res.json({ results: [] });
        return;
      }

      const queryVec = embeddings[0].values;
      const ranked = documents
        .slice(0, 25)
        .map((doc: { id: string }, idx: number) => {
          const docVec = embeddings[idx + 1]?.values;
          const score = docVec ? cosineSimilarity(queryVec, docVec) : 0;
          return { id: doc.id, score: Math.round(score * 1000) / 1000 };
        })
        .sort((a, b) => b.score - a.score);

      res.json({ results: ranked });
    } catch (err) {
      const formatted = formatGeminiError(err, hasKey);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 6. Google Drive Proxy Routes (in-memory Bearer token from client)
  app.get('/api/workspace/drive/files', async (req: Request, res: Response) => {
    const token = getBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Connexion Google requise.' });
      return;
    }
    try {
      const url =
        'https://www.googleapis.com/drive/v3/files?pageSize=25&orderBy=modifiedTime%20desc&fields=files(id,name,mimeType,modifiedTime,size,webViewLink)&q=trashed%3Dfalse';
      const upstream = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await upstream.json();
      res.status(upstream.status).json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur Google Drive' });
    }
  });

  app.get('/api/workspace/drive/folders', async (req: Request, res: Response) => {
    const token = getBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Connexion Google requise.' });
      return;
    }
    try {
      const rawParent = typeof req.query.parentId === 'string' ? req.query.parentId.trim() : '';
      const safeParent = rawParent && /^[a-zA-Z0-9_-]{4,120}$/.test(rawParent) ? rawParent : 'root';
      const q = `mimeType='application/vnd.google-apps.folder' and '${safeParent}' in parents and trashed=false`;
      const url = `https://www.googleapis.com/drive/v3/files?pageSize=50&orderBy=name&fields=files(id,name)&q=${encodeURIComponent(q)}`;
      const upstream = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await upstream.json();
      res.status(upstream.status).json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur dossiers Google Drive' });
    }
  });

  app.post('/api/workspace/drive/upload', async (req: Request, res: Response) => {
    const token = getBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Connexion Google requise.' });
      return;
    }
    const { filename, mimeType = 'application/pdf', base64, folderId } = req.body ?? {};
    if (!filename || !base64 || typeof base64 !== 'string') {
      res.status(400).json({ error: 'Nom de fichier ou contenu manquant.' });
      return;
    }

    try {
      const boundary = `fs_drive_${Date.now().toString(16)}`;
      const safeFolder =
        typeof folderId === 'string' && /^[a-zA-Z0-9_-]{4,120}$/.test(folderId.trim())
          ? folderId.trim()
          : null;
      const metadata = JSON.stringify({
        name: String(filename).slice(0, 120),
        mimeType,
        ...(safeFolder ? { parents: [safeFolder] } : {}),
      });
      const fileBuf = Buffer.from(base64, 'base64');
      const preamble = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
        'utf8'
      );
      const closing = Buffer.from(`\r\n--${boundary}--`, 'utf8');
      const body = Buffer.concat([preamble, fileBuf, closing]);

      const upstream = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink,parents',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body,
        }
      );
      const data = await upstream.json();
      res.status(upstream.status).json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Échec de l’envoi vers Drive' });
    }
  });

  // 6b. Per-account FolioScan Google Drive Sync Folder (FolioScan/folioscan-sync.json)
  async function findFolioScanFolders(token: string): Promise<{ status: number; folders: Array<{ id: string; name: string }> }> {
    const q = `mimeType='application/vnd.google-apps.folder' and name='${FOLIOSCAN_DRIVE_FOLDER_NAME}' and trashed=false`;
    const url = `https://www.googleapis.com/drive/v3/files?pageSize=20&orderBy=modifiedTime desc&fields=files(id,name)&q=${encodeURIComponent(q)}`;
    const upstream = await fetch(url, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!upstream.ok) return { status: upstream.status, folders: [] };
    const data = (await upstream.json()) as { files?: Array<{ id: string; name: string }> };
    return { status: upstream.status, folders: Array.isArray(data.files) ? data.files : [] };
  }

  async function findSyncFilesInFolder(token: string, folderId: string): Promise<string[]> {
    const q = `'${folderId}' in parents and name='${FOLIOSCAN_SYNC_FILENAME}' and trashed=false`;
    const url = `https://www.googleapis.com/drive/v3/files?pageSize=10&orderBy=modifiedTime desc&fields=files(id,name)&q=${encodeURIComponent(q)}`;
    const upstream = await fetch(url, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!upstream.ok) return [];
    const data = (await upstream.json()) as { files?: Array<{ id: string }> };
    return Array.isArray(data.files) ? data.files.map((f) => f.id).filter(Boolean) : [];
  }

  app.get('/api/workspace/drive/sync', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const token = getBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Connexion Google requise.' });
      return;
    }
    try {
      const { status, folders } = await findFolioScanFolders(token);
      if (status === 401) {
        res.status(401).json({ error: 'Session Google expirée.' });
        return;
      }
      if (folders.length === 0) {
        res.json({ payload: null });
        return;
      }
      const collected: CloudSyncPayload[] = [];
      for (const folder of folders.slice(0, 5)) {
        const fileIds = await findSyncFilesInFolder(token, folder.id);
        for (const fileId of fileIds.slice(0, 3)) {
          const dl = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
            cache: 'no-store',
            headers: { Authorization: `Bearer ${token}` },
          });
          if (dl.status === 401) {
            res.status(401).json({ error: 'Session Google expirée.' });
            return;
          }
          if (!dl.ok) continue;
          const parsed = (await dl.json().catch(() => null)) as CloudSyncPayload | null;
          if (parsed && Array.isArray(parsed.documents)) {
            collected.push(parsed);
          }
        }
      }
      const payload = mergeCloudPayloads(collected);
      res.json({ payload });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur de lecture Drive Sync' });
    }
  });

  app.put('/api/workspace/drive/sync', async (req: Request, res: Response) => {
    const token = getBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Connexion Google requise.' });
      return;
    }
    if (!req.body || typeof req.body !== 'object') {
      res.status(400).json({ error: 'Données de synchronisation invalides.' });
      return;
    }
    try {
      const { status, folders } = await findFolioScanFolders(token);
      if (status === 401) {
        res.status(401).json({ error: 'Session Google expirée.' });
        return;
      }
      let folderId = folders[0]?.id;
      if (!folderId) {
        const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id,name', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: FOLIOSCAN_DRIVE_FOLDER_NAME,
            mimeType: 'application/vnd.google-apps.folder',
          }),
        });
        if (createRes.status === 401) {
          res.status(401).json({ error: 'Session Google expirée.' });
          return;
        }
        const created = (await createRes.json()) as { id?: string; error?: { message?: string } };
        if (!createRes.ok || !created.id) {
          res.status(createRes.status).json({ error: created.error?.message || 'Impossible de créer le dossier FolioScan.' });
          return;
        }
        folderId = created.id;
      }

      const existingFileIds = await findSyncFilesInFolder(token, folderId);
      const existingFileId = existingFileIds[0] ?? null;
      const safeBody = fitPayloadWithinSyncLimit(req.body as CloudSyncPayload);
      const boundary = `fs_sync_${Date.now().toString(16)}`;
      const metadata = JSON.stringify(
        existingFileId
          ? { name: FOLIOSCAN_SYNC_FILENAME, mimeType: 'application/json' }
          : { name: FOLIOSCAN_SYNC_FILENAME, mimeType: 'application/json', parents: [folderId] }
      );
      const jsonStr = JSON.stringify(safeBody);
      const preamble = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`,
        'utf8'
      );
      const contentBuf = Buffer.from(jsonStr, 'utf8');
      const closing = Buffer.from(`\r\n--${boundary}--`, 'utf8');
      const body = Buffer.concat([preamble, contentBuf, closing]);

      const uploadUrl = existingFileId
        ? `https://www.googleapis.com/upload/drive/v3/files/${existingFileId}?uploadType=multipart`
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

      const upstream = await fetch(uploadUrl, {
        method: existingFileId ? 'PATCH' : 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body,
      });
      const data = await upstream.json();
      if (upstream.ok) {
        try {
          const dupFileIds: string[] = [...existingFileIds.slice(1)];
          for (const extraFolder of folders.slice(1)) {
            const extraSyncIds = await findSyncFilesInFolder(token, extraFolder.id);
            dupFileIds.push(...extraSyncIds);
          }
          for (const dupId of dupFileIds) {
            await fetch(`https://www.googleapis.com/drive/v3/files/${dupId}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            }).catch(() => undefined);
          }
        } catch {
          // Non-critical cleanup; primary upload succeeded
        }
      }
      res.status(upstream.status).json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur écriture Drive Sync' });
    }
  });

  app.delete('/api/workspace/drive/sync', async (req: Request, res: Response) => {
    const token = getBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Connexion Google requise.' });
      return;
    }
    try {
      const { status, folders } = await findFolioScanFolders(token);
      if (status === 401) {
        res.status(401).json({ error: 'Session Google expirée.' });
        return;
      }
      let deletedCount = 0;
      for (const folder of folders) {
        const q = `'${folder.id}' in parents and trashed=false`;
        const listRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?pageSize=100&fields=files(id)&q=${encodeURIComponent(q)}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (listRes.ok) {
          const listData = (await listRes.json()) as { files?: Array<{ id: string }> };
          for (const child of listData.files ?? []) {
            const delChild = await fetch(`https://www.googleapis.com/drive/v3/files/${child.id}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            });
            if (delChild.ok) deletedCount++;
          }
        }
        const delFolder = await fetch(`https://www.googleapis.com/drive/v3/files/${folder.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (delFolder.status === 401) {
          res.status(401).json({ error: 'Session Google expirée.' });
          return;
        }
        if (delFolder.ok) deletedCount++;
      }
      res.json({ deletedCount });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur suppression dossier FolioScan' });
    }
  });

  // 7. Gmail Proxy Routes
  app.post('/api/workspace/gmail/send', async (req: Request, res: Response) => {
    const token = getBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Connexion Google requise.' });
      return;
    }
    const {
      to,
      subject,
      body,
      attachmentBase64,
      attachmentFilename,
      attachmentMimeType,
      attachments,
    } = req.body ?? {};
    if (!to || typeof to !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to.trim())) {
      res.status(400).json({ error: 'Adresse e-mail destinataire invalide.' });
      return;
    }
    if (!subject || typeof subject !== 'string') {
      res.status(400).json({ error: 'Objet de l’e-mail requis.' });
      return;
    }

    try {
      const rawMime = buildRawMimeEmail({
        to: to.trim(),
        subject: subject.trim(),
        body: String(body || ''),
        attachmentBase64: typeof attachmentBase64 === 'string' ? attachmentBase64 : undefined,
        attachmentFilename: typeof attachmentFilename === 'string' ? attachmentFilename : undefined,
        attachmentMimeType: typeof attachmentMimeType === 'string' ? attachmentMimeType : 'application/pdf',
        attachments: Array.isArray(attachments) ? attachments : undefined,
      });

      const upstream = await fetch(
        'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'message/rfc822',
          },
          body: Buffer.from(rawMime, 'utf8'),
        }
      );
      const data = await upstream.json();
      res.status(upstream.status).json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur d’envoi Gmail' });
    }
  });

  app.post('/api/workspace/gmail/draft', async (req: Request, res: Response) => {
    const token = getBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'Connexion Google requise.' });
      return;
    }
    const {
      to,
      subject,
      body,
      userEmail,
      attachmentBase64,
      attachmentFilename,
      attachmentMimeType,
      attachments,
    } = req.body ?? {};
    try {
      const rawMime = buildRawMimeEmail({
        to: typeof to === 'string' ? to.trim() : '',
        subject: typeof subject === 'string' && subject.trim() ? subject.trim() : 'Document FolioScan',
        body: String(body || ''),
        attachmentBase64: typeof attachmentBase64 === 'string' ? attachmentBase64 : undefined,
        attachmentFilename: typeof attachmentFilename === 'string' ? attachmentFilename : undefined,
        attachmentMimeType: typeof attachmentMimeType === 'string' ? attachmentMimeType : 'application/pdf',
        attachments: Array.isArray(attachments) ? attachments : undefined,
      });

      // Use Gmail's media upload endpoint (supports raw RFC 2822 attachments up to 35 MB reliably)
      const upstream = await fetch(
        'https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts?uploadType=media',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'message/rfc822',
          },
          body: Buffer.from(rawMime, 'utf8'),
        }
      );
      const data = await upstream.json();
      if (!upstream.ok) {
        res.status(upstream.status).json(data);
        return;
      }

      const messageId = typeof data?.message?.id === 'string' ? data.message.id : '';
      const openUrl = buildGmailDraftOpenUrl(
        messageId,
        typeof userEmail === 'string' ? userEmail : ''
      );

      res.status(200).json({ ...data, messageId, openUrl });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur de création du brouillon Gmail' });
    }
  });

  // Static / Vite middleware
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = http.createServer(app);
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`FolioScan server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start FolioScan server:', err);
  process.exit(1);
});
