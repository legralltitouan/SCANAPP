import type { ScannedDocument } from '../types';
import { assessDocumentQuality, assessGalleryQuality } from './documentQuality';

export function buildRichGalleryContext(
  docs: readonly ScannedDocument[],
  activeDocId?: string
): string {
  if (docs.length === 0) return 'Galerie vide.';
  return docs
    .slice(0, 40)
    .map((d, idx) => {
      const fields =
        d.keyFields.length > 0
          ? d.keyFields.map((f) => `${f.label}: ${f.value}`).join(' | ')
          : '';
      const actions =
        d.actionItems.length > 0 ? d.actionItems.join(' ; ') : '';
      const q = assessDocumentQuality(d);
      return [
        `#${idx + 1} [docId=${d.id}]${d.id === activeDocId ? ' (ACTIF)' : ''}`,
        `Titre="${d.title}"`,
        `Catégorie="${d.category}"`,
        `Pages=${d.pages.length || 0}`,
        `Taille=${Math.round(d.sizeBytes / 1024)}Ko`,
        `Date=${d.updatedAt.slice(0, 10)}`,
        d.starred ? 'Favori=oui' : '',
        `Lisibilité=${q.overallStatus}(${q.averageScore}/100)`,
        fields ? `Champs=[${fields}]` : '',
        actions ? `Actions=[${actions}]` : '',
        d.summary ? `Résumé="${d.summary.slice(0, 180)}"` : '',
        d.ocrText ? `Extrait="${d.ocrText.replace(/\s+/g, ' ').slice(0, 180)}"` : '',
      ]
        .filter(Boolean)
        .join(' · ');
    })
    .join('\n');
}

export function buildQualityContext(
  docs: readonly ScannedDocument[],
  activeDoc?: ScannedDocument
): string {
  const lines: string[] = [];
  if (activeDoc) {
    const report = assessDocumentQuality(activeDoc);
    if (report.flaggedPages.length > 0) {
      lines.push(
        `Document actif « ${activeDoc.title} » (id=${activeDoc.id}) — score moyen ${report.averageScore}/100 :`
      );
      for (const f of report.flaggedPages) {
        lines.push(
          `  - Page ${f.pageNumber}/${f.totalPages || 1} [${f.status}] (${f.score}/100) : ${f.reason}`
        );
      }
    } else {
      lines.push(`Document actif « ${activeDoc.title} » : toutes les pages semblent nettes (${report.averageScore}/100).`);
    }
  }

  const others = docs.filter((d) => d.id !== activeDoc?.id);
  const flaggedOthers = assessGalleryQuality(others);
  if (flaggedOthers.length > 0) {
    lines.push('Autres documents de la galerie avec doute de lisibilité :');
    for (const f of flaggedOthers.slice(0, 12)) {
      lines.push(
        `  - [docId=${f.docId}] « ${f.docTitle} » page ${f.pageNumber}/${f.totalPages || 1} [${f.status}] (${f.score}/100) : ${f.reason}`
      );
    }
  } else if (!activeDoc) {
    lines.push('Tous les documents de la galerie semblent lisibles.');
  }
  return lines.join('\n');
}
