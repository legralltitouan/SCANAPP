import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  AlertTriangle,
  ArrowUpDown,
  Camera,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Send,
  Square,
  Star,
  Tag,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type { ExecutedChatAction, ScannedDocument } from '../types';
import {
  assessDocumentQuality,
  assessGalleryQuality,
  moveDocumentPosition,
  reorderGalleryByIds,
  replacePageInDocument,
  type FlaggedPageSummary,
} from '../utils/documentQuality';
import { normalizeCategoryTag } from '../utils/scannerMath';
import { buildQualityContext, buildRichGalleryContext } from '../utils/galleryChatHelpers';
import { type GalleryDocSummary, useDocumentTasks } from '../context/DocumentTasksContext';
import { extractMentionedDocuments } from '../utils/chatDocLinks';
import { GeminiSparkle } from './BrandIcons';
import { ChatCameraRetakeCard, type RetakeReplacementPayload } from './ChatCameraRetakeCard';
import { ChatDocumentCard } from './ChatDocumentCard';

const GALLERY_CHAT_KEY = '__gallery__';

const SYNTHETIC_GALLERY_DOC: ScannedDocument = {
  id: GALLERY_CHAT_KEY,
  title: 'Toute la galerie',
  category: 'Tous',
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  sourceType: 'scan',
  mimeType: 'application/pdf',
  sizeBytes: 0,
  pages: [],
  ocrText: '',
  summary: '',
  language: 'Français',
  keyFields: [],
  actionItems: [],
  tags: [],
};

interface GalleryAssistantModalProps {
  open: boolean;
  docs: ScannedDocument[];
  existingCategories: string[];
  galleryContext: GalleryDocSummary[];
  onClose: () => void;
  onReplaceDocs: (updater: (prev: ScannedDocument[]) => ScannedDocument[]) => void;
  onOpenDocument: (docId: string, pageIndex?: number) => void;
  onToast: (message: string, tone?: 'ok' | 'error') => void;
}

export const GalleryAssistantModal: React.FC<GalleryAssistantModalProps> = ({
  open,
  docs,
  existingCategories,
  galleryContext,
  onClose,
  onReplaceDocs,
  onOpenDocument,
  onToast,
}) => {
  const {
    getChatState,
    sendChatQuestion,
    stopChat,
    appendAssistantActionMessage,
    markRetakeResolved,
  } = useDocumentTasks();

  const chatState = getChatState(GALLERY_CHAT_KEY);
  const chatMessages = chatState.messages;
  const chatLoading = chatState.loading;

  const [input, setInput] = useState('');
  const [undoneActionIds, setUndoneActionIds] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const chatEndRef = useRef<HTMLDivElement>(null);
  const docsRef = useRef(docs);
  docsRef.current = docs;

  const flaggedGalleryPages = useMemo(() => assessGalleryQuality(docs), [docs]);

  const hasActiveRestoreTimer = useMemo(
    () =>
      chatMessages.some((m) =>
        m.actions?.some(
          (a) => a.undoExpiresAt && !undoneActionIds[a.id] && a.undoExpiresAt > nowMs
        )
      ),
    [chatMessages, undoneActionIds, nowMs]
  );

  useEffect(() => {
    if (!open || !hasActiveRestoreTimer) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, hasActiveRestoreTimer]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (open && chatMessages.length > 0) {
      chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [open, chatMessages.length, chatLoading]);

  const makeActionId = () => `gact-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const handleOpenInlineRetakeFor = (flagged: FlaggedPageSummary) => {
    const targetDoc = docsRef.current.find((d) => d.id === flagged.docId);
    if (!targetDoc) return;
    const actionId = makeActionId();
    const isSingle = targetDoc.pages.length <= 1;
    appendAssistantActionMessage(
      GALLERY_CHAT_KEY,
      isSingle
        ? `Le document **${targetDoc.title}** semble difficile à lire — ${flagged.reason}. Vous pouvez le refaire directement ci-dessous.`
        : `La **page ${flagged.pageNumber}/${flagged.totalPages}** de **${targetDoc.title}** semble difficile à lire — ${flagged.reason}. Refaites-la ci-dessous :`,
      {
        id: actionId,
        name: 'propose_retake',
        label: isSingle
          ? `Reprendre « ${targetDoc.title} »`
          : `Reprendre page ${flagged.pageNumber} de « ${targetDoc.title} »`,
        detail: flagged.reason,
        status: 'warning',
        retakeRequest: {
          docId: targetDoc.id,
          docTitle: targetDoc.title,
          pageIndex: flagged.pageIndex,
          pageNumber: flagged.pageNumber,
          totalPages: targetDoc.pages.length,
          reason: flagged.reason,
          isSinglePage: isSingle,
        },
      }
    );
  };

  const handleApplyReplacement = (
    docId: string,
    pageIndex: number,
    payload: RetakeReplacementPayload,
    actionId: string
  ) => {
    onReplaceDocs((prev) =>
      prev.map((d) => (d.id === docId ? replacePageInDocument(d, pageIndex, payload) : d))
    );
    markRetakeResolved(
      GALLERY_CHAT_KEY,
      actionId,
      `Score ${payload.quality.score}/100 · ${payload.quality.wordCount} mots`
    );
    onToast('Page remplacée et réanalysée avec succès.');
  };

  const executeGalleryAction = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<ExecutedChatAction | null> => {
    const currentDocs = docsRef.current;

    switch (name) {
      case 'sort_gallery': {
        const ids = Array.isArray(args.orderedDocIds)
          ? args.orderedDocIds.map((x) => String(x))
          : [];
        const sortLabel = String(args.sortLabel || 'Tri personnalisé').trim();
        if (ids.length === 0) {
          return {
            id: makeActionId(),
            name,
            label: 'Ordre non précisé',
            status: 'warning',
          };
        }
        const snapshot = [...currentDocs];
        const reordered = reorderGalleryByIds(currentDocs, ids);
        onReplaceDocs(() => reordered);
        onToast(`Galerie triée : ${sortLabel}`);
        return {
          id: makeActionId(),
          name,
          label: 'Galerie réorganisée',
          detail: sortLabel,
          status: 'done',
          undoDocsSnapshot: snapshot,
        };
      }

      case 'move_document_position': {
        const docId = String(args.docId || '').trim();
        const pos = Number(args.targetPosition);
        const match = currentDocs.find((d) => d.id === docId);
        if (!match || !Number.isFinite(pos)) {
          return {
            id: makeActionId(),
            name,
            label: 'Document introuvable',
            status: 'warning',
          };
        }
        const snapshot = [...currentDocs];
        const targetIdx = Math.max(0, Math.min(currentDocs.length - 1, Math.round(pos) - 1));
        const moved = moveDocumentPosition(currentDocs, docId, targetIdx);
        onReplaceDocs(() => moved);
        onToast(`« ${match.title} » déplacé en position ${targetIdx + 1}.`);
        return {
          id: makeActionId(),
          name,
          label: `Déplacé en position ${targetIdx + 1}`,
          detail: match.title,
          status: 'done',
          undoDocsSnapshot: snapshot,
        };
      }

      case 'batch_categorize': {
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
          return { id: makeActionId(), name, label: 'Aucun classement appliqué', status: 'warning' };
        }
        const snapshot = [...currentDocs];
        onReplaceDocs((prev) =>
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
          undoDocsSnapshot: snapshot,
        };
      }

      case 'delete_document': {
        const rawIds = [
          ...(Array.isArray(args.docIds) ? args.docIds.map((x) => String(x || '').trim()) : []),
          typeof args.docId === 'string' ? args.docId.trim() : '',
        ].filter(Boolean);
        const targetIdSet = new Set(rawIds);
        const matches = currentDocs.filter((d) => targetIdSet.has(d.id));
        if (matches.length === 0) {
          return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
        }
        const snapshot = [...currentDocs];
        const removedSet = new Set(matches.map((m) => m.id));
        onReplaceDocs((prev) => prev.filter((d) => !removedSet.has(d.id)));
        const expiresAt = Date.now() + 60_000;
        setNowMs(Date.now());
        onToast(
          matches.length > 1
            ? `${matches.length} documents supprimés (restauration possible 1 min).`
            : `« ${matches[0].title} » supprimé (restauration possible 1 min).`
        );
        return {
          id: makeActionId(),
          name,
          label:
            matches.length > 1
              ? `${matches.length} documents supprimés`
              : 'Document supprimé',
          detail:
            matches.length > 1
              ? matches.map((m) => m.title).join(', ')
              : matches[0].title,
          status: 'done',
          undoDocsSnapshot: snapshot,
          undoExpiresAt: expiresAt,
        };
      }

      case 'open_document': {
        const docId = String(args.docId || '').trim();
        const match = currentDocs.find((d) => d.id === docId);
        if (!match) {
          return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
        }
        onClose();
        onOpenDocument(match.id);
        return {
          id: makeActionId(),
          name,
          label: 'Document ouvert',
          detail: match.title,
          status: 'done',
          openDocId: match.id,
        };
      }

      case 'toggle_star': {
        const docId = String(args.docId || '').trim();
        const match = currentDocs.find((d) => d.id === docId);
        if (!match) {
          return { id: makeActionId(), name, label: 'Document introuvable', status: 'warning' };
        }
        const starred = Boolean(args.starred);
        const snapshot = [...currentDocs];
        onReplaceDocs((prev) =>
          prev.map((d) =>
            d.id === match.id
              ? { ...d, starred, updatedAt: new Date().toISOString() }
              : d
          )
        );
        return {
          id: makeActionId(),
          name,
          label: starred ? 'Ajouté aux favoris' : 'Retiré des favoris',
          detail: match.title,
          status: 'done',
          undoDocsSnapshot: snapshot,
        };
      }

      case 'propose_retake': {
        const docId = String(args.docId || '').trim();
        const match =
          currentDocs.find((d) => d.id === docId) ||
          currentDocs.find((d) => assessDocumentQuality(d).flaggedPages.length > 0) ||
          currentDocs[0];
        if (!match) {
          return { id: makeActionId(), name, label: 'Aucun document à reprendre', status: 'warning' };
        }
        const total = match.pages.length;
        const reqNum = Number(args.pageNumber);
        const fallbackFlagged = assessDocumentQuality(match).flaggedPages[0];
        const pageNumber =
          Number.isFinite(reqNum) && reqNum >= 1 && reqNum <= Math.max(1, total)
            ? Math.round(reqNum)
            : fallbackFlagged?.pageNumber || 1;
        const pageIndex = Math.max(0, pageNumber - 1);
        const reason = String(args.reason || fallbackFlagged?.reason || 'Scan à refaire pour améliorer la netteté.');
        return {
          id: makeActionId(),
          name,
          label: total > 1 ? `Page ${pageNumber} de « ${match.title} »` : `« ${match.title} » à refaire`,
          detail: reason,
          status: 'warning',
          retakeRequest: {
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

      case 'audit_quality': {
        const allFlagged = assessGalleryQuality(currentDocs);
        if (allFlagged.length === 0) {
          return {
            id: makeActionId(),
            name,
            label: 'Audit complet : tous les scans sont nets',
            detail: `${currentDocs.length} document${currentDocs.length > 1 ? 's' : ''} vérifié${currentDocs.length > 1 ? 's' : ''}`,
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
  };

  const handleUndoAction = (act: ExecutedChatAction) => {
    if (!act.undoDocsSnapshot || undoneActionIds[act.id]) return;
    if (act.undoExpiresAt && Date.now() > act.undoExpiresAt) {
      onToast('Délai de restauration de 60 secondes expiré.', 'error');
      return;
    }
    onReplaceDocs(() => act.undoDocsSnapshot!);
    setUndoneActionIds((prev) => ({ ...prev, [act.id]: true }));
    onToast(act.name === 'delete_document' ? 'Document restauré.' : 'Modification annulée.');
  };

  const sendQuestion = (promptText: string) => {
    if (chatLoading || !promptText.trim()) return;
    void sendChatQuestion({
      doc: SYNTHETIC_GALLERY_DOC,
      question: promptText,
      galleryContext: buildRichGalleryContext(docsRef.current),
      qualityContext: buildQualityContext(docsRef.current),
      isGalleryMode: true,
      onAction: executeGalleryAction,
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (chatLoading) {
      stopChat(GALLERY_CHAT_KEY);
      return;
    }
    const q = input.trim();
    if (!q) return;
    setInput('');
    sendQuestion(q);
  };

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs"
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="Assistant IA de la galerie"
            initial={{ opacity: 0, y: 24, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 18, scale: 0.98 }}
            transition={{ type: 'spring', stiffness: 360, damping: 32 }}
            className="fixed inset-x-3 bottom-3 top-[max(3.5rem,env(safe-area-inset-top))] sm:inset-auto sm:left-1/2 sm:top-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:w-[min(600px,92vw)] sm:h-[min(680px,86vh)] z-50 rounded-3xl bg-white dark:bg-[#17171B] border border-[#E5E2DB] dark:border-white/10 shadow-2xl flex flex-col overflow-hidden"
          >
            {/* Header */}
            <header className="px-4 sm:px-5 h-14 border-b border-[#E5E2DB] dark:border-[#2C2C32] flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-8 h-8 rounded-xl bg-[#F5F4F0] dark:bg-[#232329] flex items-center justify-center shrink-0">
                  <GeminiSparkle id="gallery-ai-modal" className="w-4 h-4" />
                </span>
                <div className="min-w-0">
                  <h2 className="text-sm font-semibold text-[#141413] dark:text-[#F5F4F0] truncate">
                    Assistant sur toute la galerie
                  </h2>
                  <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
                    {docs.length} document{docs.length > 1 ? 's' : ''} analysable{docs.length > 1 ? 's' : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Fermer l’assistant galerie"
                className="w-10 h-10 rounded-full hover:bg-[#EFEDE8] dark:hover:bg-[#232329] text-[#57534E] dark:text-[#A1A1AA] flex items-center justify-center cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </header>

            {/* Body */}
            <div className="flex-1 min-h-0 flex flex-col p-4 sm:p-5 gap-3">
              <div className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-1">
                {/* Proactive Readability Warning Banner when bad pages exist */}
                {flaggedGalleryPages.length > 0 && (
                  <div className="rounded-2xl bg-[#FFFBEB] dark:bg-[#2A2010] border border-[#FDE68A] dark:border-[#5C4418] p-3.5 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <AlertTriangle className="w-4 h-4 text-[#D97706] shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-[#92400E] dark:text-[#FCD34D]">
                            {flaggedGalleryPages.length === 1
                              ? '1 document semble peu lisible'
                              : `${flaggedGalleryPages.length} pages semblent peu lisibles`}
                          </p>
                          <p className="text-[11px] text-[#B45309] dark:text-[#FDE68A]/85 leading-snug">
                            « {flaggedGalleryPages[0].docTitle} »
                            {flaggedGalleryPages[0].totalPages > 1
                              ? ` · page ${flaggedGalleryPages[0].pageNumber}`
                              : ''}{' '}
                            : {flaggedGalleryPages[0].reason}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleOpenInlineRetakeFor(flaggedGalleryPages[0])}
                        className="h-9 px-3 rounded-xl bg-[#D94126] hover:bg-[#BE351D] text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 transition cursor-pointer"
                      >
                        <Camera className="w-3.5 h-3.5" />
                        <span>Refaire</span>
                      </button>
                    </div>
                  </div>
                )}

                {chatMessages.length === 0 && (
                  <div className="space-y-3">
                    <div className="rounded-2xl bg-[#F5F4F0] dark:bg-[#232329] p-4 space-y-1.5">
                      <p className="text-sm font-medium text-[#141413] dark:text-[#F5F4F0]">
                        Posez une question ou donnez un ordre sur l’ensemble de vos scans.
                      </p>
                      <p className="text-xs text-[#78716C] dark:text-[#A1A1AA]">
                        Trier selon n’importe quel critère, détecter les scans flous avec reprise caméra, reclasser, déplacer ou ouvrir un document.
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {[
                        {
                          label: 'Trier par urgence / importance',
                          prompt:
                            'Analyse tous mes documents et trie ma galerie du plus urgent ou important au moins urgent',
                        },
                        {
                          label: 'Vérifier les scans illisibles',
                          prompt:
                            'Vérifie tous mes documents pour voir si une page est floue ou illisible',
                        },
                        {
                          label: 'Classer automatiquement',
                          prompt:
                            'Analyse mes documents et attribue-leur des catégories cohérentes',
                        },
                        {
                          label: 'Trier par date récente',
                          prompt: 'Trie toute ma galerie du plus récent au plus ancien',
                        },
                      ].map((chip) => (
                        <button
                          key={chip.label}
                          type="button"
                          onClick={() => sendQuestion(chip.prompt)}
                          disabled={chatLoading}
                          className="h-9 px-3 rounded-full border border-[#E5E2DB] dark:border-[#2F2F38] bg-white dark:bg-[#1E1E24] hover:border-[#D94126] hover:text-[#D94126] text-xs font-medium text-[#57534E] dark:text-[#D4D4D8] transition cursor-pointer"
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {chatMessages.map((m) => {
                  const actionOpenDocIds = (m.actions || [])
                    .map((a) => a.openDocId)
                    .filter((id): id is string => Boolean(id));
                  const { displayContent, mentionedDocs } =
                    m.role === 'assistant' && m.content
                      ? extractMentionedDocuments(m.content, docs, {
                          excludeDocIds: actionOpenDocIds,
                        })
                      : { displayContent: m.content, mentionedDocs: [] };

                  return (
                    <div
                      key={m.id}
                      className={`rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed space-y-2 ${
                        m.role === 'user'
                          ? 'bg-[#141413] text-white dark:bg-[#F5F4F0] dark:text-[#141413] ml-8'
                          : m.error
                          ? 'bg-[#FEF2F2] dark:bg-[#2B1718] text-[#B91C1C] dark:text-[#FCA5A5] mr-4'
                          : 'bg-[#F5F4F0] dark:bg-[#232329] text-[#141413] dark:text-[#F5F4F0] mr-4'
                      }`}
                    >
                      {m.error ? (
                        <div className="space-y-1.5">
                          <p>{m.error}</p>
                          {!chatLoading && (
                            <button
                              type="button"
                              onClick={() => {
                                const idx = chatMessages.findIndex((msg) => msg.id === m.id);
                                for (let i = idx - 1; i >= 0; i--) {
                                  if (chatMessages[i]?.role === 'user' && chatMessages[i].content.trim()) {
                                    sendQuestion(chatMessages[i].content);
                                    break;
                                  }
                                }
                              }}
                              className="text-xs font-semibold underline underline-offset-2 hover:opacity-80 cursor-pointer"
                            >
                              Réessayer
                            </button>
                          )}
                        </div>
                      ) : m.streaming && !m.content && !m.actions?.length ? (
                        <span className="inline-flex items-center gap-2 text-xs text-[#78716C] dark:text-[#A1A1AA]">
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-[#D94126]" />
                          <span>Analyse de la galerie…</span>
                        </span>
                      ) : displayContent ? (
                        <p className="whitespace-pre-wrap">
                          {m.role === 'assistant'
                            ? displayContent.split(/(\*\*[^*\n]+\*\*)/g).map((part, pIdx) =>
                                part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
                                  <strong key={pIdx} className="font-semibold">
                                    {part.slice(2, -2)}
                                  </strong>
                                ) : (
                                  <React.Fragment key={pIdx}>{part}</React.Fragment>
                                )
                              )
                            : displayContent}
                        </p>
                      ) : null}

                      {mentionedDocs.length > 0 && (
                        <div className="space-y-1.5">
                          {mentionedDocs.map((docItem) => (
                            <ChatDocumentCard
                              key={docItem.id}
                              doc={docItem}
                              onOpen={(id) => {
                                onClose();
                                onOpenDocument(id);
                              }}
                            />
                          ))}
                        </div>
                      )}

                      {m.actions && m.actions.length > 0 && (
                        <div className="space-y-2">
                          {m.actions.map((act) => {
                            if (act.retakeRequest) {
                              return (
                                <ChatCameraRetakeCard
                                  key={act.id}
                                  request={act.retakeRequest}
                                  existingCategories={existingCategories}
                                  galleryContext={galleryContext}
                                  onApplyReplacement={(docId, pIdx, payload) =>
                                    handleApplyReplacement(docId, pIdx, payload, act.id)
                                  }
                                />
                              );
                            }
                            const isUndone = Boolean(undoneActionIds[act.id]);
                            const undoRemainingSecs = act.undoExpiresAt
                              ? Math.max(0, Math.ceil((act.undoExpiresAt - nowMs) / 1000))
                              : null;
                            const isUndoExpired =
                              undoRemainingSecs !== null && undoRemainingSecs <= 0;
                            const ActionIcon =
                              act.status === 'error' || act.status === 'warning'
                                ? AlertTriangle
                                : act.name === 'sort_gallery' || act.name === 'move_document_position'
                                ? ArrowUpDown
                                : act.name === 'batch_categorize'
                                ? Tag
                                : act.name === 'delete_document'
                                ? Trash2
                                : act.name === 'toggle_star'
                                ? Star
                                : CheckCircle2;
                            return (
                              <div
                                key={act.id}
                                className={`flex items-center justify-between gap-2.5 rounded-xl px-3 py-2 border text-xs ${
                                  act.status === 'error'
                                    ? 'bg-[#FEF2F2] dark:bg-[#2B1718] border-[#FECACA] dark:border-[#5C2020] text-[#991B1B] dark:text-[#FCA5A5]'
                                    : act.status === 'warning'
                                    ? 'bg-[#FFFBEB] dark:bg-[#2A2112] border-[#FDE68A] dark:border-[#5C4418] text-[#92400E] dark:text-[#FCD34D]'
                                    : isUndone
                                    ? 'bg-white/60 dark:bg-[#1A1A20] border-[#E5E2DB] dark:border-[#2F2F38] text-[#78716C] line-through'
                                    : 'bg-white dark:bg-[#19191E] border-[#10B981]/35 text-[#141413] dark:text-[#F5F4F0]'
                                }`}
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <ActionIcon
                                    className={`w-3.5 h-3.5 shrink-0 ${
                                      act.status === 'error'
                                        ? 'text-[#DC2626]'
                                        : act.status === 'warning'
                                        ? 'text-[#D97706]'
                                        : isUndone
                                        ? 'text-[#78716C]'
                                        : 'text-[#10B981]'
                                    }`}
                                  />
                                  <div className="min-w-0">
                                    <p className="font-semibold truncate">{act.label}</p>
                                    {act.detail && (
                                      <p className="text-[11px] opacity-75 truncate">{act.detail}</p>
                                    )}
                                  </div>
                                </div>
                                {act.openDocId && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      onClose();
                                      onOpenDocument(act.openDocId!);
                                    }}
                                    className="inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[11px] font-medium text-[#78716C] hover:text-[#141413] dark:hover:text-white hover:bg-[#EFEDE8] dark:hover:bg-[#2A2A32] shrink-0 transition cursor-pointer"
                                  >
                                    <span>Ouvrir</span>
                                    <ExternalLink className="w-3 h-3" />
                                  </button>
                                )}
                                {act.undoDocsSnapshot && !isUndone && !isUndoExpired && (
                                  <button
                                    type="button"
                                    onClick={() => handleUndoAction(act)}
                                    className="inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[11px] font-medium text-[#78716C] hover:text-[#141413] dark:hover:text-white hover:bg-[#EFEDE8] dark:hover:bg-[#2A2A32] shrink-0 transition cursor-pointer"
                                  >
                                    <Undo2 className="w-3 h-3" />
                                    <span>
                                      {undoRemainingSecs !== null
                                        ? `Restaurer (${undoRemainingSecs}s)`
                                        : 'Annuler'}
                                    </span>
                                  </button>
                                )}
                                {isUndone && (
                                  <span className="text-[10px] font-medium shrink-0 no-underline">
                                    {act.name === 'delete_document' ? 'Restauré' : 'Annulé'}
                                  </span>
                                )}
                                {!isUndone && isUndoExpired && (
                                  <span className="text-[10px] font-medium text-[#A8A29E] shrink-0">
                                    Expiré
                                  </span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
                <div ref={chatEndRef} />
              </div>

              <form onSubmit={handleSubmit} className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder="Trier, analyser tous les documents, trouver un scan flou…"
                  className="flex-1 h-11 rounded-2xl border border-[#E5E2DB] dark:border-[#2C2C32] bg-transparent px-4 text-sm text-[#141413] dark:text-white focus:outline-none focus:border-[#D94126]"
                />
                {chatLoading ? (
                  <button
                    type="button"
                    onClick={() => stopChat(GALLERY_CHAT_KEY)}
                    aria-label="Arrêter"
                    className="h-11 w-11 rounded-2xl bg-[#141413] dark:bg-[#F5F4F0] text-white dark:text-[#141413] flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!input.trim()}
                    aria-label="Envoyer"
                    className="h-11 w-11 rounded-2xl bg-[#D94126] hover:bg-[#BE351D] text-white flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
                  >
                    <Send className="w-4 h-4" />
                  </button>
                )}
              </form>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
};
