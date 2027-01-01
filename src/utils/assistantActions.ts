import type { ExecutedChatAction, ScanLook, ScannedDocument } from '../types';
import {
  decodeAndPreloadImage,
  exportImageInFormat,
  generateDocumentPdf,
  renderPerspectiveScan,
  renderTranslatedPageImage,
  toJpegDataUrl,
  triggerBlobDownload,
} from './imageProcessor';
import type { ExportImageFormat } from './fileFormats';
import {
  applyOneBasedPageOrder,
  assessDocumentQuality,
  assessGalleryQuality,
  moveDocumentPosition,
  removeOneBasedPages,
  reorderGalleryByIds,
} from './documentQuality';
import { filterLanguages } from './languages';
import { normalizeCategoryTag } from './scannerMath';
import { createGmailDraftWithAttachment, uploadFileToDrive } from './workspaceClient';
import { buildGmailMobileAppUrl, detectMobilePlatform } from './gmailMime';
import type { GalleryDocSummary } from '../context/DocumentTasksContext';

export interface RecentDeletionState {
  id: string;
  docs: ScannedDocument[];
  expiresAt: number;
}

export async function copyTextSafely(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to textarea execCommand fallback
  }
  try {
    if (typeof document === 'undefined') return false;
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function buildStructuredBrief(
  doc: ScannedDocument,
  includeFullText: boolean,
  displayTextOverride?: string
): string {
  const lines = [
    `# ${doc.title}`,
    `Catégorie : ${doc.category}${doc.tags.length ? ` · Tags : ${doc.tags.map((t) => `#${t}`).join(' ')}` : ''}`,
    '',
    '## Résumé',
    doc.summary || 'Aucun résumé.',
  ];
  if (doc.keyFields.length > 0) {
    lines.push('', '## Informations clés', ...doc.keyFields.map((f) => `- **${f.label}** : ${f.value}`));
  }
  if (doc.actionItems.length > 0) {
    lines.push('', '## Actions à faire', ...doc.actionItems.map((it) => `- [ ] ${it}`));
  }
  const textBody = (displayTextOverride ?? doc.ocrText ?? '').trim();
  if (includeFullText && textBody) {
    lines.push('', '## Texte complet', textBody);
  }
  return lines.join('\n');
}

export function buildDuplicateDoc(source: ScannedDocument, newTitle?: string): ScannedDocument {
  const now = new Date().toISOString();
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
  const cleanTitle =
    newTitle && newTitle.trim() ? newTitle.trim().slice(0, 120) : `${source.title} (copie)`;
  return {
    ...source,
    id: `doc-${suffix}`,
    title: cleanTitle,
    createdAt: now,
    updatedAt: now,
    pages: source.pages.map((p, idx) => ({
      ...p,
      id: `${p.id}-copy-${suffix}-${idx}`,
    })),
    keyFields: source.keyFields.map((k) => ({ ...k })),
    actionItems: [...source.actionItems],
    tags: [...source.tags],
  };
}

export function buildRecentDeletionContext(recentDeletion: RecentDeletionState | null): string {
  if (!recentDeletion || recentDeletion.docs.length === 0) return '';
  const remaining = Math.ceil((recentDeletion.expiresAt - Date.now()) / 1000);
  if (remaining <= 0) return '';
  return recentDeletion.docs
    .map((d) => `- "${d.title}" (ID: ${d.id}, expire dans ~${remaining}s)`)
    .join('\n');
}

export function resolveTargetDocument(
  allDocs: ScannedDocument[],
  args: Record<string, unknown>,
  activeDoc?: ScannedDocument | null
): ScannedDocument | null {
  const reqId = typeof args.docId === 'string' ? args.docId.trim() : '';
  if (reqId) {
    return allDocs.find((d) => d.id === reqId) ?? null;
  }
  return activeDoc ?? null;
}

export function resolveStarTargetIds(
  allDocs: ScannedDocument[],
  args: Record<string, unknown>,
  activeDocId?: string | null
): string[] {
  if (args.all === true) {
    return allDocs.map((d) => d.id);
  }
  const explicitIds = [
    ...(Array.isArray(args.docIds) ? args.docIds.map((x) => String(x || '').trim()) : []),
    typeof args.docId === 'string' ? args.docId.trim() : '',
  ].filter(Boolean);

  if (explicitIds.length > 0) {
    const allowed = new Set(allDocs.map((d) => d.id));
    return explicitIds.filter((id, idx, arr) => allowed.has(id) && arr.indexOf(id) === idx);
  }
  if (activeDocId && allDocs.some((d) => d.id === activeDocId)) {
    return [activeDocId];
  }
  return [];
}

export function resolveDeleteTargetIds(
  allDocs: ScannedDocument[],
  args: Record<string, unknown>,
  activeDocId?: string | null
): string[] {
  if (args.all === true) {
    return allDocs.map((d) => d.id);
  }
  const explicitIds = [
    ...(Array.isArray(args.docIds) ? args.docIds.map((x) => String(x || '').trim()) : []),
    typeof args.docId === 'string' ? args.docId.trim() : '',
  ].filter(Boolean);

  if (explicitIds.length > 0) {
    const allowed = new Set(allDocs.map((d) => d.id));
    return explicitIds.filter((id, idx, arr) => allowed.has(id) && arr.indexOf(id) === idx);
  }
  if (activeDocId && allDocs.some((d) => d.id === activeDocId)) {
    return [activeDocId];
  }
  return [];
}

export interface AssistantActionRuntime {
  allDocs: ScannedDocument[];
  activeDoc?: ScannedDocument | null;
  activePageIndex?: number;
  activeShowTranslated?: boolean;
  existingCategories: string[];
  galleryContext: GalleryDocSummary[];
  recentDeletion?: RecentDeletionState | null;
  makeActionId: () => string;
  onReplaceDocs?: (updater: (prev: ScannedDocument[]) => ScannedDocument[]) => void;
  onPatchDocument?: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void;
  onUpdateActiveDoc?: (doc: ScannedDocument) => void;
  onDeleteSingleDoc?: (docId: string) => void;
  onRestoreRecentDeletion?: (docIds?: string[]) => number;
  onOpenDocument?: (docId: string, pageIndex?: number) => void;
  onCloseModal?: () => void;
  onSetTheme?: (theme: 'light' | 'dark') => void;
  onFilterGallery?: (opts: { category?: string; searchQuery?: string }) => void;
  onSetPageIdx?: (idx: number) => void;
  onSetTitle?: (title: string) => void;
  onSetDrawer?: (panel: 'none' | 'retouch' | 'translate' | 'insights' | 'export') => void;
  onSetShowTranslated?: (show: boolean) => void;
  onSetShowDrivePicker?: (open: boolean) => void;
  onSetCopied?: (copied: boolean) => void;
  onSetNowMs?: (now: number) => void;
  onSetReprocessing?: (busy: boolean) => void;
  onConfirmDeleteLastPage?: () => void;
  onPromotedDocs?: (category: string, promotedDocIds: string[]) => void;
  onEnsureGoogleToken?: () => Promise<string | null>;
  onUnauthorized?: () => void;
  onToast: (message: string, tone?: 'ok' | 'error') => void;
  startPageTranslation: (params: {
    doc: ScannedDocument;
    pageId: string;
    targetLanguage: string;
    existingCategories: string[];
    galleryContext?: GalleryDocSummary[];
    onPromotedDocs?: (category: string, promotedDocIds: string[]) => void;
    onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void;
    onToast: (message: string, tone?: 'ok' | 'error') => void;
    onRevealReady?: (docId: string, pageId: string) => void;
  }) => Promise<void>;
}

export async function executeAssistantToolAction(
  name: string,
  args: Record<string, unknown>,
  rt: AssistantActionRuntime
): Promise<ExecutedChatAction | null> {
  const { allDocs, activeDoc, makeActionId, onToast } = rt;
  const targetDoc = resolveTargetDocument(allDocs, args, activeDoc);
  const isTargetActive = Boolean(activeDoc && targetDoc && targetDoc.id === activeDoc.id);
  const pIdx = isTargetActive
    ? Math.max(0, Math.min(Math.max(0, (targetDoc?.pages.length ?? 1) - 1), rt.activePageIndex ?? 0))
    : 0;
  const reqPageNum = Number(args.pageNumber);
  const resolvedPageIdx =
    targetDoc && targetDoc.pages.length > 0
      ? Number.isFinite(reqPageNum) && reqPageNum >= 1 && reqPageNum <= targetDoc.pages.length
        ? Math.round(reqPageNum) - 1
        : pIdx
      : 0;
  const targetPage = targetDoc?.pages[resolvedPageIdx] ?? null;

  const bumpIso = (doc?: ScannedDocument | null): string => {
    const prevMs = Date.parse(doc?.updatedAt || '') || 0;
    return new Date(Math.max(Date.now(), prevMs + 1)).toISOString();
  };

  const commitDocUpdate = (docToSave: ScannedDocument) => {
    const stamped = { ...docToSave, updatedAt: bumpIso(docToSave) };
    if (isTargetActive && rt.onUpdateActiveDoc) {
      rt.onUpdateActiveDoc(stamped);
    } else if (rt.onPatchDocument) {
      rt.onPatchDocument(stamped.id, () => stamped);
    } else if (rt.onReplaceDocs) {
      rt.onReplaceDocs((prev) => prev.map((d) => (d.id === stamped.id ? stamped : d)));
    }
  };

  const makeUndoFields = (prevDoc: ScannedDocument) =>
    isTargetActive
      ? { undoSnapshot: prevDoc }
      : { undoDocsSnapshot: [...allDocs] };

  switch (name) {
    case 'sort_gallery': {
      if (!rt.onReplaceDocs) {
        return { id: makeActionId(), name, label: 'Tri indisponible ici', status: 'warning' };
      }
      const ids = Array.isArray(args.orderedDocIds) ? args.orderedDocIds.map((x) => String(x)) : [];
      const sortLabel = String(args.sortLabel || 'Tri intelligent').trim();
      if (ids.length === 0) {
        return { id: makeActionId(), name, label: 'Ordre non précisé', status: 'warning' };
      }
      const snapshotList = [...allDocs];
      const nextDocs = reorderGalleryByIds(allDocs, ids);
      rt.onReplaceDocs(() => nextDocs);
      onToast(`Galerie triée : ${sortLabel}`);
      return {
        id: makeActionId(),
        name,
        label: 'Galerie réorganisée',
        detail: sortLabel,
        status: 'done',
        undoDocsSnapshot: snapshotList,
      };
    }

    case 'move_document_position': {
      if (!rt.onReplaceDocs) {
        return { id: makeActionId(), name, label: 'Déplacement indisponible', status: 'warning' };
      }
      const targetId = String(args.docId || activeDoc?.id || '').trim();
      const pos = Number(args.targetPosition);
      const match = allDocs.find((d) => d.id === targetId);
      if (!match || !Number.isFinite(pos)) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const snapshotList = [...allDocs];
      const idx = Math.max(0, Math.min(allDocs.length - 1, Math.round(pos) - 1));
      rt.onReplaceDocs(() => moveDocumentPosition(allDocs, targetId, idx));
      onToast(`« ${match.title} » déplacé en position ${idx + 1}.`);
      return {
        id: makeActionId(),
        name,
        label: `Déplacé en position ${idx + 1}`,
        detail: match.title,
        status: 'done',
        undoDocsSnapshot: snapshotList,
      };
    }

    case 'batch_categorize': {
      if (!rt.onReplaceDocs) {
        return { id: makeActionId(), name, label: 'Classement groupé indisponible', status: 'warning' };
      }
      const rawList = Array.isArray(args.assignments) ? args.assignments : [];
      const map = new Map<string, string>();
      for (const item of rawList) {
        if (item && typeof item === 'object') {
          const id = String((item as { docId?: unknown }).docId || '');
          const cat = normalizeCategoryTag((item as { category?: unknown }).category);
          if (id && cat) map.set(id, cat);
        }
      }
      if (map.size === 0) {
        return { id: makeActionId(), name, label: 'Aucun classement fourni', status: 'warning' };
      }
      const snapshotList = [...allDocs];
      rt.onReplaceDocs((prev) =>
        prev.map((d) =>
          map.has(d.id)
            ? { ...d, category: map.get(d.id)!, updatedAt: new Date().toISOString() }
            : d
        )
      );
      onToast(`${map.size} document${map.size > 1 ? 's' : ''} classé${map.size > 1 ? 's' : ''}.`);
      return {
        id: makeActionId(),
        name,
        label: `${map.size} document${map.size > 1 ? 's' : ''} classé${map.size > 1 ? 's' : ''}`,
        status: 'done',
        undoDocsSnapshot: snapshotList,
      };
    }

    case 'filter_gallery': {
      if (!rt.onFilterGallery) {
        return { id: makeActionId(), name, label: 'Filtrage indisponible', status: 'warning' };
      }
      const category = typeof args.category === 'string' ? args.category.trim() : undefined;
      const searchQuery = typeof args.searchQuery === 'string' ? args.searchQuery : undefined;
      rt.onFilterGallery({ category, searchQuery });
      const parts = [
        category ? `Catégorie : ${category}` : '',
        searchQuery !== undefined ? (searchQuery ? `Recherche : « ${searchQuery} »` : 'Recherche effacée') : '',
      ].filter(Boolean);
      onToast(parts.join(' · ') || 'Filtre appliqué.');
      return {
        id: makeActionId(),
        name,
        label: 'Galerie filtrée',
        detail: parts.join(' · ') || 'Affichage mis à jour',
        status: 'done',
      };
    }

    case 'set_theme': {
      if (!rt.onSetTheme) {
        return { id: makeActionId(), name, label: 'Changement de thème indisponible', status: 'warning' };
      }
      const nextTheme = args.theme === 'dark' ? 'dark' : 'light';
      rt.onSetTheme(nextTheme);
      onToast(nextTheme === 'dark' ? 'Mode sombre activé.' : 'Mode clair activé.');
      return {
        id: makeActionId(),
        name,
        label: nextTheme === 'dark' ? 'Mode sombre activé' : 'Mode clair activé',
        status: 'done',
      };
    }

    case 'open_document': {
      const targetId = String(args.docId || '').trim();
      const match = allDocs.find((d) => d.id === targetId);
      if (!match) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      rt.onCloseModal?.();
      rt.onOpenDocument?.(match.id);
      return {
        id: makeActionId(),
        name,
        label: 'Document ouvert',
        detail: match.title,
        status: 'done',
        openDocId: match.id,
      };
    }

    case 'delete_document': {
      const targetIds = resolveDeleteTargetIds(allDocs, args, activeDoc?.id ?? null);
      if (targetIds.length === 0) {
        return { id: makeActionId(), name, label: 'Aucun document à supprimer', status: 'warning' };
      }
      const removedSet = new Set(targetIds);
      const matches = allDocs.filter((d) => removedSet.has(d.id));
      const includesActive = Boolean(activeDoc && removedSet.has(activeDoc.id));
      const expiresAt = Date.now() + 60_000;
      rt.onSetNowMs?.(Date.now());

      if (rt.onReplaceDocs && (!includesActive || matches.length > 1 || !rt.onDeleteSingleDoc)) {
        const snapshotList = [...allDocs];
        rt.onReplaceDocs((prev) => prev.filter((d) => !removedSet.has(d.id)));
        if (includesActive) {
          rt.onCloseModal?.();
        }
        onToast(
          matches.length > 1
            ? `${matches.length} documents supprimés (restauration possible 1 min).`
            : `« ${matches[0].title} » supprimé (restauration possible 1 min).`
        );
        return {
          id: makeActionId(),
          name,
          label: matches.length > 1 ? `${matches.length} documents supprimés` : 'Document supprimé',
          detail: matches.length > 1 ? matches.map((m) => m.title).join(', ') : matches[0].title,
          status: 'done',
          undoDocsSnapshot: snapshotList,
          undoExpiresAt: expiresAt,
        };
      }

      if (rt.onDeleteSingleDoc && matches[0]) {
        onToast(`« ${matches[0].title} » supprimé (restauration possible 1 min).`);
        rt.onDeleteSingleDoc(matches[0].id);
        return {
          id: makeActionId(),
          name,
          label: 'Document supprimé',
          detail: matches[0].title,
          status: 'done',
        };
      }
      return null;
    }

    case 'restore_deleted_documents': {
      if (!rt.onRestoreRecentDeletion) {
        return { id: makeActionId(), name, label: 'Restauration indisponible', status: 'warning' };
      }
      if (!rt.recentDeletion || Date.now() > rt.recentDeletion.expiresAt) {
        return {
          id: makeActionId(),
          name,
          label: 'Aucune suppression récente (< 1 min)',
          status: 'warning',
        };
      }
      const reqIds = Array.isArray(args.docIds)
        ? args.docIds.map((x) => String(x || '').trim()).filter(Boolean)
        : undefined;
      const restoredCount = rt.onRestoreRecentDeletion(reqIds);
      if (restoredCount <= 0) {
        return {
          id: makeActionId(),
          name,
          label: 'Aucun document correspondant à restaurer',
          status: 'warning',
        };
      }
      return {
        id: makeActionId(),
        name,
        label: restoredCount > 1 ? `${restoredCount} documents restaurés` : 'Document restauré',
        status: 'done',
      };
    }

    case 'duplicate_document': {
      if (!targetDoc || !rt.onReplaceDocs) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const copy = buildDuplicateDoc(
        targetDoc,
        typeof args.newTitle === 'string' ? args.newTitle : undefined
      );
      const snapshotList = [...allDocs];
      rt.onReplaceDocs((prev) => [copy, ...prev]);
      onToast(`Copie créée : « ${copy.title} ».`);
      return {
        id: makeActionId(),
        name,
        label: 'Document dupliqué',
        detail: copy.title,
        status: 'done',
        openDocId: copy.id,
        undoDocsSnapshot: snapshotList,
      };
    }

    case 'toggle_star': {
      const starred = Boolean(args.starred);
      const ids = resolveStarTargetIds(allDocs, args, activeDoc?.id ?? null);
      if (ids.length === 0) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const idSet = new Set(ids);

      if (ids.length === 1 && activeDoc && ids[0] === activeDoc.id && rt.onUpdateActiveDoc) {
        const snapshot = activeDoc;
        commitDocUpdate({ ...activeDoc, starred, updatedAt: bumpIso(activeDoc) });
        onToast(starred ? 'Ajouté aux favoris.' : 'Retiré des favoris.');
        return {
          id: makeActionId(),
          name,
          label: starred ? 'Ajouté aux favoris' : 'Retiré des favoris',
          detail: activeDoc.title,
          status: 'done',
          undoSnapshot: snapshot,
        };
      }

      if (!rt.onReplaceDocs) {
        return { id: makeActionId(), name, label: 'Mise à jour indisponible', status: 'warning' };
      }
      const snapshotList = [...allDocs];
      const matches = allDocs.filter((d) => idSet.has(d.id));
      rt.onReplaceDocs((prev) =>
        prev.map((d) => (idSet.has(d.id) ? { ...d, starred, updatedAt: bumpIso(d) } : d))
      );
      onToast(
        matches.length > 1
          ? `${matches.length} documents ${starred ? 'ajoutés aux favoris' : 'retirés des favoris'}.`
          : starred
          ? 'Ajouté aux favoris.'
          : 'Retiré des favoris.'
      );
      return {
        id: makeActionId(),
        name,
        label:
          matches.length > 1
            ? `${matches.length} ${starred ? 'mis en favoris' : 'retirés des favoris'}`
            : starred
            ? 'Ajouté aux favoris'
            : 'Retiré des favoris',
        detail: matches.length === 1 ? matches[0].title : `${matches.length} documents`,
        status: 'done',
        undoDocsSnapshot: snapshotList,
      };
    }

    case 'rename_document': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const nextTitle = String(args.title || '').trim().slice(0, 120);
      if (!nextTitle) {
        return { id: makeActionId(), name, label: 'Titre invalide', status: 'warning' };
      }
      const snapshot = targetDoc;
      commitDocUpdate({
        ...targetDoc,
        title: nextTitle,
        hasCustomTitle: true,
        updatedAt: bumpIso(targetDoc),
      });
      if (isTargetActive) rt.onSetTitle?.(nextTitle);
      onToast(`Renommé en « ${nextTitle} ».`);
      return {
        id: makeActionId(),
        name,
        label: 'Document renommé',
        detail: nextTitle,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'change_category': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const nextCat = normalizeCategoryTag(String(args.category || 'Autre'));
      const snapshot = targetDoc;
      commitDocUpdate({ ...targetDoc, category: nextCat, updatedAt: new Date().toISOString() });
      onToast(`Catégorie : ${nextCat}.`);
      return {
        id: makeActionId(),
        name,
        label: 'Catégorie mise à jour',
        detail: nextCat,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'update_summary': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const nextSummary = String(args.summary || '').trim();
      if (!nextSummary) {
        return { id: makeActionId(), name, label: 'Résumé vide', status: 'warning' };
      }
      const snapshot = targetDoc;
      commitDocUpdate({ ...targetDoc, summary: nextSummary, updatedAt: new Date().toISOString() });
      onToast('Résumé mis à jour.');
      return {
        id: makeActionId(),
        name,
        label: 'Résumé mis à jour',
        detail: nextSummary.length > 72 ? `${nextSummary.slice(0, 72)}…` : nextSummary,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'add_tag': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const tag = String(args.tag || '').trim().slice(0, 32);
      if (!tag) return { id: makeActionId(), name, label: 'Tag vide', status: 'warning' };
      if (targetDoc.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) {
        return { id: makeActionId(), name, label: 'Tag déjà présent', detail: tag, status: 'warning' };
      }
      const snapshot = targetDoc;
      commitDocUpdate({ ...targetDoc, tags: [...targetDoc.tags, tag], updatedAt: new Date().toISOString() });
      onToast(`Tag ajouté : #${tag}`);
      return {
        id: makeActionId(),
        name,
        label: 'Tag ajouté',
        detail: `#${tag}`,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'remove_tag': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const tag = String(args.tag || '').trim().toLowerCase();
      if (!tag) return { id: makeActionId(), name, label: 'Tag vide', status: 'warning' };
      const nextTags = targetDoc.tags.filter((t) => t.toLowerCase() !== tag);
      if (nextTags.length === targetDoc.tags.length) {
        return { id: makeActionId(), name, label: 'Tag non présent', status: 'warning' };
      }
      const snapshot = targetDoc;
      commitDocUpdate({ ...targetDoc, tags: nextTags, updatedAt: new Date().toISOString() });
      onToast('Tag retiré.');
      return {
        id: makeActionId(),
        name,
        label: 'Tag retiré',
        detail: tag,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'add_action_item': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const item = String(args.item || '').trim().slice(0, 160);
      if (!item) return { id: makeActionId(), name, label: 'Tâche vide', status: 'warning' };
      const snapshot = targetDoc;
      commitDocUpdate({
        ...targetDoc,
        actionItems: [...targetDoc.actionItems, item],
        updatedAt: new Date().toISOString(),
      });
      onToast('Tâche ajoutée.');
      return {
        id: makeActionId(),
        name,
        label: 'Tâche ajoutée',
        detail: item,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'complete_action_item': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const idx = Number(args.index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= targetDoc.actionItems.length) {
        return { id: makeActionId(), name, label: 'Tâche introuvable', status: 'warning' };
      }
      const removed = targetDoc.actionItems[idx];
      const snapshot = targetDoc;
      commitDocUpdate({
        ...targetDoc,
        actionItems: targetDoc.actionItems.filter((_, i) => i !== idx),
        updatedAt: new Date().toISOString(),
      });
      onToast('Tâche marquée terminée.');
      return {
        id: makeActionId(),
        name,
        label: 'Tâche terminée',
        detail: removed,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'update_key_field': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const label = String(args.label || '').trim().slice(0, 60);
      const value = String(args.value || '').trim().slice(0, 160);
      if (!label || !value) {
        return { id: makeActionId(), name, label: 'Champ incomplet', status: 'warning' };
      }
      const snapshot = targetDoc;
      const existsIdx = targetDoc.keyFields.findIndex((f) => f.label.toLowerCase() === label.toLowerCase());
      const nextFields =
        existsIdx >= 0
          ? targetDoc.keyFields.map((f, i) => (i === existsIdx ? { label: f.label, value } : f))
          : [...targetDoc.keyFields, { label, value }];
      commitDocUpdate({ ...targetDoc, keyFields: nextFields, updatedAt: new Date().toISOString() });
      onToast(`Champ « ${label} » enregistré.`);
      return {
        id: makeActionId(),
        name,
        label: `${label} mis à jour`,
        detail: value,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'apply_filter':
    case 'rotate_page':
    case 'retouch_page': {
      if (!targetDoc || targetDoc.pages.length === 0) {
        return { id: makeActionId(), name, label: 'Aucune page image à retoucher', status: 'warning' };
      }
      const applyAll =
        name === 'retouch_page' || name === 'apply_filter' ? Boolean(args.applyToAllPages) : false;
      const targetIndexes = applyAll ? targetDoc.pages.map((_, idx) => idx) : [resolvedPageIdx];

      const nextLookOpt: ScanLook | undefined =
        args.look === 'bw' ? 'bw' : args.look === 'auto' ? 'auto' : undefined;
      const rawRot = name === 'rotate_page' ? Number(args.degrees) : Number(args.rotation);
      const rotDelta = rawRot === 180 ? 180 : rawRot === -90 ? 270 : rawRot === 90 ? 90 : 0;

      if (!nextLookOpt && rotDelta === 0) {
        return { id: makeActionId(), name, label: 'Aucune retouche précisée', status: 'warning' };
      }

      const snapshot = targetDoc;
      rt.onSetReprocessing?.(true);
      try {
        const nextPages = [...targetDoc.pages];
        for (const idx of targetIndexes) {
          const pg = nextPages[idx];
          if (!pg) continue;
          const targetLook = nextLookOpt ?? pg.look;
          const targetRot = (pg.rotation + rotDelta) % 360;
          const rendered = await renderPerspectiveScan({
            sourceUrl: pg.rawDataUrl,
            quad: pg.quad,
            look: targetLook,
            rotation: targetRot,
            maxEdge: 2300,
          });
          await decodeAndPreloadImage(rendered.dataUrl);

          let preservedTranslatedUrl = pg.translatedDataUrl;
          let preservedTranslatedBlocks = pg.translatedBlocks;
          let preservedTranslatedLang = pg.translatedLang;
          if (
            rotDelta === 0 &&
            pg.translatedBlocks?.length &&
            pg.ocrBlocks?.length &&
            pg.translatedLang
          ) {
            try {
              const rerenderedTrans = await renderTranslatedPageImage({
                baseDataUrl: rendered.dataUrl,
                originalBlocks: pg.ocrBlocks,
                translatedBlocks: pg.translatedBlocks,
              });
              await decodeAndPreloadImage(rerenderedTrans.dataUrl);
              preservedTranslatedUrl = rerenderedTrans.dataUrl;
              preservedTranslatedBlocks = rerenderedTrans.translatedBlocks;
            } catch {
              preservedTranslatedUrl = undefined;
              preservedTranslatedBlocks = undefined;
              preservedTranslatedLang = undefined;
            }
          } else if (rotDelta !== 0) {
            preservedTranslatedUrl = undefined;
            preservedTranslatedBlocks = undefined;
            preservedTranslatedLang = undefined;
          }

          nextPages[idx] = {
            ...pg,
            look: targetLook,
            rotation: targetRot,
            processedDataUrl: rendered.dataUrl,
            width: rendered.width,
            height: rendered.height,
            translatedDataUrl: preservedTranslatedUrl,
            translatedBlocks: preservedTranslatedBlocks,
            translatedLang: preservedTranslatedLang,
            ...(rotDelta !== 0 ? { ocrBlocks: [], ocrSource: undefined } : {}),
          };
        }

        commitDocUpdate({
          ...targetDoc,
          pages: nextPages,
          sizeBytes: nextPages.reduce(
            (sum, p) => sum + Math.round(((p.processedDataUrl || '').length * 3) / 4),
            0
          ),
          updatedAt: new Date().toISOString(),
        });
        if (isTargetActive && rotDelta !== 0) {
          rt.onSetShowTranslated?.(false);
        }
        const detail = [
          nextLookOpt === 'bw' ? 'Noir & Blanc' : nextLookOpt === 'auto' ? 'Original couleur' : '',
          rotDelta ? `Rotation ${rawRot === -90 ? '-90°' : rawRot === 180 ? '180°' : '+90°'}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        onToast(`${targetDoc.title} retouché (${detail}).`);
        return {
          id: makeActionId(),
          name,
          label: applyAll ? 'Toutes les pages retouchées' : 'Retouche appliquée',
          detail: detail || targetDoc.title,
          status: 'done',
          ...makeUndoFields(snapshot),
        };
      } catch {
        return { id: makeActionId(), name, label: 'Échec de la retouche', status: 'error' };
      } finally {
        rt.onSetReprocessing?.(false);
      }
    }

    case 'reorder_pages': {
      if (!targetDoc || targetDoc.pages.length <= 1) {
        return { id: makeActionId(), name, label: 'Document à une seule page', status: 'warning' };
      }
      const snapshot = targetDoc;
      let targetOrder: number[] = targetDoc.pages.map((_, i) => i + 1);
      if (args.reverse === true) {
        targetOrder = [...targetOrder].reverse();
      } else if (Array.isArray(args.order) && args.order.length > 0) {
        targetOrder = args.order.map((n) => Number(n));
      } else if (Number.isFinite(Number(args.moveFrom)) && Number.isFinite(Number(args.moveTo))) {
        const fromIdx = Math.max(0, Math.min(targetDoc.pages.length - 1, Math.round(Number(args.moveFrom)) - 1));
        const toIdx = Math.max(0, Math.min(targetDoc.pages.length - 1, Math.round(Number(args.moveTo)) - 1));
        const [moved] = targetOrder.splice(fromIdx, 1);
        targetOrder.splice(toIdx, 0, moved);
      }
      const { pages: nextPages, activeIdx } = applyOneBasedPageOrder(targetDoc.pages, targetOrder, resolvedPageIdx);
      commitDocUpdate({ ...targetDoc, pages: nextPages, updatedAt: new Date().toISOString() });
      if (isTargetActive) rt.onSetPageIdx?.(activeIdx);
      onToast('Ordre des pages mis à jour.');
      return {
        id: makeActionId(),
        name,
        label: 'Pages réorganisées',
        detail: `${nextPages.length} pages`,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'delete_pages': {
      if (!targetDoc || targetDoc.pages.length === 0) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const nums = Array.isArray(args.pageNumbers)
        ? args.pageNumbers.map((n) => Number(n)).filter(Number.isFinite)
        : [];
      if (nums.length === 0) {
        return { id: makeActionId(), name, label: 'Aucune page spécifiée', status: 'warning' };
      }
      const { pages: remaining, activeIdx, removedCount } = removeOneBasedPages(targetDoc.pages, nums, resolvedPageIdx);
      if (removedCount === 0) {
        return { id: makeActionId(), name, label: 'Numéro de page invalide', status: 'warning' };
      }
      if (remaining.length === 0) {
        if (rt.onReplaceDocs) {
          const snapshotList = [...allDocs];
          rt.onReplaceDocs((prev) => prev.filter((d) => d.id !== targetDoc.id));
          const expiresAt = Date.now() + 60_000;
          rt.onSetNowMs?.(Date.now());
          onToast(`« ${targetDoc.title} » supprimé (restauration possible 1 min).`);
          if (isTargetActive) rt.onCloseModal?.();
          return {
            id: makeActionId(),
            name,
            label: 'Document complet supprimé',
            detail: targetDoc.title,
            status: 'done',
            undoDocsSnapshot: snapshotList,
            undoExpiresAt: expiresAt,
          };
        }
        rt.onConfirmDeleteLastPage?.();
        return {
          id: makeActionId(),
          name,
          label: 'Confirmation demandée',
          status: 'warning',
        };
      }
      const snapshot = targetDoc;
      const nextOcr = remaining.flatMap((p) => (p.ocrBlocks || []).map((b) => b.text)).join('\n').trim();
      commitDocUpdate({
        ...targetDoc,
        pages: remaining,
        ocrText: nextOcr || targetDoc.ocrText,
        sizeBytes: remaining.reduce((s, p) => s + Math.round(((p.processedDataUrl || '').length * 3) / 4), 0),
        updatedAt: new Date().toISOString(),
      });
      if (isTargetActive) rt.onSetPageIdx?.(activeIdx);
      onToast(`${removedCount} page${removedCount > 1 ? 's' : ''} supprimée${removedCount > 1 ? 's' : ''}.`);
      return {
        id: makeActionId(),
        name,
        label: `${removedCount} page${removedCount > 1 ? 's' : ''} supprimée${removedCount > 1 ? 's' : ''}`,
        detail: `${remaining.length} page${remaining.length > 1 ? 's' : ''} restante${remaining.length > 1 ? 's' : ''}`,
        status: 'done',
        ...makeUndoFields(snapshot),
      };
    }

    case 'merge_document_pages': {
      const targetMergeDoc =
        (typeof args.targetDocId === 'string' && args.targetDocId.trim()
          ? allDocs.find((d) => d.id === String(args.targetDocId).trim())
          : activeDoc) ?? null;
      const sourceId = String(args.sourceDocId || '').trim();
      const source = allDocs.find((d) => d.id === sourceId && (!targetMergeDoc || d.id !== targetMergeDoc.id));
      if (!targetMergeDoc || !source || source.pages.length === 0) {
        return { id: makeActionId(), name, label: 'Documents à fusionner introuvables', status: 'warning' };
      }
      const snapshot = targetMergeDoc;
      const clonedPages = source.pages.map((p, i) => ({
        ...p,
        id: `${p.id}-merged-${Date.now()}-${i}`,
      }));
      const nextPages = [...targetMergeDoc.pages, ...clonedPages];
      const mergedDoc: ScannedDocument = {
        ...targetMergeDoc,
        pages: nextPages,
        ocrText: [targetMergeDoc.ocrText, source.ocrText].filter(Boolean).join('\n\n'),
        sizeBytes: nextPages.reduce((s, p) => s + Math.round(((p.processedDataUrl || '').length * 3) / 4), 0),
        updatedAt: new Date().toISOString(),
      };
      if (activeDoc && targetMergeDoc.id === activeDoc.id && rt.onUpdateActiveDoc) {
        rt.onUpdateActiveDoc(mergedDoc);
      } else if (rt.onReplaceDocs) {
        rt.onReplaceDocs((prev) => prev.map((d) => (d.id === mergedDoc.id ? mergedDoc : d)));
      }
      onToast(`${clonedPages.length} page${clonedPages.length > 1 ? 's' : ''} ajoutée${clonedPages.length > 1 ? 's' : ''} à « ${targetMergeDoc.title} ».`);
      return {
        id: makeActionId(),
        name,
        label: `${clonedPages.length} page${clonedPages.length > 1 ? 's' : ''} fusionnée${clonedPages.length > 1 ? 's' : ''}`,
        detail: `${source.title} → ${targetMergeDoc.title}`,
        status: 'done',
        undoSnapshot: activeDoc && targetMergeDoc.id === activeDoc.id ? snapshot : undefined,
        undoDocsSnapshot: !activeDoc || targetMergeDoc.id !== activeDoc.id ? [...allDocs] : undefined,
      };
    }

    case 'translate_document':
    case 'translate_all_pages': {
      if (!targetDoc || targetDoc.pages.length === 0 || !rt.onPatchDocument) {
        return { id: makeActionId(), name, label: 'Traduction visuelle indisponible', status: 'warning' };
      }
      const rawLang = String(args.language || 'Anglais').trim();
      const matched = filterLanguages(rawLang)[0];
      const language = matched ? matched.name : rawLang || 'Anglais';
      const pagesToTranslate = name === 'translate_all_pages' ? targetDoc.pages : targetPage ? [targetPage] : [targetDoc.pages[0]];
      if (isTargetActive) rt.onSetDrawer?.('none');
      void (async () => {
        for (const pg of pagesToTranslate) {
          await rt.startPageTranslation({
            doc: targetDoc,
            pageId: pg.id,
            targetLanguage: language,
            existingCategories: rt.existingCategories,
            galleryContext: rt.galleryContext,
            onPromotedDocs: rt.onPromotedDocs,
            onPatchDocument: rt.onPatchDocument!,
            onToast,
            onRevealReady: (readyDocId, readyPageId) => {
              if (isTargetActive && readyDocId === targetDoc.id && targetPage?.id === readyPageId) {
                rt.onSetShowTranslated?.(true);
              }
            },
          });
        }
      })();
      return {
        id: makeActionId(),
        name,
        label:
          pagesToTranslate.length > 1
            ? `Traduction (${pagesToTranslate.length} pages)`
            : `Traduction vers ${language}`,
        detail: targetDoc.title,
        status: 'done',
        openDocId: !isTargetActive ? targetDoc.id : undefined,
      };
    }

    case 'toggle_translation_view': {
      if (!targetDoc || !targetPage?.translatedDataUrl) {
        return {
          id: makeActionId(),
          name,
          label: 'Aucune traduction disponible',
          detail: 'Demandez d’abord de traduire ce document.',
          status: 'warning',
        };
      }
      const wantTranslated = args.mode === 'translated';
      if (isTargetActive && rt.onSetShowTranslated) {
        rt.onSetShowTranslated(wantTranslated);
      } else {
        rt.onCloseModal?.();
        rt.onOpenDocument?.(targetDoc.id, resolvedPageIdx);
      }
      return {
        id: makeActionId(),
        name,
        label: wantTranslated ? 'Vue traduite affichée' : 'Vue originale affichée',
        status: 'done',
      };
    }

    case 'switch_panel': {
      const p = String(args.panel || 'none') as 'none' | 'retouch' | 'translate' | 'insights' | 'export';
      const allowed = ['none', 'retouch', 'translate', 'insights', 'export'] as const;
      if (!allowed.includes(p)) return null;
      if (rt.onSetDrawer) {
        rt.onSetDrawer(p);
        const labels = {
          none: 'Panneau fermé',
          retouch: 'Retoucher',
          translate: 'Traduire',
          insights: 'Analyser',
          export: 'Exporter',
        };
        return {
          id: makeActionId(),
          name,
          label: p === 'none' ? 'Panneau fermé' : `Panneau ${labels[p]} ouvert`,
          status: 'done',
        };
      }
      if (targetDoc) {
        rt.onCloseModal?.();
        rt.onOpenDocument?.(targetDoc.id);
        return { id: makeActionId(), name, label: 'Document ouvert', detail: targetDoc.title, status: 'done', openDocId: targetDoc.id };
      }
      return null;
    }

    case 'go_to_page': {
      if (!targetDoc || targetDoc.pages.length === 0) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const pageNum = Math.round(Number(args.pageNumber));
      if (!Number.isFinite(pageNum) || pageNum < 1 || pageNum > targetDoc.pages.length) {
        return {
          id: makeActionId(),
          name,
          label: 'Page hors limites',
          detail: `Ce document compte ${targetDoc.pages.length} page(s).`,
          status: 'warning',
        };
      }
      if (isTargetActive && rt.onSetPageIdx) {
        rt.onSetPageIdx(pageNum - 1);
      } else {
        rt.onCloseModal?.();
        rt.onOpenDocument?.(targetDoc.id, pageNum - 1);
      }
      return {
        id: makeActionId(),
        name,
        label: `Page ${pageNum}/${targetDoc.pages.length} affichée`,
        detail: targetDoc.title,
        status: 'done',
      };
    }

    case 'export_pdf': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const wantTrans =
        typeof args.useTranslated === 'boolean'
          ? args.useTranslated
          : isTargetActive
          ? Boolean(rt.activeShowTranslated)
          : Boolean(targetPage?.translatedDataUrl);
      try {
        const { blob, filename } = await generateDocumentPdf(targetDoc, wantTrans);
        triggerBlobDownload(blob, filename);
        onToast(`PDF avec texte sélectionnable téléchargé (${filename}).`);
        if (isTargetActive) rt.onSetDrawer?.('none');
        return {
          id: makeActionId(),
          name,
          label: 'PDF HD exporté',
          detail: targetDoc.title,
          status: 'done',
        };
      } catch {
        return { id: makeActionId(), name, label: 'Erreur export PDF', status: 'error' };
      }
    }

    case 'export_image': {
      if (!targetDoc || !targetPage) {
        return { id: makeActionId(), name, label: 'Export image indisponible', status: 'warning' };
      }
      const rawFmt = String(args.format || 'jpg').toLowerCase();
      const fmt: ExportImageFormat = rawFmt === 'png' || rawFmt === 'webp' ? rawFmt : 'jpg';
      const imgUrl =
        (isTargetActive && rt.activeShowTranslated ? targetPage.translatedDataUrl : undefined) ||
        targetPage.processedDataUrl ||
        targetPage.rawDataUrl;
      if (!imgUrl) {
        return { id: makeActionId(), name, label: 'Image introuvable', status: 'warning' };
      }
      try {
        const result = await exportImageInFormat(imgUrl, targetDoc.title, fmt, fmt === 'jpg');
        onToast(
          result.mode === 'shared'
            ? `Image ${result.actualFormat.toUpperCase()} prête à enregistrer.`
            : `Exporté en ${result.actualFormat.toUpperCase()} (${result.filename}).`
        );
        return {
          id: makeActionId(),
          name,
          label: `Image ${fmt.toUpperCase()} exportée`,
          detail: targetDoc.title,
          status: 'done',
        };
      } catch {
        return { id: makeActionId(), name, label: 'Export image impossible', status: 'error' };
      }
    }

    case 'copy_text': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const scope = String(args.scope || 'current');
      const translatedBlocksText = targetPage?.translatedBlocks?.map((b) => b.text).join('\n') || '';
      const originalText = targetDoc.ocrText || targetPage?.ocrBlocks.map((b) => b.text).join('\n') || '';
      const text =
        scope === 'translated' && translatedBlocksText
          ? translatedBlocksText
          : scope === 'original'
          ? originalText
          : (isTargetActive && rt.activeShowTranslated && translatedBlocksText) || originalText;
      if (!text.trim()) {
        return { id: makeActionId(), name, label: 'Aucun texte à copier', status: 'warning' };
      }
      const ok = await copyTextSafely(text);
      if (ok) {
        if (isTargetActive && rt.onSetCopied) {
          rt.onSetCopied(true);
          window.setTimeout(() => rt.onSetCopied?.(false), 1800);
        }
        onToast('Texte copié dans le presse-papiers.');
        return {
          id: makeActionId(),
          name,
          label: 'Texte copié',
          detail: `${text.length} caractères`,
          status: 'done',
        };
      }
      return { id: makeActionId(), name, label: 'Copie automatique bloquée', status: 'warning' };
    }

    case 'copy_structured_brief': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const brief = buildStructuredBrief(targetDoc, Boolean(args.includeFullText));
      const ok = await copyTextSafely(brief);
      if (ok) {
        onToast('Fiche structurée copiée.');
        return {
          id: makeActionId(),
          name,
          label: 'Fiche structurée copiée',
          detail: targetDoc.title,
          status: 'done',
        };
      }
      return { id: makeActionId(), name, label: 'Copie bloquée par le navigateur', status: 'warning' };
    }

    case 'save_to_drive': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const token = rt.onEnsureGoogleToken ? await rt.onEnsureGoogleToken() : null;
      if (!token) {
        if (isTargetActive) rt.onSetDrawer?.('export');
        return {
          id: makeActionId(),
          name,
          label: 'Connexion Google annulée',
          detail: 'Connectez votre compte Google pour enregistrer sur Drive.',
          status: 'warning',
        };
      }
      if (isTargetActive && args.openFolderPicker !== false && rt.onSetShowDrivePicker) {
        rt.onSetDrawer?.('export');
        rt.onSetShowDrivePicker(true);
        return {
          id: makeActionId(),
          name,
          label: 'Sélecteur Google Drive ouvert',
          detail: 'Choisissez le dossier de destination',
          status: 'done',
        };
      }
      try {
        let base64 = '';
        let filename = `${targetDoc.title || 'document'}.pdf`;
        let mimeType = 'application/pdf';
        if (targetDoc.pages.length > 0) {
          const pdf = await generateDocumentPdf(targetDoc, Boolean(isTargetActive && rt.activeShowTranslated));
          base64 = pdf.base64;
          filename = pdf.filename;
        } else if (targetDoc.originalBase64) {
          base64 = targetDoc.originalBase64;
          filename = targetDoc.originalFileName || filename;
          mimeType = targetDoc.mimeType || mimeType;
        } else {
          throw new Error('Aucun contenu exportable.');
        }
        const driveRes = await uploadFileToDrive({
          accessToken: token,
          filename,
          mimeType,
          base64,
        });
        if (driveRes.status === 401) {
          rt.onUnauthorized?.();
          return { id: makeActionId(), name, label: 'Session Google expirée', status: 'warning' };
        }
        if (driveRes.error || !driveRes.data) {
          throw new Error(driveRes.error || 'Échec d’enregistrement Drive.');
        }
        onToast(`« ${filename} » enregistré dans Mon Drive.`);
        return {
          id: makeActionId(),
          name,
          label: 'Enregistré sur Google Drive',
          detail: filename,
          status: 'done',
        };
      } catch (err) {
        if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
          rt.onUnauthorized?.();
        }
        return { id: makeActionId(), name, label: 'Échec d’enregistrement Drive', status: 'error' };
      }
    }

    case 'open_gmail_draft': {
      if (!targetDoc) {
        return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
      }
      const token = rt.onEnsureGoogleToken ? await rt.onEnsureGoogleToken() : null;
      if (!token) {
        if (isTargetActive) rt.onSetDrawer?.('export');
        return {
          id: makeActionId(),
          name,
          label: 'Connexion Google requise',
          detail: 'Connectez votre compte Google pour créer le brouillon Gmail.',
          status: 'warning',
        };
      }
      try {
        const useTrans = Boolean(isTargetActive && rt.activeShowTranslated);
        const subject =
          (typeof args.subject === 'string' && args.subject.trim()) ||
          `Document numérisé : ${targetDoc.title}`;
        const body =
          (typeof args.body === 'string' && args.body.trim()) ||
          `${targetDoc.summary ? `${targetDoc.summary}\n\n` : ''}Veuillez trouver ci-joint « ${targetDoc.title} ».`;
        let attachments: Array<{ base64: string; filename: string; mimeType: string }> = [];
        if (targetDoc.pages.length > 0) {
          const pdf = await generateDocumentPdf(targetDoc, useTrans, 1650);
          const safePdfBase64 =
            pdf.base64.length > 10_000_000
              ? (await toJpegDataUrl(targetDoc.pages[0].processedDataUrl, 1400, 0.84)).base64
              : pdf.base64;
          const isFallbackJpg = pdf.base64.length > 10_000_000;
          attachments = [
            {
              base64: safePdfBase64,
              filename: isFallbackJpg ? `${targetDoc.title || 'document'}.jpg` : pdf.filename,
              mimeType: isFallbackJpg ? 'image/jpeg' : 'application/pdf',
            },
          ];
        } else if (targetDoc.originalBase64) {
          attachments = [
            {
              base64: targetDoc.originalBase64,
              filename: targetDoc.originalFileName || `${targetDoc.title}.pdf`,
              mimeType: targetDoc.mimeType || 'application/pdf',
            },
          ];
        }
        const draft = await createGmailDraftWithAttachment({
          accessToken: token,
          to: typeof args.to === 'string' && args.to.trim() ? args.to.trim() : '',
          subject,
          body,
          userEmail: '',
          attachments,
        });
        if (draft.status === 401) {
          rt.onUnauthorized?.();
          return { id: makeActionId(), name, label: 'Session Google expirée', status: 'warning' };
        }
        if (draft.error) {
          throw new Error(draft.error);
        }
        const platform = detectMobilePlatform();
        if (platform !== 'desktop') {
          window.location.href = buildGmailMobileAppUrl(platform);
        } else {
          const composeId = draft.messageId || '';
          const webDraftUrl =
            typeof draft.openUrl === 'string' && draft.openUrl.startsWith('https://mail.google.com/')
              ? draft.openUrl
              : composeId
              ? `https://mail.google.com/mail/u/0/#inbox?compose=${encodeURIComponent(composeId)}`
              : 'https://mail.google.com/';
          window.open(webDraftUrl, '_blank', 'noopener,noreferrer');
        }
        onToast('Brouillon Gmail créé avec le document joint.');
        return {
          id: makeActionId(),
          name,
          label: 'Brouillon Gmail ouvert',
          detail: typeof args.to === 'string' && args.to ? `Pour : ${args.to}` : 'PDF joint prêt',
          status: 'done',
        };
      } catch (err) {
        if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
          rt.onUnauthorized?.();
        }
        return { id: makeActionId(), name, label: 'Erreur Gmail', status: 'error' };
      }
    }

    case 'propose_retake': {
      const reqDocId = typeof args.docId === 'string' ? args.docId.trim() : '';
      const match =
        (reqDocId ? allDocs.find((d) => d.id === reqDocId) : null) ||
        activeDoc ||
        allDocs.find((d) => assessDocumentQuality(d).flaggedPages.length > 0) ||
        allDocs[0];
      if (!match) {
        return { id: makeActionId(), name, label: 'Aucun document à reprendre', status: 'warning' };
      }
      const total = match.pages.length;
      const fallbackFlagged = assessDocumentQuality(match).flaggedPages[0];
      const pageNumber =
        Number.isFinite(reqPageNum) && reqPageNum >= 1 && reqPageNum <= Math.max(1, total)
          ? Math.round(reqPageNum)
          : activeDoc && match.id === activeDoc.id && total > 1
          ? fallbackFlagged?.pageNumber ?? pIdx + 1
          : fallbackFlagged?.pageNumber ?? 1;
      const pageIndex = Math.max(0, pageNumber - 1);
      if (activeDoc && match.id === activeDoc.id && pageIndex < total) {
        rt.onSetPageIdx?.(pageIndex);
      }
      const reason = String(
        args.reason ||
          fallbackFlagged?.reason ||
          'Lisibilité incertaine — reprenez cette capture pour obtenir un résultat net.'
      );
      return {
        id: makeActionId(),
        name,
        label: total > 1 ? `Page ${pageNumber} de « ${match.title} »` : `« ${match.title} » à refaire`,
        detail: reason,
        status: 'warning',
        retakeRequest: {
          mode: 'retake',
          docId: match.id,
          docTitle: match.title,
          pageIndex,
          pageNumber,
          totalPages: total,
          reason,
          isSinglePage: total <= 1,
        },
      };
    }

    case 'propose_add_page': {
      const reqDocId = typeof args.docId === 'string' ? args.docId.trim() : '';
      const match =
        (reqDocId ? allDocs.find((d) => d.id === reqDocId) : null) ||
        activeDoc ||
        allDocs[0];
      if (!match) {
        return { id: makeActionId(), name, label: 'Aucun document cible', status: 'warning' };
      }
      const total = match.pages.length;
      const nextPageNumber = total + 1;
      const reason = String(
        args.reason ||
          `Prenez une photo (ou importez une image) pour ajouter la page ${nextPageNumber} à « ${match.title} ».`
      );
      return {
        id: makeActionId(),
        name,
        label: `Ajouter une page à « ${match.title} »`,
        detail: `Prochaine page : ${nextPageNumber}`,
        status: 'done',
        retakeRequest: {
          mode: 'append_page',
          docId: match.id,
          docTitle: match.title,
          pageIndex: total,
          pageNumber: nextPageNumber,
          totalPages: total,
          reason,
          isSinglePage: false,
          addedCount: 0,
        },
      };
    }

    case 'audit_quality': {
      const scope = args.scope === 'current' && activeDoc ? 'current' : 'gallery';
      if (scope === 'current' && activeDoc) {
        const report = assessDocumentQuality(activeDoc);
        if (report.flaggedPages.length === 0) {
          return {
            id: makeActionId(),
            name,
            label: 'Document net et lisible',
            detail: `Score ${report.averageScore}/100`,
            status: 'done',
          };
        }
        const worst = report.flaggedPages[0];
        rt.onSetPageIdx?.(worst.pageIndex);
        return {
          id: makeActionId(),
          name,
          label: activeDoc.pages.length > 1 ? `Page ${worst.pageNumber} peu lisible` : 'Lisibilité faible détectée',
          detail: worst.reason,
          status: 'warning',
          retakeRequest: {
            docId: activeDoc.id,
            docTitle: activeDoc.title,
            pageIndex: worst.pageIndex,
            pageNumber: worst.pageNumber,
            totalPages: activeDoc.pages.length,
            reason: worst.reason,
            isSinglePage: activeDoc.pages.length <= 1,
          },
        };
      }

      const allFlagged = assessGalleryQuality(allDocs);
      if (allFlagged.length === 0) {
        return {
          id: makeActionId(),
          name,
          label: 'Audit complet : tous les scans sont nets',
          detail: `${allDocs.length} document${allDocs.length > 1 ? 's' : ''} vérifié${allDocs.length > 1 ? 's' : ''}`,
          status: 'done',
        };
      }
      const worst = allFlagged[0];
      return {
        id: makeActionId(),
        name,
        label: `${allFlagged.length} page${allFlagged.length > 1 ? 's' : ''} à vérifier`,
        detail: `${worst.docTitle} · page ${worst.pageNumber}`,
        status: 'warning',
        retakeRequest: {
          docId: worst.docId,
          docTitle: worst.docTitle,
          pageIndex: worst.pageIndex,
          pageNumber: worst.pageNumber,
          totalPages: worst.totalPages,
          reason: worst.reason,
          isSinglePage: worst.totalPages <= 1,
        },
      };
    }

    default:
      return null;
  }
}
