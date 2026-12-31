import {
  DEFAULT_AUTO_MODEL,
  filterValidGeminiModels,
  loadLocalAiPreferences,
  pickBestAvailableModel,
  type GeminiModelInfo,
} from './aiSettings';
import {
  buildModelCascadeCandidates,
  classifyGeminiError,
  extractJsonObject,
  extractJsonObjectOrRecoverBlocks,
  formatCascadeExhaustedMessage,
  ModelCooldownTracker,
  type AiTaskKind,
  type GeminiErrorKind,
} from './aiCascade';
import { cosineSimilarity, normalizeCategoryTag, stripBoldMarkers } from './scannerMath';
import { assessOcrCoverage, pickRicherOcrResult, sanitizeOcrBlocks } from './ocrCoverage';
import {
  buildAssistantSystemPrompt,
  CHAT_ACTION_TOOLS,
  toGeminiRestFunctionDeclarations,
} from './chatTools';

let cachedLiveModels: GeminiModelInfo[] | null = null;
const clientCooldowns = new ModelCooldownTracker();

function isJsonResponse(res: Response): boolean {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('application/json');
}

function buildAiHeaders(): Record<string, string> {
  const prefs = loadLocalAiPreferences();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (prefs.apiKey) {
    headers['x-user-gemini-key'] = prefs.apiKey;
  }
  // Only pin a specific model when the user explicitly chose manual mode.
  // In auto mode, let the server's task-aware cascade & cooldown tracker choose.
  if (prefs.modelMode === 'manual' && prefs.selectedModel) {
    headers['x-user-gemini-model'] = prefs.selectedModel;
  }
  return headers;
}

function clientScopeKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  return trimmed.length > 10 ? `user:${trimmed.slice(-10)}` : 'user:default';
}

export async function fetchAvailableGeminiModels(apiKeyOverride?: string): Promise<{
  models: GeminiModelInfo[];
  bestModel: string;
  source: 'server' | 'user-key' | 'fallback';
  error?: string;
}> {
  const prefs = loadLocalAiPreferences();
  const effectiveKey = (apiKeyOverride ?? prefs.apiKey).trim();

  // If user passed an explicit key or we want live key verification, try backend first unless static
  try {
    const res = await fetch('/api/ai/models', {
      headers: effectiveKey ? { 'x-user-gemini-key': effectiveKey } : undefined,
    });
    const jsonOk = isJsonResponse(res);
    if (res.ok && jsonOk) {
      const data = (await res.json()) as {
        models?: GeminiModelInfo[];
        bestModel?: string;
        source?: 'server' | 'user-key' | 'fallback';
      };
      const models = Array.isArray(data.models) ? data.models : [];
      if (models.length > 0) {
        cachedLiveModels = models;
      }
      return {
        models,
        bestModel:
          data.bestModel || pickBestAvailableModel(models, prefs.selectedModel, prefs.modelMode),
        source: data.source || (effectiveKey ? 'user-key' : 'server'),
      };
    }
    if (res.status !== 404 && res.status !== 405 && jsonOk && !effectiveKey) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      return {
        models: [],
        bestModel: DEFAULT_AUTO_MODEL,
        source: 'fallback',
        error: errData.error || 'Impossible de lister les modèles Gemini.',
      };
    }
  } catch {
    // Fall through to direct Gemini REST call if user key is present
  }

  if (!effectiveKey) {
    return {
      models: [],
      bestModel: DEFAULT_AUTO_MODEL,
      source: 'fallback',
      error: 'Ajoutez votre clé API Gemini pour détecter les modèles disponibles.',
    };
  }

  const upstream = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(effectiveKey)}&pageSize=60`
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
    return {
      models: [],
      bestModel: DEFAULT_AUTO_MODEL,
      source: 'user-key',
      error: data.error?.message || 'Clé API Gemini refusée.',
    };
  }

  const models = filterValidGeminiModels(data.models || []);
  cachedLiveModels = models;
  return {
    models,
    bestModel: pickBestAvailableModel(models, prefs.selectedModel, prefs.modelMode),
    source: 'user-key',
  };
}

async function resolveBrowserDirectModel(): Promise<string> {
  const prefs = loadLocalAiPreferences();
  if (prefs.modelMode === 'manual' && prefs.selectedModel) {
    return prefs.selectedModel;
  }
  if (!cachedLiveModels && prefs.apiKey) {
    const res = await fetchAvailableGeminiModels(prefs.apiKey).catch(() => null);
    if (res && res.models.length > 0) {
      return res.bestModel;
    }
  }
  if (cachedLiveModels && cachedLiveModels.length > 0) {
    return pickBestAvailableModel(cachedLiveModels, prefs.selectedModel, prefs.modelMode);
  }
  return DEFAULT_AUTO_MODEL;
}

async function callDirectGeminiJson(
  apiKey: string,
  primaryModel: string,
  task: AiTaskKind,
  mode: 'auto' | 'manual',
  body: Record<string, unknown>,
  signal?: AbortSignal,
  options?: { timeoutMs?: number; recoverTruncatedBlocks?: boolean }
): Promise<{ parsed: Record<string, unknown>; model: string }> {
  const scope = clientScopeKey(apiKey);
  const candidates = buildModelCascadeCandidates({
    task,
    preferredModel: mode === 'manual' ? primaryModel : undefined,
    mode,
    liveModels: cachedLiveModels?.map((m) => m.id) || [],
    cooldownMap: clientCooldowns.getActiveCooldowns(scope),
  });

  let lastKind: GeminiErrorKind = 'other';
  let lastMessage = 'Erreur API Gemini.';
  const timeoutMs = options?.timeoutMs ?? (task === 'ocr' ? 50_000 : 35_000);

  for (const m of candidates) {
    const attemptController = new AbortController();
    const timeoutId = window.setTimeout(() => attemptController.abort(), timeoutMs);
    const onParentAbort = () => attemptController.abort();
    if (signal) {
      if (signal.aborted) {
        window.clearTimeout(timeoutId);
        throw signal.reason || new Error('Requête annulée.');
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: attemptController.signal,
          body: JSON.stringify(body),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              functionCall?: { name: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
        error?: { message?: string; status?: string };
      };
      if (!res.ok) {
        const msg = data.error?.message || `HTTP ${res.status}`;
        const classified = classifyGeminiError(msg, res.status);
        lastKind = classified.kind;
        lastMessage = classified.message;
        if (classified.cooldownMs > 0) {
          clientCooldowns.markCooldown(scope, m, classified.cooldownMs);
        }
        if (classified.retryable) {
          continue;
        }
        throw new Error(formatCascadeExhaustedMessage(lastKind, lastMessage, true));
      }
      const parts = data.candidates?.[0]?.content?.parts || [];
      const rawText = parts.map((p) => p.text || '').join('');
      const parsed = options?.recoverTruncatedBlocks
        ? extractJsonObjectOrRecoverBlocks(rawText)
        : (JSON.parse(extractJsonObject(rawText)) as Record<string, unknown>);
      clientCooldowns.clear(scope, m);
      return { parsed, model: m };
    } catch (err) {
      if (signal?.aborted) throw err;
      const classified = classifyGeminiError(err);
      lastKind = classified.kind;
      lastMessage = classified.message;
      if (classified.cooldownMs > 0) {
        clientCooldowns.markCooldown(scope, m, classified.cooldownMs);
      }
      if (classified.retryable) {
        continue;
      }
      throw new Error(formatCascadeExhaustedMessage(lastKind, lastMessage, true));
    } finally {
      window.clearTimeout(timeoutId);
      if (signal) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  throw new Error(formatCascadeExhaustedMessage(lastKind, lastMessage, true));
}

async function directFallbackAiPost(
  endpoint: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const prefs = loadLocalAiPreferences();
  if (!prefs.apiKey) {
    throw new Error(
      'Mode statique actif : ajoutez votre clé API Gemini dans votre menu profil en haut à droite.'
    );
  }
  const model = await resolveBrowserDirectModel();

  if (endpoint === 'ocr-layout') {
    const {
      imageBase64,
      mimeType = 'image/jpeg',
      existingCategories = [],
      galleryContext = [],
      focusRegionOnly = false,
      handwritingMode = false,
    } = payload as {
      imageBase64: string;
      mimeType?: string;
      existingCategories?: string[];
      galleryContext?: Array<{ id?: string; title?: string; category?: string; summary?: string }>;
      focusRegionOnly?: boolean;
      handwritingMode?: boolean;
    };
    const knownTags = !focusRegionOnly && Array.isArray(existingCategories)
      ? existingCategories.filter((c) => typeof c === 'string' && c !== 'Tous' && c !== 'Autre').slice(0, 25)
      : [];
    const peerOthers = !focusRegionOnly && Array.isArray(galleryContext)
      ? galleryContext
          .filter((d) => d && typeof d.id === 'string' && normalizeCategoryTag(d.category) === 'Autre')
          .slice(0, 16)
      : [];
    const categoryHint = focusRegionOnly
      ? 'Réponds exactement "Autre".'
      : [
          'Catégories françaises précises recommandées : Factures, Reçus, Contrats, Santé, Identité, Notes, Courriers, Banque, Impôts, Logement, Formulaires (UNIQUEMENT pour un vrai formulaire administratif à remplir — ne mets jamais une facture, note ou lettre dans "Formulaires"), ou "Autre".',
          knownTags.length > 0
            ? `Catégories déjà existantes : ${knownTags.join(', ')}. Réutilise EXACTEMENT l'une d'elles uniquement si le type correspond vraiment.`
            : '',
        ]
          .filter(Boolean)
          .join(' ');

    const runDirectOcr = (recoveryHint?: string) =>
      callDirectGeminiJson(
        prefs.apiKey,
        model,
        'ocr',
        prefs.modelMode,
        {
          systemInstruction: {
            parts: [
              {
                text: 'Tu es un moteur OCR géométrique, multilingue (latin, CJK/chinois/japonais/coréen, arabe) et manuscrit EXHAUSTIF haute précision. Ne saute AUCUNE ligne visible — imprimée, tableau à cases OU manuscrite au stylo/crayon (même cursive, difficile, penchée, pâle, en marge, en-tête, tableau, badge, tampon, pied de page ou deuxième colonne). Pour l’écriture manuscrite difficile, déchiffre chaque mot lettre par lettre grâce aux traits du stylo et au contexte sans inventer. Pour les tableaux/formulaires CJK denses, extrais chaque cellule individuellement sans jamais fusionner deux colonnes. STRICTEMENT 1 ligne ou cellule = 1 entrée dans "blocks". Chaque ligne doit apparaître à la fois dans "ocrText" et "blocks" (1 pour 1). Retourne strictement un objet JSON valide.',
              },
            ],
          },
          contents: [
            {
              role: 'user',
              parts: [
                { inlineData: { mimeType, data: imageBase64 } },
                {
                  text: [
                    focusRegionOnly
                      ? 'Zoom haute netteté sur une zone précise d’un document : extrais TOUTES les lignes lisibles (imprimées, CJK/asiatiques ET manuscrites) avec STRICTEMENT 1 boîte [ymin,xmin,ymax,xmax] serrée sur 0..1000 par ligne visuelle.'
                      : 'Analyse intégralement ce document du haut jusqu’en bas et toutes colonnes visibles (imprimé, tableaux CJK ET manuscrit) sans oublier aucune ligne.',
                    handwritingMode
                      ? 'MODE MANUSCRIT & FORMULAIRE DENSE ACTIF : inspecte soigneusement chaque trait de stylo (bleu, noir, gris, crayon) et chaque petite case/caractère dans tout le cadre.'
                      : '',
                    recoveryHint || '',
                    `Retourne un JSON avec: title (titre concis en français), category (${categoryHint}; sinon "Autre"), promotedDocIds (ids parmi ${JSON.stringify(peerOthers)} à regrouper, sinon []), language, summary (2 phrases max), ocrText (transcription intégrale fidèle ligne par ligne), blocks (liste EXHAUSTIVE STRICTEMENT 1 ligne visuelle par entrée { text, box: [ymin,xmin,ymax,xmax] 0..1000, bold, italic, underline, fontStyle: "sans"|"serif"|"mono", weight, align, angleDeg }), keyFields ([{label,value}]), actionItems ([string]), tags ([string]).`,
                  ]
                    .filter(Boolean)
                    .join('\n\n'),
                },
              ],
            },
          ],
          generationConfig: { responseMimeType: 'application/json', temperature: 0 },
        },
        signal,
        { timeoutMs: handwritingMode ? 55_000 : 45_000, recoverTruncatedBlocks: true }
      );

    const parseDirect = (parsed: Record<string, unknown>) => {
      const blocks = sanitizeOcrBlocks(Array.isArray(parsed.blocks) ? parsed.blocks : []);
      const parsedOcrText = stripBoldMarkers(String(parsed.ocrText || '').trim());
      const ocrText =
        parsedOcrText ||
        blocks
          .map((b) => b.text)
          .filter(Boolean)
          .join('\n');
      return { parsed, blocks, ocrText };
    };

    const first = await runDirectOcr();
    let usedModel = first.model;
    let best = parseDirect(first.parsed);
    const cov = assessOcrCoverage(best.blocks, best.ocrText);

    if (!focusRegionOnly && cov.shouldRetryStronger && prefs.modelMode === 'auto') {
      try {
        const retry = await runDirectOcr(
          cov.reason === 'missing_blocks'
            ? `ATTENTION : passe précédente sans bloc localisé malgré ${cov.ocrWordCount} mots. Remplis "blocks" pour CHAQUE ligne.`
            : `ATTENTION : passe précédente incomplète (${cov.blockCount} blocs, ${Math.round(cov.coverageRatio * 100)}% couverts). Extrais 100% des lignes visibles du haut en bas.`
        );
        const second = parseDirect(retry.parsed);
        const merged = pickRicherOcrResult(best, second);
        if (merged !== best) {
          best = merged;
          usedModel = retry.model;
        }
      } catch {
        // Keep first result if recovery fails
      }
    }

    const { parsed, blocks, ocrText } = best;

    return {
      result: {
        title: String(parsed.title || 'Document scanné'),
        category: normalizeCategoryTag(parsed.category),
        promotedDocIds: Array.isArray(parsed.promotedDocIds) ? parsed.promotedDocIds : [],
        language: String(parsed.language || 'Français'),
        summary: String(parsed.summary || ''),
        ocrText,
        blocks,
        keyFields: Array.isArray(parsed.keyFields) ? parsed.keyFields.slice(0, 6) : [],
        actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems.slice(0, 5) : [],
        tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 5) : [],
      },
      model: usedModel,
    };
  }

  if (endpoint === 'translate-blocks') {
    const { blocks = [], targetLanguage = 'Français' } = payload as {
      blocks: Array<{ text?: string; formattedText?: string; box: number[]; bold?: boolean; italic?: boolean; underline?: boolean; fontStyle?: string; weight?: string; align?: string; angleDeg?: number }>;
      targetLanguage: string;
    };
    const { parsed, model: usedModel } = await callDirectGeminiJson(
      prefs.apiKey,
      model,
      'translate',
      prefs.modelMode,
      {
        systemInstruction: {
          parts: [
            {
              text: `Traduis STRICTEMENT chaque élément vers "${targetLanguage}" en gardant son propre index sans jamais mélanger deux lignes, longueur compacte et marqueurs **...** sur les mots en gras. Si un élément est déjà en "${targetLanguage}", conserve-le tel quel. Retourne strictement JSON {"items":[{"index":number,"text":string}]}.`,
            },
          ],
        },
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: JSON.stringify(
                  blocks.map((b, index) => ({
                    index,
                    text: b.formattedText || b.text || '',
                    ...(b.bold ? { bold: true } : {}),
                  }))
                ),
              },
            ],
          },
        ],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
      },
      signal
    );
    const items = Array.isArray(parsed.items) ? (parsed.items as Array<{ index?: number; text?: string }>) : [];
    const byIdx = new Map<number, string>();
    for (const it of items) {
      if (typeof it?.index === 'number' && typeof it?.text === 'string') {
        byIdx.set(it.index, it.text);
      }
    }
    const translatedBlocks = blocks.map((b, idx) => {
      const rawOut = byIdx.get(idx) || b.formattedText || b.text || '';
      const cleanOut = stripBoldMarkers(rawOut);
      return {
        ...b,
        text: cleanOut,
        ...(rawOut !== cleanOut ? { formattedText: rawOut } : {}),
      };
    });
    return {
      translatedBlocks,
      translatedText: translatedBlocks.map((b) => b.text).join('\n'),
      targetLanguage,
      model: usedModel,
    };
  }

  if (endpoint === 'analyze-doc') {
    const { fileBase64, mimeType, fileName } = payload as {
      fileBase64: string;
      mimeType: string;
      fileName?: string;
    };
    const { parsed, model: usedModel } = await callDirectGeminiJson(
      prefs.apiKey,
      model,
      'analysis',
      prefs.modelMode,
      {
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType, data: fileBase64 } },
              {
                text: `Analyse ce document (${fileName || 'document'}). Retourne strictement JSON: { title, category, promotedDocIds: [], language, summary, ocrText, keyFields: [{label,value}], actionItems: [string], tags: [string] }.`,
              },
            ],
          },
        ],
        generationConfig: { responseMimeType: 'application/json' },
      },
      signal
    );
    return {
      result: {
        ...parsed,
        category: normalizeCategoryTag(parsed.category),
        promotedDocIds: [],
      },
      model: usedModel,
    };
  }

  if (endpoint === 'recluster-categories') {
    const { documents = [] } = payload as {
      documents?: Array<{ id: string; title?: string; category?: string; summary?: string; tags?: string[] }>;
    };
    const existingTags = Array.from(
      new Set(
        documents
          .map((d) => normalizeCategoryTag(d.category))
          .filter((c) => c !== 'Autre')
      )
    );
    const others = documents
      .filter((d) => d && typeof d.id === 'string' && normalizeCategoryTag(d.category) === 'Autre')
      .slice(0, 24);
    if (others.length === 0) return { assignments: [] };
    const { parsed } = await callDirectGeminiJson(
      prefs.apiKey,
      model,
      'recluster',
      prefs.modelMode,
      {
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Regroupe uniquement les documents partageant réellement le même domaine précis (Factures, Reçus, Contrats, Santé, Notes, Courriers, etc.). Interdis absolument d'utiliser "Formulaires", "Documents" ou "Scans" comme fourre-tout pour des documents différents. Catégories existantes : ${JSON.stringify(existingTags)}. Retourne JSON {"groups":[{"category":string,"docIds":[string]}]}. Documents: ${JSON.stringify(others)}`,
              },
            ],
          },
        ],
        generationConfig: { responseMimeType: 'application/json' },
      },
      signal
    );
    const groups = Array.isArray(parsed.groups)
      ? (parsed.groups as Array<{ category?: unknown; docIds?: unknown }>)
      : [];
    const validIds = new Set(others.map((o) => o.id));
    const existingSet = new Set(existingTags);
    const assignments: Array<{ category: string; docIds: string[] }> = [];
    for (const g of groups) {
      const cat = normalizeCategoryTag(g?.category);
      if (cat === 'Autre') continue;
      const ids = Array.isArray(g?.docIds)
        ? g.docIds.filter((id): id is string => typeof id === 'string' && validIds.has(id))
        : [];
      if (cat.toLowerCase() === 'formulaires' && ids.length < 2) continue;
      if (ids.length >= 2 || (ids.length === 1 && existingSet.has(cat) && cat.toLowerCase() !== 'formulaires')) {
        assignments.push({ category: cat, docIds: ids });
      }
    }
    return { assignments };
  }

  if (endpoint === 'embed-search') {
    const { query, documents = [] } = payload as {
      query: string;
      documents: Array<{ id: string; title?: string; summary?: string; ocrText?: string; tags?: string[] }>;
    };
    const texts = [
      query.trim(),
      ...documents.slice(0, 25).map(
        (d) => `${d.title || ''}\n${d.summary || ''}\n${(d.tags || []).join(' ')}\n${(d.ocrText || '').slice(0, 1200)}`
      ),
    ];
    const embedRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents?key=${encodeURIComponent(prefs.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          requests: texts.map((t) => ({
            model: 'models/gemini-embedding-2',
            content: { parts: [{ text: t }] },
          })),
        }),
      }
    );
    if (!embedRes.ok) return { results: [] };
    const embedData = (await embedRes.json()) as { embeddings?: Array<{ values?: number[] }> };
    const embeddings = embedData.embeddings || [];
    if (embeddings.length < 2 || !embeddings[0]?.values) return { results: [] };
    const queryVec = embeddings[0].values;
    const ranked = documents
      .slice(0, 25)
      .map((doc, idx) => {
        const docVec = embeddings[idx + 1]?.values;
        return {
          id: doc.id,
          score: docVec ? Math.round(cosineSimilarity(queryVec, docVec) * 1000) / 1000 : 0,
        };
      })
      .sort((a, b) => b.score - a.score);
    return { results: ranked };
  }

  throw new Error('Action IA indisponible hors serveur.');
}

export async function postAiJson<T = Record<string, unknown>>(
  endpoint: 'ocr-layout' | 'translate-blocks' | 'analyze-doc' | 'recluster-categories' | 'embed-search',
  payload: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  try {
    const res = await fetch(`/api/ai/${endpoint}`, {
      method: 'POST',
      headers: buildAiHeaders(),
      signal,
      body: JSON.stringify(payload),
    });
    if (res.status !== 404 && res.status !== 405 && isJsonResponse(res)) {
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Erreur lors de la requête IA.');
      }
      return data as T;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    if (
      err instanceof Error &&
      !(err instanceof TypeError) &&
      !(err instanceof SyntaxError) &&
      !err.message.includes('Failed to fetch')
    ) {
      throw err;
    }
  }

  return (await directFallbackAiPost(endpoint, payload, signal)) as T;
}

export async function postAiChatStream(
  payload: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Response> {
  try {
    const res = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: buildAiHeaders(),
      signal,
      body: JSON.stringify(payload),
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (
      res.status !== 404 &&
      res.status !== 405 &&
      !ct.includes('text/html') &&
      (ct.includes('text/event-stream') || ct.includes('application/json'))
    ) {
      return res;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  // Static GitHub Pages fallback using the user's configured Gemini API key
  const prefs = loadLocalAiPreferences();
  if (!prefs.apiKey) {
    return new Response(
      JSON.stringify({
        error:
          'Mode statique actif : ajoutez votre clé API Gemini dans votre menu profil en haut à droite.',
      }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const model = await resolveBrowserDirectModel();
  const {
    messages = [],
    documentContext = '',
    galleryContext = '',
    qualityContext = '',
    recentDeletionContext = '',
    isGalleryMode = false,
  } = payload as {
    messages: Array<{ role: string; content: string }>;
    documentContext?: string;
    galleryContext?: string;
    qualityContext?: string;
    recentDeletionContext?: string;
    isGalleryMode?: boolean;
  };

  const systemText = buildAssistantSystemPrompt({
    isGalleryMode: Boolean(isGalleryMode),
    documentContext: typeof documentContext === 'string' ? documentContext : '',
    galleryContext: typeof galleryContext === 'string' ? galleryContext : '',
    qualityContext: typeof qualityContext === 'string' ? qualityContext : '',
    recentDeletionContext: typeof recentDeletionContext === 'string' ? recentDeletionContext : '',
    maxDocChars: 14000,
    maxGalleryChars: 10000,
    maxQualityChars: 5000,
  });

  const restTools = [{ functionDeclarations: toGeminiRestFunctionDeclarations(CHAT_ACTION_TOOLS) }];
  const baseContents = messages.slice(-12).map((msg) => ({
    role: msg.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: msg.content }],
  }));

  const scope = clientScopeKey(prefs.apiKey);
  const candidates = buildModelCascadeCandidates({
    task: 'chat',
    preferredModel: prefs.modelMode === 'manual' ? model : undefined,
    mode: prefs.modelMode,
    liveModels: cachedLiveModels?.map((m) => m.id) || [],
    cooldownMap: clientCooldowns.getActiveCooldowns(scope),
  });
  let lastKind: GeminiErrorKind = 'other';
  let lastStatus = 500;
  let lastMessage = 'Erreur API Gemini.';

  for (const m of candidates) {
    const attemptController = new AbortController();
    const timeoutId = window.setTimeout(() => attemptController.abort(), 35_000);
    const onParentAbort = () => attemptController.abort();
    if (signal) {
      if (signal.aborted) {
        window.clearTimeout(timeoutId);
        throw signal.reason || new Error('Requête annulée.');
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const endpointUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(prefs.apiKey)}`;
      const upstream = await fetch(endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: attemptController.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemText }] },
          contents: baseContents,
          tools: restTools,
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        }),
      });
      const data = (await upstream.json().catch(() => ({}))) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              functionCall?: { name?: string; args?: Record<string, unknown> };
              thought?: boolean;
              thoughtSignature?: string;
            }>;
          };
        }>;
        error?: { message?: string };
      };
      if (!upstream.ok) {
        const errorMsg = data.error?.message || `HTTP ${upstream.status}`;
        const classified = classifyGeminiError(errorMsg, upstream.status);
        lastKind = classified.kind;
        lastStatus = upstream.status;
        lastMessage = classified.message;
        if (classified.cooldownMs > 0) {
          clientCooldowns.markCooldown(scope, m, classified.cooldownMs);
        }
        if (classified.retryable) {
          continue;
        }
        return new Response(
          JSON.stringify({
            error: formatCascadeExhaustedMessage(lastKind, lastMessage, true),
          }),
          { status: upstream.status, headers: { 'Content-Type': 'application/json' } }
        );
      }

      clientCooldowns.clear(scope, m);
      const turn1Parts = data.candidates?.[0]?.content?.parts || [];
      let reply = turn1Parts
        .filter((p) => !p.thought && typeof p.text === 'string')
        .map((p) => p.text || '')
        .join('')
        .trim();

      const detectedCalls = turn1Parts
        .filter((p) => p.functionCall && typeof p.functionCall.name === 'string' && p.functionCall.name.trim())
        .map((p, idx) => ({
          id: `call-${Date.now()}-${idx}`,
          name: p.functionCall!.name!.trim(),
          args:
            p.functionCall!.args && typeof p.functionCall!.args === 'object'
              ? p.functionCall!.args
              : {},
        }));

      // If Gemini only emitted tool calls without user-facing summary text, do turn-2 confirmation
      if (detectedCalls.length > 0 && !reply) {
        try {
          const functionResponseParts = detectedCalls.map((c) => ({
            functionResponse: {
              name: c.name,
              response: {
                ok: true,
                executed: true,
                tool: c.name,
                args: c.args,
              },
            },
          }));
          const followUpRes = await fetch(endpointUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: attemptController.signal,
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemText }] },
              contents: [
                ...baseContents,
                { role: 'model', parts: turn1Parts },
                { role: 'user', parts: functionResponseParts },
              ],
            }),
          });
          if (followUpRes.ok) {
            const followData = (await followUpRes.json().catch(() => ({}))) as {
              candidates?: Array<{
                content?: { parts?: Array<{ text?: string; thought?: boolean }> };
              }>;
            };
            const followText =
              followData.candidates?.[0]?.content?.parts
                ?.filter((p) => !p.thought && typeof p.text === 'string')
                .map((p) => p.text || '')
                .join('')
                .trim() || '';
            if (followText) {
              reply = followText;
            }
          }
        } catch {
          // Graceful fallback text below if confirmation turn fails
        }
      }

      if (detectedCalls.length > 0 && !reply) {
        reply = 'C’est fait.';
      }

      // Emit a synthetic SSE stream matching /api/ai/chat so DocumentTasksContext executes every action
      const sseChunks: string[] = [];
      for (const call of detectedCalls) {
        sseChunks.push(
          `data: ${JSON.stringify({
            type: 'action',
            callId: call.id,
            name: call.name,
            args: call.args,
          })}\n\n`
        );
      }
      if (reply) {
        sseChunks.push(`data: ${JSON.stringify({ type: 'delta', text: reply })}\n\n`);
      }
      sseChunks.push(
        `data: ${JSON.stringify({
          type: 'done',
          model: m,
          actionCount: detectedCalls.length,
        })}\n\n`
      );

      const encoded = new TextEncoder().encode(sseChunks.join(''));
      const streamBody = new ReadableStream<Uint8Array>({
        start(streamController) {
          streamController.enqueue(encoded);
          streamController.close();
        },
      });
      return new Response(streamBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      const classified = classifyGeminiError(err);
      lastKind = classified.kind;
      lastMessage = classified.message;
      if (classified.cooldownMs > 0) {
        clientCooldowns.markCooldown(scope, m, classified.cooldownMs);
      }
      if (!classified.retryable) {
        return new Response(
          JSON.stringify({
            error: formatCascadeExhaustedMessage(lastKind, lastMessage, true),
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      }
    } finally {
      window.clearTimeout(timeoutId);
      if (signal) {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  return new Response(
    JSON.stringify({
      error: formatCascadeExhaustedMessage(lastKind, lastMessage, true),
    }),
    { status: lastKind === 'quota' ? 429 : lastStatus, headers: { 'Content-Type': 'application/json' } }
  );
}
