import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assessOcrCoverage,
  findUncoveredInkBands,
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
