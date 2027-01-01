import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScannedDocument } from '../types';
import {
  CHAT_ACTION_TOOLS,
  buildAssistantSystemPrompt,
  toGeminiRestFunctionDeclarations,
} from './chatTools';
import {
  buildDuplicateDoc,
  buildRecentDeletionContext,
  buildStructuredBrief,
  resolveDeleteTargetIds,
  resolveStarTargetIds,
  resolveTargetDocument,
} from './assistantActions';

function makeDoc(id: string, title: string, starred = false): ScannedDocument {
  return {
    id,
    title,
    category: 'Factures',
    createdAt: '2026-08-01T10:00:00.000Z',
    updatedAt: '2026-08-01T10:00:00.000Z',
    sourceType: 'scan',
    mimeType: 'image/jpeg',
    sizeBytes: 2048,
    starred,
    pages: [
      {
        id: `${id}-p1`,
        rawDataUrl: 'data:image/jpeg;base64,RAW',
        processedDataUrl: 'data:image/jpeg;base64,PROC',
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
    ocrText: `Contenu de ${title}`,
    summary: `Résumé de ${title}`,
    language: 'Français',
    keyFields: [{ label: 'Montant', value: '49,90 €' }],
    actionItems: ['Payer avant le 15'],
    tags: ['urgent', 'eau'],
  };
}

test('CHAT_ACTION_TOOLS exposes all 38 tools including full deletion, restore, favorites, add-page, and gallery actions', () => {
  const names = CHAT_ACTION_TOOLS.map((t) => t.name);
  assert.equal(CHAT_ACTION_TOOLS.length, 38);

  const requiredTools = [
    'delete_document',
    'restore_deleted_documents',
    'toggle_star',
    'duplicate_document',
    'rename_document',
    'change_category',
    'batch_categorize',
    'sort_gallery',
    'move_document_position',
    'filter_gallery',
    'set_theme',
    'open_document',
    'merge_document_pages',
    'translate_document',
    'translate_all_pages',
    'export_pdf',
    'export_image',
    'save_to_drive',
    'open_gmail_draft',
    'audit_quality',
    'propose_retake',
    'propose_add_page',
  ];
  for (const name of requiredTools) {
    assert.ok(names.includes(name), `Missing expected tool: ${name}`);
  }

  const deleteTool = CHAT_ACTION_TOOLS.find((t) => t.name === 'delete_document');
  assert.ok(deleteTool?.parameters.properties.docId);
  assert.ok(deleteTool?.parameters.properties.docIds);
  assert.ok(deleteTool?.parameters.properties.all);

  const starTool = CHAT_ACTION_TOOLS.find((t) => t.name === 'toggle_star');
  assert.ok(starTool?.parameters.properties.docId);
  assert.ok(starTool?.parameters.properties.docIds);
  assert.ok(starTool?.parameters.properties.all);
});

test('toGeminiRestFunctionDeclarations strips numeric enums incompatible with Gemini REST while preserving string enums', () => {
  const decls = toGeminiRestFunctionDeclarations(CHAT_ACTION_TOOLS);
  assert.equal(decls.length, CHAT_ACTION_TOOLS.length);

  const rotateTool = decls.find((d) => d.name === 'rotate_page');
  assert.ok(rotateTool);
  const rotateProps = (rotateTool.parameters as { properties: Record<string, Record<string, unknown>> }).properties;
  assert.equal(rotateProps.degrees.type, 'number');
  assert.equal('enum' in rotateProps.degrees, false);

  const themeTool = decls.find((d) => d.name === 'set_theme');
  assert.ok(themeTool);
  const themeProps = (themeTool.parameters as { properties: Record<string, Record<string, unknown>> }).properties;
  assert.deepEqual(themeProps.theme.enum, ['light', 'dark']);
});

test('buildAssistantSystemPrompt enforces full permissions, doc links, deletion/restore, add-page, and recentDeletionContext', () => {
  const prompt = buildAssistantSystemPrompt({
    isGalleryMode: true,
    galleryContext: '- [doc-1] Facture Eau',
    recentDeletionContext: '- "Facture Eau" (ID: doc-1, expire dans ~45s)',
  });

  assert.match(prompt, /DROITS COMPLETS/i);
  assert.match(prompt, /\[\[doc:ID_EXACT\]\]/);
  assert.match(prompt, /delete_document/);
  assert.match(prompt, /restore_deleted_documents/);
  assert.match(prompt, /toggle_star/);
  assert.match(prompt, /propose_add_page/);
  assert.match(prompt, /Suppressions récentes restaurables/);
  assert.match(prompt, /expire dans ~45s/);
});

test('resolveDeleteTargetIds and resolveStarTargetIds support single, batch, all, and active fallback safely', () => {
  const docs = [makeDoc('d1', 'Doc 1'), makeDoc('d2', 'Doc 2'), makeDoc('d3', 'Doc 3')];

  assert.deepEqual(resolveDeleteTargetIds(docs, { all: true }, 'd1'), ['d1', 'd2', 'd3']);
  assert.deepEqual(resolveDeleteTargetIds(docs, { docIds: ['d2', 'd2', 'missing', 'd3'] }, 'd1'), ['d2', 'd3']);
  assert.deepEqual(resolveDeleteTargetIds(docs, { docId: 'd3' }, 'd1'), ['d3']);
  assert.deepEqual(resolveDeleteTargetIds(docs, {}, 'd1'), ['d1']);
  assert.deepEqual(resolveDeleteTargetIds(docs, {}, null), []);

  assert.deepEqual(resolveStarTargetIds(docs, { all: true, starred: true }, null), ['d1', 'd2', 'd3']);
  assert.deepEqual(resolveStarTargetIds(docs, { docIds: ['d1', 'd3'], starred: true }, null), ['d1', 'd3']);
  assert.deepEqual(resolveStarTargetIds(docs, { starred: false }, 'd2'), ['d2']);
});

test('resolveTargetDocument prefers explicit docId and falls back to activeDoc', () => {
  const docs = [makeDoc('d1', 'Doc 1'), makeDoc('d2', 'Doc 2')];
  assert.equal(resolveTargetDocument(docs, { docId: 'd2' }, docs[0])?.id, 'd2');
  assert.equal(resolveTargetDocument(docs, {}, docs[0])?.id, 'd1');
  assert.equal(resolveTargetDocument(docs, { docId: 'unknown' }, docs[0]), null);
});

test('buildDuplicateDoc creates independent doc and page copies without mutating original', () => {
  const orig = makeDoc('doc-orig', 'Contrat Bail', true);
  const copy = buildDuplicateDoc(orig, 'Contrat Bail 2027');

  assert.notEqual(copy.id, orig.id);
  assert.equal(copy.title, 'Contrat Bail 2027');
  assert.equal(copy.pages.length, 1);
  assert.notEqual(copy.pages[0].id, orig.pages[0].id);

  copy.actionItems.push('Autre');
  copy.tags.push('nouveau');
  assert.equal(orig.actionItems.length, 1);
  assert.equal(orig.tags.length, 2);
});

test('buildStructuredBrief and buildRecentDeletionContext format structured outputs cleanly', () => {
  const doc = makeDoc('d1', 'Facture Fibre');
  const briefNoText = buildStructuredBrief(doc, false);
  assert.match(briefNoText, /# Facture Fibre/);
  assert.match(briefNoText, /\*\*Montant\*\* : 49,90 €/);
  assert.equal(briefNoText.includes('## Texte complet'), false);

  const briefWithText = buildStructuredBrief(doc, true);
  assert.match(briefWithText, /## Texte complet/);
  assert.match(briefWithText, /Contenu de Facture Fibre/);

  const validContext = buildRecentDeletionContext({
    id: 'del-1',
    docs: [doc],
    expiresAt: Date.now() + 30_000,
  });
  assert.match(validContext, /Facture Fibre/);

  const expiredContext = buildRecentDeletionContext({
    id: 'del-2',
    docs: [doc],
    expiresAt: Date.now() - 1_000,
  });
  assert.equal(expiredContext, '');
});
