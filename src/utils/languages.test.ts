import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterLanguages,
  getLanguageShortCode,
  getSuggestedTargetLanguage,
  TRANSLATION_LANGUAGES,
} from './languages';

test('TRANSLATION_LANGUAGES includes popular European, Middle Eastern and Asian languages', () => {
  assert.ok(TRANSLATION_LANGUAGES.length >= 30);
  const popular = TRANSLATION_LANGUAGES.filter((l) => l.popular).map((l) => l.name);
  assert.ok(popular.includes('Anglais'));
  assert.ok(popular.includes('Français'));
  assert.ok(popular.includes('Espagnol'));
  assert.ok(popular.includes('Arabe'));
  assert.ok(popular.includes('Japonais'));
});

test('filterLanguages handles accents, native names, ISO codes, and country aliases', () => {
  assert.equal(filterLanguages('neerlandais')[0]?.name, 'Néerlandais');
  assert.equal(filterLanguages('bresil')[0]?.name, 'Portugais');
  assert.equal(filterLanguages('mandarin')[0]?.name, 'Chinois (Mandarin)');
  assert.equal(filterLanguages('español')[0]?.name, 'Espagnol');
  assert.equal(filterLanguages('ja')[0]?.name, 'Japonais');
  assert.equal(filterLanguages('zzzzunknown').length, 0);
});

test('getSuggestedTargetLanguage adapts to detected source language', () => {
  assert.equal(getSuggestedTargetLanguage('Français'), 'Anglais');
  assert.equal(getSuggestedTargetLanguage('Anglais'), 'Français');
  assert.equal(getSuggestedTargetLanguage('Español'), 'Français');
});

test('getLanguageShortCode returns clean two-letter badges', () => {
  assert.equal(getLanguageShortCode('Anglais'), 'EN');
  assert.equal(getLanguageShortCode('Chinois (Mandarin)'), 'ZH');
  assert.equal(getLanguageShortCode('Néerlandais'), 'NL');
});
