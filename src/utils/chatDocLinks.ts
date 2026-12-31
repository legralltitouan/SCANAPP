import type { ScannedDocument } from '../types';

function normalizeForTitleMatch(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[*_`«»"“”'’()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ExtractedDocMentions {
  displayContent: string;
  mentionedDocs: ScannedDocument[];
}

/**
 * Extracts clickable document references from an AI assistant message.
 * Supports explicit `[[doc:ID]]` / `[doc:ID]` markers (stripped from rendered prose)
 * as well as natural title mentions in the assistant's response.
 */
export function extractMentionedDocuments(
  rawContent: string,
  docs: readonly ScannedDocument[],
  options?: { excludeDocIds?: readonly string[] }
): ExtractedDocMentions {
  const excluded = new Set(options?.excludeDocIds ?? []);
  const byId = new Map<string, ScannedDocument>();
  for (const d of docs) {
    if (d && typeof d.id === 'string') {
      byId.set(d.id, d);
    }
  }

  const orderedIds: string[] = [];
  const pushDocId = (id: string) => {
    if (!id || excluded.has(id) || !byId.has(id)) return;
    if (!orderedIds.includes(id)) {
      orderedIds.push(id);
    }
  };

  // 1. Extract explicit [[doc:ID]] or [doc:ID] markers and strip them cleanly from text
  const markerRegex = /\[\[?doc:([a-zA-Z0-9_-]{3,120})\]\]?/g;
  const cleanedText = rawContent
    .replace(markerRegex, (_match, rawId: string) => {
      pushDocId(rawId.trim());
      return '';
    })
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([.,;:!?])/g, '$1')
    .trim();

  // 2. Detect exact title mentions (longest titles first to avoid substring collisions)
  if (cleanedText.length > 0 && docs.length > 0) {
    const normalizedBody = ` ${normalizeForTitleMatch(cleanedText)} `;
    const candidates = docs
      .filter((d) => !excluded.has(d.id) && !orderedIds.includes(d.id))
      .map((d) => ({
        doc: d,
        normTitle: normalizeForTitleMatch(d.title || ''),
      }))
      .filter((entry) => entry.normTitle.length >= 4)
      .sort((a, b) => b.normTitle.length - a.normTitle.length);

    let remainingBody = normalizedBody;
    const foundTitleMatches: Array<{ index: number; doc: ScannedDocument }> = [];

    for (const { doc, normTitle } of candidates) {
      const idx = remainingBody.indexOf(` ${normTitle} `);
      const looseIdx = idx >= 0 ? idx : remainingBody.indexOf(normTitle);
      if (looseIdx >= 0) {
        // Verify word-boundary-like isolation for shorter titles (< 8 chars)
        if (normTitle.length < 8) {
          const before = remainingBody[looseIdx - 1] ?? ' ';
          const after = remainingBody[looseIdx + normTitle.length] ?? ' ';
          if (/[a-z0-9]/.test(before) || /[a-z0-9]/.test(after)) {
            continue;
          }
        }
        foundTitleMatches.push({ index: looseIdx, doc });
        // Mask matched span so shorter overlapping titles don't double-match the same phrase
        remainingBody =
          remainingBody.slice(0, looseIdx) +
          ' '.repeat(normTitle.length) +
          remainingBody.slice(looseIdx + normTitle.length);
      }
    }

    foundTitleMatches.sort((a, b) => a.index - b.index);
    for (const match of foundTitleMatches) {
      pushDocId(match.doc.id);
    }
  }

  const mentionedDocs = orderedIds
    .map((id) => byId.get(id))
    .filter((d): d is ScannedDocument => Boolean(d));

  return {
    displayContent: cleanedText,
    mentionedDocs,
  };
}
