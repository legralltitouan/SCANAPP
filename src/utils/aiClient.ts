import {
  DEFAULT_AUTO_MODEL,
  filterValidGeminiModels,
  loadLocalAiPreferences,
  pickBestAvailableModel,
  type GeminiModelInfo,
} from './aiSettings';
import { cosineSimilarity, normalizeCategoryTag, stripBoldMarkers } from './scannerMath';

let cachedLiveModels: GeminiModelInfo[] | null = null;

function isJsonResponse(res: Response): boolean {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('application/json');
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

function buildAiHeaders(): Record<string, string> {
  const prefs = loadLocalAiPreferences();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (prefs.apiKey) {
    headers['x-user-gemini-key'] = prefs.apiKey;
  }
  if (prefs.modelMode === 'manual' && prefs.selectedModel) {
    headers['x-user-gemini-model'] = prefs.selectedModel;
  } else if (cachedLiveModels && cachedLiveModels.length > 0) {
    headers['x-user-gemini-model'] = pickBestAvailableModel(cachedLiveModels, '', 'auto');
  }
  return headers;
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

const CLIENT_CASCADE_FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
];

async function callDirectGeminiJson(
  apiKey: string,
  primaryModel: string,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const modelsToTry = [
    primaryModel,
    ...CLIENT_CASCADE_FALLBACK_MODELS.filter((m) => m !== primaryModel),
  ];
  let lastErr: Error = new Error('Erreur API Gemini.');

  for (const m of modelsToTry) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify(body),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; functionCall?: { name: string; args?: Record<string, unknown> } }> } }>;
        error?: { message?: string; status?: string };
      };
      if (!res.ok) {
        const msg = data.error?.message || `HTTP ${res.status}`;
        const lower = msg.toLowerCase();
        if (
          res.status === 404 ||
          res.status === 400 ||
          lower.includes('not found') ||
          lower.includes('not supported') ||
          lower.includes('unsupported')
        ) {
          lastErr = new Error(msg);
          continue;
        }
        throw new Error(msg);
      }
      const parts = data.candidates?.[0]?.content?.parts || [];
      const rawText = stripJsonCodeFences(parts.map((p) => p.text || '').join(''));
      const parsed = JSON.parse(rawText || '{}') as Record<string, unknown>;
      return parsed;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
      const lower = lastErr.message.toLowerCase();
      if (
        lower.includes('not found') ||
        lower.includes('not supported') ||
        lower.includes('404') ||
        lower.includes('unsupported')
      ) {
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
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
    } = payload as {
      imageBase64: string;
      mimeType?: string;
      existingCategories?: string[];
      galleryContext?: Array<{ id?: string; title?: string; category?: string; summary?: string }>;
    };
    const knownTags = Array.isArray(existingCategories)
      ? existingCategories.filter((c) => typeof c === 'string' && c !== 'Tous' && c !== 'Autre').slice(0, 25)
      : [];
    const peerOthers = Array.isArray(galleryContext)
      ? galleryContext
          .filter((d) => d && typeof d.id === 'string' && normalizeCategoryTag(d.category) === 'Autre')
          .slice(0, 16)
      : [];
    const categoryHint =
      knownTags.length > 0
        ? `Catégories déjà existantes : ${knownTags.join(', ')}. Réutilise EXACTEMENT son nom si pertinent.`
        : 'Aucune catégorie créée pour l’instant.';

    const parsed = await callDirectGeminiJson(
      prefs.apiKey,
      model,
      {
        systemInstruction: {
          parts: [
            {
              text: 'Tu es un moteur OCR géométrique haute précision. Retourne strictement un objet JSON valide.',
            },
          ],
        },
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType, data: imageBase64 } },
              {
                text: `Analyse ce document scanné. Retourne un JSON avec: title (titre concis en français), category (${categoryHint}; sinon "Autre"), promotedDocIds (ids parmi ${JSON.stringify(peerOthers)} à regrouper, sinon []), language, summary (2 phrases max), ocrText, blocks (liste { text, box: [ymin,xmin,ymax,xmax] 0..1000, bold, italic, underline, fontStyle: "sans"|"serif"|"mono", weight, align, angleDeg }), keyFields ([{label,value}]), actionItems ([string]), tags ([string]).`,
              },
            ],
          },
        ],
        generationConfig: { responseMimeType: 'application/json' },
      },
      signal
    );

    const blocksRaw = Array.isArray(parsed.blocks) ? parsed.blocks : [];
    const blocks = blocksRaw
      .map((b: Record<string, unknown>) => {
        const cleanText = stripBoldMarkers(String(b.text || '').trim());
        const box = Array.isArray(b.box) && b.box.length === 4 ? b.box.map(Number) : null;
        if (!cleanText || !box) return null;
        return {
          text: cleanText,
          box,
          bold: Boolean(b.bold),
          italic: Boolean(b.italic),
          underline: Boolean(b.underline),
          fontStyle: b.fontStyle === 'serif' || b.fontStyle === 'mono' ? b.fontStyle : 'sans',
          weight: b.bold ? 'bold' : 'normal',
          align: b.align === 'center' || b.align === 'right' ? b.align : 'left',
          angleDeg: Number.isFinite(Number(b.angleDeg)) ? Number(b.angleDeg) : 0,
        };
      })
      .filter(Boolean);

    return {
      result: {
        title: String(parsed.title || 'Document scanné'),
        category: normalizeCategoryTag(parsed.category),
        promotedDocIds: Array.isArray(parsed.promotedDocIds) ? parsed.promotedDocIds : [],
        language: String(parsed.language || 'Français'),
        summary: String(parsed.summary || ''),
        ocrText: stripBoldMarkers(String(parsed.ocrText || '')),
        blocks,
        keyFields: Array.isArray(parsed.keyFields) ? parsed.keyFields.slice(0, 6) : [],
        actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems.slice(0, 5) : [],
        tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 5) : [],
      },
      model,
    };
  }

  if (endpoint === 'translate-blocks') {
    const { blocks = [], targetLanguage = 'Français' } = payload as {
      blocks: Array<{ text?: string; formattedText?: string; box: number[]; bold?: boolean; italic?: boolean; underline?: boolean; fontStyle?: string; weight?: string; align?: string; angleDeg?: number }>;
      targetLanguage: string;
    };
    const parsed = await callDirectGeminiJson(
      prefs.apiKey,
      model,
      {
        systemInstruction: {
          parts: [
            {
              text: `Traduis chaque élément vers "${targetLanguage}" en gardant la longueur compacte et les marqueurs **...** sur les mots en gras. Retourne strictement JSON {"items":[{"index":number,"text":string}]}.`,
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
        generationConfig: { responseMimeType: 'application/json' },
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
      model,
    };
  }

  if (endpoint === 'analyze-doc') {
    const { fileBase64, mimeType, fileName } = payload as {
      fileBase64: string;
      mimeType: string;
      fileName?: string;
    };
    const parsed = await callDirectGeminiJson(
      prefs.apiKey,
      model,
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
      model,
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
    const parsed = await callDirectGeminiJson(
      prefs.apiKey,
      model,
      {
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Regroupe ces documents non classés ("Autre") si au moins 2 partagent un même thème (sinon réutilise une catégorie existante ${JSON.stringify(existingTags)}). Retourne JSON {"groups":[{"category":string,"docIds":[string]}]}. Documents: ${JSON.stringify(others)}`,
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
      if (ids.length >= 2 || (ids.length === 1 && existingSet.has(cat))) {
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
    isGalleryMode = false,
  } = payload as {
    messages: Array<{ role: string; content: string }>;
    documentContext?: string;
    galleryContext?: string;
    qualityContext?: string;
    isGalleryMode?: boolean;
  };

  const systemText = [
    isGalleryMode
      ? 'Tu es l’assistant IA de FolioScan sur TOUTE la galerie. Réponds en français clair et concis.'
      : 'Tu es l’assistant IA intégré de FolioScan. Réponds en français clair et précis d’après le document.',
    documentContext ? `\nDocument actif:\n${documentContext.slice(0, 14000)}` : '',
    galleryContext ? `\nGalerie:\n${galleryContext.slice(0, 9000)}` : '',
    qualityContext ? `\nQualité:\n${qualityContext.slice(0, 5000)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const modelsToTry = [
    model,
    ...CLIENT_CASCADE_FALLBACK_MODELS.filter((m) => m !== model),
  ];
  let lastErrResp: Response | null = null;

  for (const m of modelsToTry) {
    try {
      const upstream = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(prefs.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemText }] },
            contents: messages.slice(-12).map((msg) => ({
              role: msg.role === 'assistant' ? 'model' : 'user',
              parts: [{ text: msg.content }],
            })),
          }),
        }
      );
      const data = (await upstream.json().catch(() => ({}))) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        error?: { message?: string };
      };
      if (!upstream.ok) {
        const errorMsg = data.error?.message || 'Erreur API Gemini.';
        const lowerErr = errorMsg.toLowerCase();
        if (
          upstream.status === 404 ||
          upstream.status === 400 ||
          lowerErr.includes('not found') ||
          lowerErr.includes('not supported') ||
          lowerErr.includes('unsupported')
        ) {
          lastErrResp = new Response(JSON.stringify({ error: errorMsg }), {
            status: upstream.status,
            headers: { 'Content-Type': 'application/json' },
          });
          continue;
        }
        return new Response(JSON.stringify({ error: errorMsg }), {
          status: upstream.status,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const reply =
        data.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim() || '';
      return new Response(JSON.stringify({ reply }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErrResp = new Response(
        JSON.stringify({ error: err instanceof Error ? err.message : 'Erreur API Gemini.' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }
  }

  return (
    lastErrResp ||
    new Response(JSON.stringify({ error: 'Tous les modèles Gemini candidats ont échoué.' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
  );
}
