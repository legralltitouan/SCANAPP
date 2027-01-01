import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScannedDocument, ScanPage } from '../types';
import {
  appendPageToDocument,
  applyOneBasedPageOrder,
  assessDocumentQuality,
  assessGalleryQuality,
  assessPageReadability,
  moveDocumentPosition,
  removeOneBasedPages,
  reorderGalleryByIds,
  replacePageInDocument,
  sortGalleryDeterministically,
} from './documentQuality';

function makePage(id: string, overrides: Partial<ScanPage> = {}): ScanPage {
  return {
    id,
    rawDataUrl: 'data:image/jpeg;base64,abc',
    processedDataUrl: 'data:image/jpeg;base64,abc',
    quad: [
      { x: 0.05, y: 0.05 },
      { x: 0.95, y: 0.05 },
      { x: 0.95, y: 0.95 },
      { x: 0.05, y: 0.95 },
    ],
    look: 'auto',
    rotation: 0,
    width: 1000,
    height: 1400,
    ocrBlocks: [
      {
        text: 'Facture mensuelle Atelier Luna pour prestation de design numérique complète',
        box: [100, 100, 160, 900],
      },
    ],
    ocrSource: 'ai',
    ...overrides,
  };
}

function makeDoc(id: string, overrides: Partial<ScannedDocument> = {}): ScannedDocument {
  return {
    id,
    title: `Doc ${id}`,
    category: 'Factures',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    sourceType: 'scan',
    mimeType: 'image/jpeg',
    sizeBytes: 120000,
    pages: [makePage(`${id}-p1`)],
    ocrText: 'Facture mensuelle Atelier Luna',
    summary: 'Facture claire',
    language: 'Français',
    keyFields: [],
    actionItems: [],
    tags: [],
    ...overrides,
  };
}

test('assessPageReadability scores clear text good and flags empty/blurry pages illegible', () => {
  const clean = assessPageReadability(makePage('p1'));
  assert.equal(clean.status, 'good');
  assert.ok(clean.score >= 80);

  const empty = assessPageReadability(
    makePage('p2', { ocrBlocks: [], width: 320, height: 320 })
  );
  assert.equal(empty.status, 'illegible');
  assert.ok(empty.score < 46);
  assert.ok(empty.issues.length >= 2);
});

test('assessDocumentQuality and assessGalleryQuality flag worst pages first', () => {
  const goodDoc = makeDoc('d1');
  const mixedDoc = makeDoc('d2', {
    pages: [
      makePage('d2-p1'),
      makePage('d2-p2', { ocrBlocks: [], width: 300, height: 300 }),
    ],
  });
  const report = assessDocumentQuality(mixedDoc);
  assert.equal(report.overallStatus, 'illegible');
  assert.equal(report.flaggedPages.length, 1);
  assert.equal(report.flaggedPages[0].pageNumber, 2);

  const galleryFlags = assessGalleryQuality([goodDoc, mixedDoc]);
  assert.equal(galleryFlags.length, 1);
  assert.equal(galleryFlags[0].docId, 'd2');
});

test('reorderGalleryByIds and moveDocumentPosition reorder safely preserving unspecified items', () => {
  const docs = [makeDoc('a'), makeDoc('b'), makeDoc('c')];
  const reordered = reorderGalleryByIds(docs, ['c', 'a']);
  assert.deepEqual(
    reordered.map((d) => d.id),
    ['c', 'a', 'b']
  );

  const moved = moveDocumentPosition(docs, 'c', 0);
  assert.deepEqual(
    moved.map((d) => d.id),
    ['c', 'a', 'b']
  );
});

test('sortGalleryDeterministically sorts by date, size, and quality', () => {
  const dOld = makeDoc('old', { updatedAt: '2026-10-01T00:00:00.000Z', sizeBytes: 500 });
  const dBad = makeDoc('bad', {
    updatedAt: '2026-12-10T00:00:00.000Z',
    sizeBytes: 900,
    pages: [makePage('bp', { ocrBlocks: [] })],
  });
  assert.deepEqual(
    sortGalleryDeterministically([dOld, dBad], 'size_desc').map((d) => d.id),
    ['bad', 'old']
  );
  assert.deepEqual(
    sortGalleryDeterministically([dOld, dBad], 'quality_asc').map((d) => d.id),
    ['bad', 'old']
  );
});

test('applyOneBasedPageOrder and removeOneBasedPages adjust pages and track active index', () => {
  const pages = [makePage('p1'), makePage('p2'), makePage('p3')];
  const reordered = applyOneBasedPageOrder(pages, [3, 1, 2], 1); // p2 moves to idx 2
  assert.deepEqual(
    reordered.pages.map((p) => p.id),
    ['p3', 'p1', 'p2']
  );
  assert.equal(reordered.activeIdx, 2);

  const removed = removeOneBasedPages(pages, [1], 1);
  assert.deepEqual(
    removed.pages.map((p) => p.id),
    ['p2', 'p3']
  );
  assert.equal(removed.activeIdx, 0);
  assert.equal(removed.removedCount, 1);
});

test('replacePageInDocument replaces target page and refreshes combined OCR text', () => {
  const doc = makeDoc('multi', {
    pages: [
      makePage('p1', { ocrBlocks: [{ text: 'Page un lisible', box: [0, 0, 50, 500] }] }),
      makePage('p2', { ocrBlocks: [{ text: 'Illisible', box: [0, 0, 50, 500] }] }),
    ],
  });
  const next = replacePageInDocument(doc, 1, {
    rawDataUrl: 'data:image/jpeg;base64,new',
    processedDataUrl: 'data:image/jpeg;base64,new',
    quad: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    width: 1200,
    height: 1600,
    ocrBlocks: [{ text: 'Nouvelle page deux parfaitement nette', box: [50, 50, 120, 900] }],
  });
  assert.equal(next.pages.length, 2);
  assert.equal(next.pages[1].width, 1200);
  assert.ok(next.ocrText.includes('Nouvelle page deux parfaitement nette'));
});

test('appendPageToDocument appends page, preserves custom title/starred/category, and bumps updatedAt', () => {
  const doc = makeDoc('append-1', {
    title: 'Contrat signé',
    hasCustomTitle: true,
    starred: true,
    category: 'Contrats',
    updatedAt: '2026-12-01T10:00:00.000Z',
    pages: [makePage('p1', { ocrBlocks: [{ text: 'Page 1 initiale', box: [0, 0, 50, 500] }] })],
    ocrText: 'Page 1 initiale',
  });
  const next = appendPageToDocument(doc, {
    rawDataUrl: 'data:image/jpeg;base64,page2raw',
    processedDataUrl: 'data:image/jpeg;base64,page2proc',
    quad: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    width: 1000,
    height: 1400,
    ocrBlocks: [{ text: 'Annexe page deux', box: [10, 10, 60, 800] }],
  });
  assert.equal(next.pages.length, 2);
  assert.equal(next.title, 'Contrat signé');
  assert.equal(next.hasCustomTitle, true);
  assert.equal(next.starred, true);
  assert.equal(next.category, 'Contrats');
  assert.ok(next.ocrText.includes('Page 1 initiale'));
  assert.ok(next.ocrText.includes('Annexe page deux'));
  assert.ok(Date.parse(next.updatedAt) > Date.parse(doc.updatedAt));
});
