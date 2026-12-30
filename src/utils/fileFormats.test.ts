import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatToMime,
  getFileExtension,
  inferMimeType,
  isHeicFile,
  isImageFile,
  isTiffFile,
} from './fileFormats';

test('getFileExtension extracts lowercase extensions safely', () => {
  assert.equal(getFileExtension('scan.AVIF'), 'avif');
  assert.equal(getFileExtension('IMG_2042.HEIC'), 'heic');
  assert.equal(getFileExtension('photo.final.WebP'), 'webp');
  assert.equal(getFileExtension('sans-extension'), '');
});

test('inferMimeType resolves missing or generic MIME types for image and office formats', () => {
  assert.equal(inferMimeType('photo.avif', ''), 'image/avif');
  assert.equal(inferMimeType('photo.webp', 'application/octet-stream'), 'image/webp');
  assert.equal(inferMimeType('iphone.heic', ''), 'image/heic');
  assert.equal(inferMimeType('scan.tiff', ''), 'image/tiff');
  assert.equal(inferMimeType('photo.jpg', 'image/jpg'), 'image/jpeg');
  assert.equal(inferMimeType('rapport.odt', ''), 'application/vnd.oasis.opendocument.text');
  assert.equal(inferMimeType('notes.md', ''), 'text/markdown');
});

test('isImageFile / isHeicFile / isTiffFile classify extensions accurately', () => {
  for (const name of ['a.jpg', 'b.jpeg', 'c.png', 'd.webp', 'e.avif', 'f.heic', 'g.tif', 'h.bmp', 'i.gif', 'j.svg', 'k.jxl']) {
    assert.equal(isImageFile(name), true, `expected ${name} to be recognized as image`);
  }
  assert.equal(isImageFile('facture.pdf', 'application/pdf'), false);
  assert.equal(isHeicFile('IMG_001.heic'), true);
  assert.equal(isHeicFile('IMG_001.heif'), true);
  assert.equal(isHeicFile('IMG_001.avif'), false);
  assert.equal(isTiffFile('archive.tiff'), true);
  assert.equal(isTiffFile('archive.tif'), true);
  assert.equal(isTiffFile('archive.png'), false);
});

test('formatToMime maps export formats correctly', () => {
  assert.equal(formatToMime('jpg'), 'image/jpeg');
  assert.equal(formatToMime('png'), 'image/png');
  assert.equal(formatToMime('webp'), 'image/webp');
  assert.equal(formatToMime('avif'), 'image/avif');
});
