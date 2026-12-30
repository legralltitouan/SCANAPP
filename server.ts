import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { cosineSimilarity, normalizeCategoryTag } from './src/utils/scannerMath.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const apiKey = process.env.GEMINI_API_KEY || '';

// Shared default Gemini client (v1 in @google/genai >= 3.x)
const ai = new GoogleGenAI({
  apiKey,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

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

function formatGeminiError(err: unknown): { status: number; message: string; code: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const statusMatch = raw.match(/\b(400|401|403|404|429|500|503)\b/);
  const status = statusMatch ? Number(statusMatch[1]) : 500;

  if (!process.env.GEMINI_API_KEY) {
    return {
      status: 503,
      code: 'MISSING_API_KEY',
      message: 'Clé API serveur non configurée.',
    };
  }
  if (raw.includes('API_KEY_INVALID') || status === 401) {
    return {
      status: 400,
      code: 'API_KEY_INVALID',
      message: 'Clé API invalide. Vérifiez vos réglages.',
    };
  }
  if (status === 403 || raw.includes('PERMISSION_DENIED')) {
    return {
      status: 403,
      code: 'PERMISSION_DENIED',
      message: 'Accès refusé par le service d’analyse.',
    };
  }
  if (status === 429 || raw.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      code: 'RESOURCE_EXHAUSTED',
      message: 'Limite temporaire atteinte. Réessayez dans quelques secondes.',
    };
  }
  return {
    status: status >= 400 && status < 600 ? status : 500,
    code: 'UPSTREAM_ERROR',
    message: raw.slice(0, 240),
  };
}

function getBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  return token.length > 10 ? token : null;
}

function sanitizeBase64Header(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

interface EmailAttachment {
  base64: string;
  filename: string;
  mimeType?: string;
}

function buildMimeEmailWithAttachment(params: {
  to: string;
  subject: string;
  body: string;
  attachmentBase64?: string;
  attachmentFilename?: string;
  attachmentMimeType?: string;
  attachments?: EmailAttachment[];
}): string {
  const boundary = `folioscan_${Date.now().toString(16)}`;
  const encodedSubject = `=?UTF-8?B?${Buffer.from(sanitizeBase64Header(params.subject), 'utf8').toString('base64')}?=`;
  const lines: string[] = [
    ...(params.to.trim() ? [`To: ${sanitizeBase64Header(params.to)}`] : []),
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
  ];

  const allAttachments: EmailAttachment[] = [];
  if (Array.isArray(params.attachments)) {
    for (const att of params.attachments) {
      if (att?.base64 && att?.filename) allAttachments.push(att);
    }
  } else if (params.attachmentBase64 && params.attachmentFilename) {
    allAttachments.push({
      base64: params.attachmentBase64,
      filename: params.attachmentFilename,
      mimeType: params.attachmentMimeType,
    });
  }

  if (allAttachments.length > 0) {
    lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    lines.push('');
    lines.push(`--${boundary}`);
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(Buffer.from(params.body, 'utf8').toString('base64'));
    for (const att of allAttachments) {
      const safeFilename = sanitizeBase64Header(att.filename).replace(/["\\]/g, '_');
      const safeMime = att.mimeType || 'application/pdf';
      lines.push(`--${boundary}`);
      lines.push(`Content-Type: ${safeMime}; name="${safeFilename}"`);
      lines.push('Content-Transfer-Encoding: base64');
      lines.push(`Content-Disposition: attachment; filename="${safeFilename}"`);
      lines.push('');
      const chunks = att.base64.match(/.{1,76}/g) ?? [];
      lines.push(...chunks);
    }
    lines.push(`--${boundary}--`);
  } else {
    lines.push('Content-Type: text/plain; charset="UTF-8"');
    lines.push('Content-Transfer-Encoding: base64');
    lines.push('');
    lines.push(Buffer.from(params.body, 'utf8').toString('base64'));
  }

  return Buffer.from(lines.join('\r\n'), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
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
  app.use(express.json({ limit: '25mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, hasServerKey: Boolean(process.env.GEMINI_API_KEY) });
  });

  // 1. Layout-aware OCR + metadata extraction on rectified flatbed scan
  app.post('/api/ai/ocr-layout', async (req: Request, res: Response) => {
    const { imageBase64, mimeType = 'image/jpeg', existingCategories = [] } = req.body ?? {};
    if (!imageBase64 || typeof imageBase64 !== 'string') {
      res.status(400).json({ error: 'Image manquante pour l’OCR.' });
      return;
    }
    const allowedImageMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);
    const safeMime = allowedImageMimes.has(mimeType) ? mimeType : 'image/jpeg';
    const knownTags = Array.isArray(existingCategories)
      ? existingCategories
          .filter((c): c is string => typeof c === 'string' && c.trim().length > 0 && c !== 'Tous')
          .slice(0, 20)
      : [];
    const categoryHint =
      knownTags.length > 0
        ? `Catégories déjà existantes : ${knownTags.join(', ')}. Réutilise l'une d'elles si elle correspond vraiment ; sinon crée un nouveau tag français très court (1 mot ou 2 max, ex: Formulaires, Santé, Courriers, Billets, Assurance, Identité, Factures, Contrats, Notes, Reçus) ; si le type n'est pas clair, réponds exactement "Autre".`
        : `Choisis un tag français très court et pertinent (1 mot ou 2 max, ex: Factures, Contrats, Notes, Reçus, Formulaires, Santé, Identité, Courriers) ; si le type n'est pas clair, réponds exactement "Autre".`;
    const model = 'gemini-3.5-flash-lite';

    try {
      const interaction = await ai.interactions.create({
        model,
        generation_config: { thinking_level: 'minimal' },
        system_instruction:
          'Tu es un moteur OCR géométrique haute précision. Extrais chaque ligne de texte visible avec des coordonnées [ymin, xmin, ymax, xmax] sur 0..1000 qui épousent AU PIXEL PRÈS la hauteur et la largeur exactes des lettres imprimées (aucune marge vide autour), ainsi que les métadonnées documentaires en français.',
        input: [
          {
            type: 'image',
            mime_type: safeMime,
            data: imageBase64,
          },
          {
            type: 'text',
            text: `Analyse ce document scanné. Retourne un JSON contenant: title (titre concis en français), category (${categoryHint}), language (ex: Français, Anglais), summary (résumé clair en 2 phrases max), ocrText (tout le texte fidèle ligne par ligne), blocks (liste ordonnée de chaque ligne lisible avec text fidèle dans la langue d’origine, box [ymin,xmin,ymax,xmax] TRÈS serrée collant aux majuscules/jambages et au premier/dernier caractère SANS marge blanche ni chevauchement entre 0 et 1000, bold boolean si titre/gras, align "left"|"center"|"right", angleDeg nombre précis entre -45 et 45 mesurant la pente de la ligne de base : négatif si la ligne MONTE vers la droite, positif si elle DESCEND vers la droite, 0 si strictement horizontale), keyFields (max 5 champs clés label/value), actionItems (max 3 actions utiles), tags (max 4 mots-clés courts).`,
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
          },
        },
        store: false,
      });

      const rawJson = interaction.output_text?.trim() || '{}';
      const parsed = JSON.parse(rawJson);
      const rawBlocks = Array.isArray(parsed.blocks) ? parsed.blocks : [];
      const blocks = rawBlocks
        .map((b: { text?: unknown; box?: unknown; bold?: unknown; align?: unknown; angleDeg?: unknown }) => {
          const box = normalizeBox(b.box);
          const text = typeof b.text === 'string' ? b.text.trim() : '';
          if (!box || !text) return null;
          const align = b.align === 'center' || b.align === 'right' ? b.align : 'left';
          const angleRaw = Number(b.angleDeg);
          const angleDeg =
            Number.isFinite(angleRaw) && Math.abs(angleRaw) >= 1.2
              ? Math.max(-45, Math.min(45, Math.round(angleRaw * 10) / 10))
              : 0;
          return { text, box, bold: Boolean(b.bold), align, angleDeg };
        })
        .filter(Boolean);

      res.json({
        result: {
          title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : 'Document scanné',
          category: normalizeCategoryTag(parsed.category),
          language: typeof parsed.language === 'string' ? parsed.language : 'Français',
          summary: typeof parsed.summary === 'string' ? parsed.summary : '',
          ocrText: typeof parsed.ocrText === 'string' ? parsed.ocrText : blocks.map((b: { text: string }) => b.text).join('\n'),
          blocks,
          keyFields: Array.isArray(parsed.keyFields) ? parsed.keyFields.slice(0, 6) : [],
          actionItems: Array.isArray(parsed.actionItems) ? parsed.actionItems.slice(0, 5) : [],
          tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 5) : [],
        },
        model,
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 2. Translate OCR blocks 1-to-1 preserving bounding box coordinates and rotation for in-place visual translation
  app.post('/api/ai/translate-blocks', async (req: Request, res: Response) => {
    const { blocks = [], targetLanguage = 'Français' } = req.body ?? {};
    if (!Array.isArray(blocks) || blocks.length === 0) {
      res.status(400).json({ error: 'Aucun bloc texte à traduire.' });
      return;
    }

    const safeBlocks = blocks
      .slice(0, 80)
      .map(
        (
          b: { text?: unknown; box?: unknown; bold?: unknown; align?: unknown; angleDeg?: unknown },
          i: number
        ) => {
          const angleRaw = Number(b.angleDeg);
          const angleDeg =
            Number.isFinite(angleRaw) && Math.abs(angleRaw) >= 1.2
              ? Math.max(-45, Math.min(45, Math.round(angleRaw * 10) / 10))
              : 0;
          return {
            index: i,
            text: String(b.text || '').trim(),
            box: normalizeBox(b.box) ?? [0, 0, 40, 1000],
            bold: Boolean(b.bold),
            align: b.align === 'center' || b.align === 'right' ? b.align : 'left',
            angleDeg,
          };
        }
      );

    const model = 'gemini-3.5-flash-lite';
    try {
      const interaction = await ai.interactions.create({
        model,
        generation_config: { thinking_level: 'minimal' },
        system_instruction: `Tu es un traducteur éditorial de précision. Traduis chaque élément vers "${String(targetLanguage).slice(0, 40)}" en gardant une longueur compacte qui tient visuellement à la place du texte d’origine. Conserve exactement les nombres, devises, dates, noms propres et sigles. Retourne exactement le même nombre d’éléments dans le même ordre.`,
        input: JSON.stringify(safeBlocks.map((b) => ({ index: b.index, text: b.text }))),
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
      });

      const parsed = JSON.parse(interaction.output_text?.trim() || '{}');
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      const translatedByIndex = new Map<number, string>();
      for (const item of items) {
        if (typeof item?.index === 'number' && typeof item?.text === 'string') {
          translatedByIndex.set(item.index, item.text.trim());
        }
      }

      const translatedBlocks = safeBlocks.map((orig, idx) => ({
        text: translatedByIndex.get(orig.index) || translatedByIndex.get(idx) || orig.text,
        box: orig.box,
        bold: orig.bold,
        align: orig.align,
        angleDeg: orig.angleDeg,
      }));

      res.json({
        translatedBlocks,
        translatedText: translatedBlocks.map((b) => b.text).join('\n'),
        targetLanguage,
        model,
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 3. Analyze imported PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx) with gemini-helium
  app.post('/api/ai/analyze-doc', async (req: Request, res: Response) => {
    const { fileBase64, mimeType, fileName, existingCategories = [] } = req.body ?? {};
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
          .filter((c): c is string => typeof c === 'string' && c.trim().length > 0 && c !== 'Tous')
          .slice(0, 20)
      : [];
    const categoryHint =
      knownTags.length > 0
        ? `Catégories déjà existantes : ${knownTags.join(', ')}. Réutilise l'une d'elles si elle correspond ; sinon invente un nouveau tag français court (1 à 2 mots) ; si tu ne sais pas, réponds exactement "Autre".`
        : `Choisis un tag français court et précis (1 à 2 mots) ; si tu ne sais pas, réponds exactement "Autre".`;

    const model = 'gemini-helium';
    try {
      const interaction = await ai.interactions.create({
        model,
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
            text: `Fichier: ${fileName || 'document'}. Extrais le titre concis, la catégorie (${categoryHint}), la langue, un résumé de 2 phrases, le texte principal, les champs clés et les actions recommandées.`,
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
      });

      const rawJson = interaction.output_text?.trim() || '{}';
      const parsed = JSON.parse(rawJson);
      res.json({
        result: {
          ...parsed,
          category: normalizeCategoryTag(parsed.category),
        },
        model,
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // 4. Compact inline contextual Q&A for the active document
  app.post('/api/ai/chat', async (req: Request, res: Response) => {
    const { messages = [], documentContext = '' } = req.body ?? {};
    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: 'Question vide.' });
      return;
    }

    const model = 'gemini-helium';
    const sys = [
      'Tu es intégré dans le lecteur de documents FolioScan. Réponds en français, très clairement et en 2 à 5 phrases maximum, uniquement à partir du document actif lorsque c’est pertinent.',
    ];
    if (typeof documentContext === 'string' && documentContext.trim()) {
      sys.push(`\n\nContenu du document actif :\n${documentContext.slice(0, 22000)}`);
    }

    const inputSteps = messages.slice(-12).map((m: { role?: string; content?: string }) => ({
      type: m.role === 'assistant' ? ('model_output' as const) : ('user_input' as const),
      content: [{ type: 'text' as const, text: String(m.content || '') }],
    }));

    try {
      const interaction = await ai.interactions.create({
        model,
        system_instruction: sys.join(''),
        input: inputSteps,
        store: false,
      });

      res.json({ reply: interaction.output_text || '', model });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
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

    try {
      const texts = [
        query.trim(),
        ...documents.slice(0, 25).map((d: { title?: string; summary?: string; ocrText?: string; tags?: string[] }) =>
          `${d.title || ''}\n${d.summary || ''}\n${(d.tags || []).join(' ')}\n${(d.ocrText || '').slice(0, 1200)}`
        ),
      ];

      const embedRes = await ai.models.embedContent({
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
      const formatted = formatGeminiError(err);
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
      const raw = buildMimeEmailWithAttachment({
        to: to.trim(),
        subject: subject.trim(),
        body: String(body || ''),
        attachmentBase64: typeof attachmentBase64 === 'string' ? attachmentBase64 : undefined,
        attachmentFilename: typeof attachmentFilename === 'string' ? attachmentFilename : undefined,
        attachmentMimeType: typeof attachmentMimeType === 'string' ? attachmentMimeType : 'application/pdf',
        attachments: Array.isArray(attachments) ? attachments : undefined,
      });

      const upstream = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ raw }),
      });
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
      attachmentBase64,
      attachmentFilename,
      attachmentMimeType,
      attachments,
    } = req.body ?? {};
    try {
      const raw = buildMimeEmailWithAttachment({
        to: typeof to === 'string' ? to.trim() : '',
        subject: typeof subject === 'string' ? subject.trim() : 'Document FolioScan',
        body: String(body || ''),
        attachmentBase64: typeof attachmentBase64 === 'string' ? attachmentBase64 : undefined,
        attachmentFilename: typeof attachmentFilename === 'string' ? attachmentFilename : undefined,
        attachmentMimeType: typeof attachmentMimeType === 'string' ? attachmentMimeType : 'application/pdf',
        attachments: Array.isArray(attachments) ? attachments : undefined,
      });

      const upstream = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ message: { raw } }),
      });
      const data = await upstream.json();
      res.status(upstream.status).json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur de création du brouillon Gmail' });
    }
  });

  // Static / Vite middleware
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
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
