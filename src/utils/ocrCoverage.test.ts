import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessOcrCoverage,
  findUncoveredInkBands,
  findUncoveredInkRegions,
  mergeAndDedupeOcrBlocks,
  pickRicherOcrResult,
  remapCroppedBoxToFullPage,
  sanitizeOcrBlocks,
} from './ocrCoverage';
import type { OcrBlock } from '../types';

function makeBlock(text: string, box: [number, number, number, number]): OcrBlock {
  return { text, box, bold: false };
}

test('sanitizeOcrBlocks drops degenerate boxes and scales 0..1 boxes to 0..1000', () => {
  const out = sanitizeOcrBlocks([
    { text: '  Bonjour **monde** ', box: [0.1, 0.2, 0.15, 0.8], bold: false },
    { text: 'Zero area', box: [100, 100, 100, 400] },
    { text: '   ', box: [10, 10, 50, 500] },
    { text: 'Valide', box: [200, 50, 240, 600], angleDeg: -2.4, fontStyle: 'serif' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].text, 'Bonjour monde');
  assert.equal(out[0].formattedText, 'Bonjour **monde**');
  assert.deepEqual(out[0].box, [100, 200, 150, 800]);
  assert.equal(out[1].angleDeg, -2.4);
  assert.equal(out[1].fontStyle, 'serif');
});

test('assessOcrCoverage detects missing blocks and partial half-page coverage', () => {
  const fullText = [
    'La confiance dans l information est un impératif stratégique.',
    'Les organisations doivent pouvoir s appuyer sur des contenus exacts.',
    'Quasa Media accompagne les équipes communication juridique.',
    'Notre approche allie rigueur éditoriale et technologies avancées.',
    'Résultat des communications fiables qui renforcent la crédibilité.',
    'Contenu signé et horodaté par le service conformité.',
  ].join('\n');

  const partialBlocks = [
    makeBlock('La confiance dans l information est un impératif stratégique.', [80, 100, 130, 850]),
    makeBlock('Les organisations doivent pouvoir s appuyer sur des contenus exacts.', [150, 100, 200, 850]),
  ];

  const report = assessOcrCoverage(partialBlocks, fullText);
  assert.equal(report.isComplete, false);
  assert.equal(report.shouldRetryStronger, true);
  assert.ok(report.coverageRatio < 0.5);

  const emptyBlockReport = assessOcrCoverage([], fullText);
  assert.equal(emptyBlockReport.reason, 'missing_blocks');
  assert.equal(emptyBlockReport.shouldRetryStronger, true);
});

test('mergeAndDedupeOcrBlocks keeps missed lines and replaces truncated duplicates', () => {
  const primary: OcrBlock[] = [
    makeBlock('La confiance dans', [100, 100, 140, 500]),
    makeBlock('Quasa Media accompagne les équipes', [250, 100, 290, 800]),
  ];
  const secondary: OcrBlock[] = [
    makeBlock('La confiance dans l information est primordiale', [100, 100, 142, 820]),
    makeBlock('Contenu signé et horodaté', [820, 450, 870, 760]),
  ];
  const merged = mergeAndDedupeOcrBlocks(primary, secondary);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].text, 'La confiance dans l information est primordiale');
  assert.equal(merged[1].text, 'Quasa Media accompagne les équipes');
  assert.equal(merged[2].text, 'Contenu signé et horodaté');
});

test('pickRicherOcrResult chooses the more complete pass and merges unique lines', () => {
  const lite = {
    blocks: [makeBlock('Titre principal', [50, 100, 90, 600])],
    ocrText: 'Titre principal\nParagraphe oublié par les blocs\nSignature finale',
  };
  const strong = {
    blocks: [
      makeBlock('Titre principal', [50, 100, 90, 600]),
      makeBlock('Paragraphe oublié par les blocs', [180, 100, 230, 860]),
      makeBlock('Signature finale', [820, 400, 870, 760]),
    ],
    ocrText: 'Titre principal\nParagraphe oublié par les blocs\nSignature finale',
  };
  const best = pickRicherOcrResult(lite, strong);
  assert.equal(best.blocks.length, 3);
  assert.ok(best.ocrText.includes('Signature finale'));
});

test('remapCroppedBoxToFullPage maps relative crop coordinates accurately', () => {
  const full = remapCroppedBoxToFullPage([200, 100, 400, 900], [500, 0, 1000, 1000]);
  assert.deepEqual(full, [600, 100, 700, 900]);
});

test('findUncoveredInkBands flags unboxed text-like bottom half while ignoring covered top half', () => {
  const w = 200;
  const h = 200;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);

  // Paint synthetic horizontal text stripes (alternating dark/white vertical dashes) in top [10..70] and bottom [120..185]
  const paintTextBand = (y0: number, y1: number) => {
    for (let y = y0; y < y1; y += 8) {
      for (let row = 0; row < 4; row++) {
        const py = y + row;
        if (py >= h) continue;
        for (let x = 20; x < 180; x++) {
          const isInk = ((x >> 2) & 1) === 0;
          if (!isInk) continue;
          const idx = (py * w + x) * 4;
          rgba[idx] = 20;
          rgba[idx + 1] = 20;
          rgba[idx + 2] = 20;
        }
      }
    }
  };
  paintTextBand(12, 72);
  paintTextBand(120, 184);

  // OCR only covered the top half!
  const partialBlocks: OcrBlock[] = [
    makeBlock('Première moitié', [50, 100, 380, 900]),
  ];

  const report = findUncoveredInkBands(rgba, w, h, partialBlocks);
  assert.ok(report.bands.length >= 1, 'Expected at least one uncovered bottom text band');
  assert.ok(report.bands[0].box[0] >= 500 && report.bands[0].box[2] > 800);
  assert.ok(report.uncoveredRatio >= 0.35);
});

test('findUncoveredInkRegions catches entire dropped left column even when right column covers all Y bands', () => {
  const w = 320;
  const h = 240;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);

  const paintColumn = (x0: number, x1: number, y0: number, y1: number) => {
    for (let y = y0; y < y1; y += 10) {
      for (let row = 0; row < 4; row++) {
        const py = y + row;
        if (py >= h) continue;
        for (let x = x0; x < x1; x++) {
          if (((x >> 2) & 1) !== 0) continue;
          const idx = (py * w + x) * 4;
          rgba[idx] = 28;
          rgba[idx + 1] = 28;
          rgba[idx + 2] = 32;
        }
      }
    }
  };

  // Left column (Arabic side) AND right column (French side) occupy exact same vertical range!
  paintColumn(24, 128, 30, 210);
  paintColumn(176, 296, 30, 210);

  // Simulate lite model dropping the ENTIRE left column while covering the right column
  const rightOnly: OcrBlock[] = [
    makeBlock('La confiance dans l information', [100, 540, 890, 940]),
  ];

  const bandReport = findUncoveredInkBands(rgba, w, h, rightOnly);
  // Old 1D band detector goes blind here!
  assert.equal(bandReport.bands.length, 0);

  const gridReport = findUncoveredInkRegions(rgba, w, h, rightOnly);
  assert.ok(gridReport.regions.length >= 1, 'Expected 2D grid detector to catch dropped left column');
  const main = gridReport.regions[0];
  assert.ok(main.box[1] <= 120 && main.box[3] <= 480, `Expected left column bounds, got ${JSON.stringify(main.box)}`);
  assert.ok(main.box[2] - main.box[0] >= 500, `Expected full column height, got ${JSON.stringify(main.box)}`);
});

test('mergeAndDedupeOcrBlocks replaces merged multi-line blob with separate single-line blocks and keeps column reading order', () => {
  const mergedBlob: OcrBlock[] = [
    makeBlock('Ligne une Ligne deux', [400, 520, 480, 850]),
  ];
  const splitLines: OcrBlock[] = [
    makeBlock('Ligne une', [402, 520, 432, 740]),
    makeBlock('Ligne deux', [444, 520, 476, 780]),
    makeBlock('Col gauche 1', [120, 60, 150, 320]),
    makeBlock('Col gauche 2', [200, 60, 230, 320]),
    makeBlock('Col gauche 3', [280, 60, 310, 320]),
    makeBlock('Col droite 1', [120, 520, 150, 850]),
  ];

  const out = mergeAndDedupeOcrBlocks(mergedBlob, splitLines);
  assert.equal(out.some((b) => b.text === 'Ligne une Ligne deux'), false);
  assert.equal(out.some((b) => b.text === 'Ligne une'), true);
  assert.equal(out.some((b) => b.text === 'Ligne deux'), true);
  // Column-aware reading order: all 3 left-column lines come BEFORE right-column lines
  assert.equal(out[0].text, 'Col gauche 1');
  assert.equal(out[1].text, 'Col gauche 2');
  assert.equal(out[2].text, 'Col gauche 3');
  assert.equal(out[3].text, 'Col droite 1');
});

test('findUncoveredInkRegions detects thin blue ballpoint pen strokes while ignoring blank paper', () => {
  const w = 240;
  const h = 320;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(252);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

  // Draw slanted blue ballpoint handwriting strokes only in bottom region (y: 190..260, x: 40..190)
  for (let row = 0; row < 4; row++) {
    const baseY = 195 + row * 16;
    for (let x = 44; x < 185; x++) {
      // Pen wave creating thin strokes (blue ink ~128, 146, 204 — bright luma but clear ink stroke!)
      const py = Math.round(baseY + Math.sin(x * 0.45) * 3.2);
      for (let dy = 0; dy <= 1; dy++) {
        const y = Math.min(h - 1, Math.max(0, py + dy));
        const idx = (y * w + x) * 4;
        rgba[idx] = 128;
        rgba[idx + 1] = 146;
        rgba[idx + 2] = 204;
      }
    }
  }

  // Suppose printed header at top is covered, handwriting at bottom was missed
  const topBlocks: OcrBlock[] = [makeBlock('En-tête imprimé', [40, 80, 120, 880])];
  const report = findUncoveredInkRegions(rgba, w, h, topBlocks);
  assert.ok(report.regions.length >= 1, 'Expected blue ballpoint handwriting region to be flagged');
  const box = report.regions[0].box;
  assert.ok(box[0] >= 500 && box[2] <= 900, `Expected bottom region, got ${JSON.stringify(box)}`);
});

test('assessOcrCoverage accurately measures CJK character coverage without spaces', () => {
  const cjkFull = [
    '臺大醫院病歷摘要及複製本申請書',
    '領件時請備妥相關證件及身分證明正本',
    '作業程序及領件時間週一至週五下午五點半',
  ].join('\n');
  const partialCjkBlocks = [makeBlock('臺大醫院病歷摘要及複製本申請書', [40, 180, 80, 820])];
  const rep = assessOcrCoverage(partialCjkBlocks, cjkFull);
  assert.equal(rep.isComplete, false);
  assert.equal(rep.shouldRetryStronger, true);
  assert.ok(rep.ocrWordCount > 25);
});



