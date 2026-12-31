import test from 'node:test';
import assert from 'node:assert/strict';
import type { ScannedDocument } from '../types';
import { extractMentionedDocuments } from './chatDocLinks';

function makeDoc(id: string, title: string): ScannedDocument {
  return {
    id,
    title,
    category: 'Factures',
    createdAt: '2026-08-01T10:00:00.000Z',
    updatedAt: '2026-08-01T10:00:00.000Z',
    sourceType: 'scan',
    mimeType: 'image/jpeg',
    sizeBytes: 1200,
    pages: [],
    ocrText: title,
    summary: '',
    language: 'Français',
    keyFields: [],
    actionItems: [],
    tags: [],
  };
}

test('extractMentionedDocuments parses [[doc:id]] markers cleanly and removes raw tokens from text', () => {
  const docs = [
    makeDoc('doc-edf-2026', 'Facture EDF Mai 2026'),
    makeDoc('doc-bail-lyon', 'Bail Appartement Lyon'),
  ];

  const { displayContent, mentionedDocs } = extractMentionedDocuments(
    'Votre document [[doc:doc-edf-2026]] arrive à échéance avant [[doc:doc-bail-lyon]].',
    docs
  );

  assert.equal(
    displayContent,
    'Votre document arrive à échéance avant.'
  );
  assert.deepEqual(
    mentionedDocs.map((d) => d.id),
    ['doc-edf-2026', 'doc-bail-lyon']
  );
});

test('extractMentionedDocuments detects accent-insensitive title mentions in reading order without substring duplication', () => {
  const docs = [
    makeDoc('doc-ordonnance', 'Ordonnance Médicale'),
    makeDoc('doc-ordonnance-short', 'Ordonnance'),
    makeDoc('doc-impots', 'Avis d’imposition 2026'),
  ];

  const { displayContent, mentionedDocs } = extractMentionedDocuments(
    "Pensez à vérifier l'Avis d'imposition 2026 ainsi que votre ordonnance medicale.",
    docs
  );

  assert.equal(
    displayContent,
    "Pensez à vérifier l'Avis d'imposition 2026 ainsi que votre ordonnance medicale."
  );
  assert.deepEqual(
    mentionedDocs.map((d) => d.id),
    ['doc-impots', 'doc-ordonnance']
  );
});

test('extractMentionedDocuments respects excludeDocIds and deduplicates repeated mentions', () => {
  const docs = [
    makeDoc('doc-current', 'Contrat de prestation'),
    makeDoc('doc-other', 'Reçu Café de Flore'),
  ];

  const { mentionedDocs } = extractMentionedDocuments(
    'Comparez [[doc:doc-current]] avec [[doc:doc-other]] et Reçu Café de Flore.',
    docs,
    { excludeDocIds: ['doc-current'] }
  );

  assert.deepEqual(
    mentionedDocs.map((d) => d.id),
    ['doc-other']
  );
});
