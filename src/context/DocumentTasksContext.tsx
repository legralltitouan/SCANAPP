import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import type { ExecutedChatAction, InlineChatMessage, OcrBlock, ScannedDocument } from '../types';
import {
  decodeAndPreloadImage,
  renderTranslatedPageImage,
  toJpegDataUrl,
} from '../utils/imageProcessor';
import { postAiChatStream, postAiJson } from '../utils/aiClient';
import { runRobustPageOcr } from '../utils/robustOcr';
import { normalizeCategoryTag } from '../utils/scannerMath';

export type TranslationPhase = 'idle' | 'ocr' | 'translating' | 'rendering' | 'revealing';

export interface DocChatState {
  messages: InlineChatMessage[];
  loading: boolean;
  lastError: string | null;
}

export interface PageTranslationState {
  phase: TranslationPhase;
  targetLanguage: string | null;
  error: string | null;
  /** Pre-decoded translated image URL ready for the reveal wipe animation */
  revealUrl: string | null;
  /** Original image URL frozen during the reveal wipe */
  sourceUrl: string | null;
}

const EMPTY_CHAT: DocChatState = { messages: [], loading: false, lastError: null };
const EMPTY_TRANSLATION: PageTranslationState = {
  phase: 'idle',
  targetLanguage: null,
  error: null,
  revealUrl: null,
  sourceUrl: null,
};

interface StartChatParams {
  doc: ScannedDocument;
  question: string;
  extraContext?: string;
  galleryContext?: string;
  qualityContext?: string;
  recentDeletionContext?: string;
  isGalleryMode?: boolean;
  onAction?: (name: string, args: Record<string, unknown>) => Promise<ExecutedChatAction | null>;
}

export interface GalleryDocSummary {
  id: string;
  title: string;
  category: string;
  summary: string;
}

interface StartTranslationParams {
  doc: ScannedDocument;
  pageId: string;
  targetLanguage: string;
  existingCategories: string[];
  galleryContext?: GalleryDocSummary[];
  onPromotedDocs?: (category: string, promotedDocIds: string[]) => void;
  onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void;
  onToast: (message: string, tone?: 'ok' | 'error') => void;
  onRevealReady?: (docId: string, pageId: string) => void;
}

export interface BackgroundOcrOutcome {
  blocks: OcrBlock[];
  ocrText: string;
  hasExtractedText: boolean;
  title?: string;
  category: string;
  language?: string;
  summary?: string;
  keyFields?: ScannedDocument['keyFields'];
  actionItems?: string[];
  tags?: string[];
  promotedDocIds?: string[];
  error?: string;
}

export interface StartBackgroundPageOcrParams {
  pageId: string;
  imageUrl: string;
  rawFallbackUrl?: string;
  existingCategories: string[];
  galleryContext?: GalleryDocSummary[];
  initialDocId?: string | null;
  onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void;
  onPromotedDocs?: (category: string, promotedDocIds: string[]) => void;
  onResult?: (outcome: BackgroundOcrOutcome) => void;
}

interface DocumentTasksContextValue {
  getChatState: (docId: string) => DocChatState;
  sendChatQuestion: (params: StartChatParams) => Promise<void>;
  stopChat: (docId: string) => void;
  isAnyChatRunning: (docId: string) => boolean;
  appendAssistantActionMessage: (docId: string, content: string, action: ExecutedChatAction) => void;
  markRetakeResolved: (docId: string, actionId: string, summaryDetail?: string) => void;
  markAppendPageAdded: (docId: string, actionId: string, nextAddedCount: number) => void;
  markAppendCardFinished: (docId: string, actionId: string) => void;

  getTranslationState: (docId: string, pageId?: string) => PageTranslationState;
  startPageTranslation: (params: StartTranslationParams) => Promise<void>;
  stopPageTranslation: (docId: string, pageId: string) => void;
  finishTranslationReveal: (docId: string, pageId: string) => void;
  clearTranslationError: (docId: string, pageId: string) => void;
  isDocTranslating: (docId: string) => boolean;

  startBackgroundPageOcr: (params: StartBackgroundPageOcrParams) => Promise<BackgroundOcrOutcome>;
  bindPageOcrToDoc: (
    pageId: string,
    docId: string,
    onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void,
    onPromotedDocs?: (category: string, promotedDocIds: string[]) => void
  ) => void;
  isPageOcrRunning: (pageId?: string) => boolean;
  isDocOcrRunning: (doc: ScannedDocument | null | undefined) => boolean;
  resetAllTasks: () => void;
}

const DocumentTasksContext = createContext<DocumentTasksContextValue | null>(null);

export const DocumentTasksProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [chats, setChats] = useState<Record<string, DocChatState>>({});
  const [translations, setTranslations] = useState<Record<string, PageTranslationState>>({});
  const [runningOcrPageIds, setRunningOcrPageIds] = useState<Record<string, boolean>>({});

  const chatAbortRefs = useRef<Record<string, AbortController>>({});
  const chatWatchdogRefs = useRef<Record<string, number>>({});
  const chatMessagesRefs = useRef<Record<string, InlineChatMessage[]>>({});
  const transAbortRefs = useRef<Record<string, AbortController>>({});
  const ocrTargetsRef = useRef<
    Record<
      string,
      {
        docId: string | null;
        onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void;
        onPromotedDocs?: (category: string, promotedDocIds: string[]) => void;
      }
    >
  >({});
  const ocrRunSeqRef = useRef<Record<string, number>>({});

  const clearWatchdog = (docId: string) => {
    const id = chatWatchdogRefs.current[docId];
    if (id !== undefined) {
      window.clearTimeout(id);
      delete chatWatchdogRefs.current[docId];
    }
  };

  const getChatState = useCallback(
    (docId: string): DocChatState => chats[docId] ?? EMPTY_CHAT,
    [chats]
  );

  const isAnyChatRunning = useCallback(
    (docId: string): boolean => Boolean(chats[docId]?.loading),
    [chats]
  );

  const stopChat = useCallback((docId: string) => {
    clearWatchdog(docId);
    const controller = chatAbortRefs.current[docId];
    if (controller) {
      delete chatAbortRefs.current[docId];
      controller.abort();
    }
    setChats((prev) => {
      const current = prev[docId];
      if (!current) return prev;
      const updatedMsgs = current.messages.map((m) => {
        if (!m.streaming) return m;
        const hasText = m.content.trim().length > 0;
        return {
          ...m,
          streaming: false,
          stopped: true,
          content: hasText ? m.content : 'Requête interrompue.',
        };
      });
      chatMessagesRefs.current[docId] = updatedMsgs;
      return {
        ...prev,
        [docId]: {
          messages: updatedMsgs,
          loading: false,
          lastError: null,
        },
      };
    });
  }, []);

  const appendAssistantActionMessage = useCallback(
    (docId: string, content: string, action: ExecutedChatAction) => {
      const msg: InlineChatMessage = {
        id: `a-local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'assistant',
        content,
        actions: [action],
        streaming: false,
      };
      const existing = chatMessagesRefs.current[docId] ?? [];
      const next = [...existing, msg];
      chatMessagesRefs.current[docId] = next;
      setChats((prev) => ({
        ...prev,
        [docId]: {
          messages: next,
          loading: prev[docId]?.loading ?? false,
          lastError: null,
        },
      }));
    },
    []
  );

  const markRetakeResolved = useCallback(
    (docId: string, actionId: string, summaryDetail?: string) => {
      const existing = chatMessagesRefs.current[docId];
      if (!existing) return;
      const next = existing.map((m) =>
        !m.actions?.some((a) => a.id === actionId)
          ? m
          : {
              ...m,
              actions: m.actions.map((a) =>
                a.id === actionId
                  ? {
                      ...a,
                      label: 'Page remplacée et réanalysée',
                      detail: summaryDetail || a.detail,
                      status: 'done' as const,
                      retakeRequest: a.retakeRequest
                        ? { ...a.retakeRequest, resolved: true }
                        : undefined,
                    }
                  : a
              ),
            }
      );
      chatMessagesRefs.current[docId] = next;
      setChats((prev) => ({
        ...prev,
        [docId]: {
          ...(prev[docId] ?? EMPTY_CHAT),
          messages: next,
        },
      }));
    },
    []
  );

  const markAppendPageAdded = useCallback(
    (docId: string, actionId: string, nextAddedCount: number) => {
      const existing = chatMessagesRefs.current[docId];
      if (!existing) return;
      const next = existing.map((m) =>
        !m.actions?.some((a) => a.id === actionId)
          ? m
          : {
              ...m,
              actions: m.actions.map((a) =>
                a.id === actionId && a.retakeRequest
                  ? {
                      ...a,
                      detail: `${nextAddedCount} page${nextAddedCount > 1 ? 's' : ''} ajoutée${nextAddedCount > 1 ? 's' : ''}`,
                      retakeRequest: {
                        ...a.retakeRequest,
                        addedCount: nextAddedCount,
                      },
                    }
                  : a
              ),
            }
      );
      chatMessagesRefs.current[docId] = next;
      setChats((prev) => ({
        ...prev,
        [docId]: {
          ...(prev[docId] ?? EMPTY_CHAT),
          messages: next,
        },
      }));
    },
    []
  );

  const markAppendCardFinished = useCallback((docId: string, actionId: string) => {
    const existing = chatMessagesRefs.current[docId];
    if (!existing) return;
    const next = existing.map((m) =>
      !m.actions?.some((a) => a.id === actionId)
        ? m
        : {
            ...m,
            actions: m.actions.map((a) =>
              a.id === actionId && a.retakeRequest
                ? {
                    ...a,
                    status: 'done' as const,
                    retakeRequest: {
                      ...a.retakeRequest,
                      resolved: true,
                    },
                  }
                : a
            ),
          }
    );
    chatMessagesRefs.current[docId] = next;
    setChats((prev) => ({
      ...prev,
      [docId]: {
        ...(prev[docId] ?? EMPTY_CHAT),
        messages: next,
      },
    }));
  }, []);

  const sendChatQuestion = useCallback(async ({
    doc,
    question,
    extraContext,
    galleryContext,
    qualityContext,
    recentDeletionContext,
    isGalleryMode = false,
    onAction,
  }: StartChatParams) => {
    const q = question.trim();
    if (!q) return;

    const docId = doc.id;
    // If an older request is still running on this doc, abort it cleanly first
    if (chatAbortRefs.current[docId]) {
      stopChat(docId);
    }

    const userMsg: InlineChatMessage = {
      id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      content: q,
    };
    const assistantMsgId = `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const assistantPlaceholder: InlineChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      streaming: true,
    };

    const existingMsgs = chatMessagesRefs.current[docId] ?? [];
    const requestHistory = [...existingMsgs.filter((m) => !m.error && !m.stopped), userMsg];
    const nextMsgs = [...existingMsgs, userMsg, assistantPlaceholder];
    chatMessagesRefs.current[docId] = nextMsgs;

    const controller = new AbortController();
    chatAbortRefs.current[docId] = controller;

    setChats((prev) => ({
      ...prev,
      [docId]: {
        messages: nextMsgs,
        loading: true,
        lastError: null,
      },
    }));

    // Client-side watchdog timeout ensures UI can NEVER get stuck on "Analyse en cours…" forever
    clearWatchdog(docId);
    chatWatchdogRefs.current[docId] = window.setTimeout(() => {
      if (chatAbortRefs.current[docId] === controller) {
        controller.abort('timeout');
      }
    }, 42_000);

    const updateAssistant = (updater: (msg: InlineChatMessage) => InlineChatMessage) => {
      setChats((prev) => {
        const cur = prev[docId];
        if (!cur) return prev;
        const msgs = cur.messages.map((m) => (m.id === assistantMsgId ? updater(m) : m));
        chatMessagesRefs.current[docId] = msgs;
        return {
          ...prev,
          [docId]: {
            ...cur,
            messages: msgs,
          },
        };
      });
    };

    const finalizeChat = (errorMsg?: string | null) => {
      clearWatchdog(docId);
      if (chatAbortRefs.current[docId] === controller) {
        delete chatAbortRefs.current[docId];
      }
      setChats((prev) => {
        const cur = prev[docId];
        if (!cur) return prev;
        const msgs = cur.messages.map((m) => {
          if (m.id !== assistantMsgId) return m;
          if (errorMsg) {
            return {
              ...m,
              streaming: false,
              error: m.content.trim() ? undefined : errorMsg,
              content: m.content.trim() ? m.content : '',
            };
          }
          return {
            ...m,
            streaming: false,
          };
        });
        chatMessagesRefs.current[docId] = msgs;
        return {
          ...prev,
          [docId]: {
            messages: msgs,
            loading: false,
            lastError: errorMsg ?? null,
          },
        };
      });
    };

    try {
      const context = [
        `Titre: ${doc.title}`,
        `Catégorie: ${doc.category}`,
        doc.tags.length > 0 ? `Tags: ${doc.tags.join(', ')}` : '',
        doc.actionItems.length > 0
          ? `Tâches à faire:\n${doc.actionItems.map((it, idx) => `[${idx}] ${it}`).join('\n')}`
          : '',
        extraContext || '',
        doc.summary ? `Résumé: ${doc.summary}` : '',
        doc.ocrText ? `Texte:\n${doc.ocrText}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const res = await postAiChatStream(
        {
          messages: requestHistory.map((m) => ({ role: m.role, content: m.content })),
          documentContext: isGalleryMode ? '' : context,
          galleryContext: galleryContext || '',
          qualityContext: qualityContext || '',
          recentDeletionContext: recentDeletionContext || '',
          isGalleryMode,
        },
        controller.signal
      );

      const contentType = res.headers.get('content-type') || '';

      if (!res.ok) {
        let message = 'Réponse indisponible.';
        try {
          const data = await res.json();
          if (data?.error) message = String(data.error);
        } catch {
          // Keep default message
        }
        finalizeChat(message);
        return;
      }

      // Support both SSE streaming responses and plain JSON fallbacks cleanly
      if (contentType.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let accumulated = '';
        let actionCount = 0;
        let streamError: string | null = null;
        let actionChain: Promise<void> = Promise.resolve();

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const events = buffer.split('\n\n');
          buffer = events.pop() ?? '';

          for (const rawEvent of events) {
            const dataLines = rawEvent
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());
            for (const payloadStr of dataLines) {
              if (!payloadStr) continue;
              try {
                const payload = JSON.parse(payloadStr) as {
                  type?: string;
                  text?: string;
                  error?: string;
                  callId?: string;
                  name?: string;
                  args?: Record<string, unknown>;
                };
                if (payload.type === 'delta' && payload.text) {
                  accumulated += payload.text;
                  // Reset watchdog whenever real tokens arrive
                  clearWatchdog(docId);
                  chatWatchdogRefs.current[docId] = window.setTimeout(() => {
                    if (chatAbortRefs.current[docId] === controller) {
                      controller.abort('timeout');
                    }
                  }, 25_000);
                  updateAssistant((m) => ({ ...m, content: accumulated, streaming: true }));
                } else if (payload.type === 'action' && payload.name && onAction) {
                  actionCount++;
                  const actionName = payload.name;
                  const actionArgs = payload.args && typeof payload.args === 'object' ? payload.args : {};
                  // Execute tool actions strictly sequentially so multi-tool responses never race or revert each other
                  actionChain = actionChain
                    .then(() => Promise.resolve(onAction(actionName, actionArgs)))
                    .then((result) => {
                      if (!result) return;
                      updateAssistant((m) => ({
                        ...m,
                        actions: [...(m.actions ?? []), result],
                      }));
                    })
                    .catch(() => {
                      updateAssistant((m) => ({
                        ...m,
                        actions: [
                          ...(m.actions ?? []),
                          {
                            id: `err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                            name: actionName,
                            label: 'Action impossible',
                            status: 'error',
                          },
                        ],
                      }));
                    });
                } else if (payload.type === 'error') {
                  streamError = payload.error || 'Erreur pendant l’analyse.';
                }
              } catch {
                // Skip malformed SSE chunk
              }
            }
          }
        }

        await actionChain;

        if (streamError) {
          finalizeChat(streamError);
        } else if (!accumulated.trim() && actionCount === 0) {
          finalizeChat('Aucune réponse reçue. Réessayez.');
        } else {
          finalizeChat(null);
        }
      } else {
        const data = (await res.json()) as {
          reply?: string;
          actions?: Array<{ name?: string; args?: Record<string, unknown> }>;
        };
        const executedActions: ExecutedChatAction[] = [];
        if (Array.isArray(data?.actions) && onAction) {
          for (const rawAct of data.actions) {
            if (!rawAct?.name) continue;
            const resAct = await onAction(
              rawAct.name,
              rawAct.args && typeof rawAct.args === 'object' ? rawAct.args : {}
            ).catch(() => null);
            if (resAct) executedActions.push(resAct);
          }
        }
        const reply = String(data?.reply || '').trim();
        if (!reply && executedActions.length === 0) {
          finalizeChat('Aucune réponse reçue. Réessayez.');
        } else {
          updateAssistant((m) => ({
            ...m,
            content: reply || 'C’est fait.',
            actions: executedActions.length > 0 ? [...(m.actions ?? []), ...executedActions] : m.actions,
            streaming: false,
          }));
          finalizeChat(null);
        }
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (controller.signal.reason === 'timeout') {
          finalizeChat('La réponse a pris trop de temps. Réessayez.');
        } else {
          // User explicitly pressed Stop — stopChat already updated state cleanly
          clearWatchdog(docId);
        }
        return;
      }
      finalizeChat(err instanceof Error ? err.message : 'Erreur réseau.');
    }
  }, [stopChat]);

  const transKey = (docId: string, pageId?: string) => (pageId ? `${docId}:${pageId}` : '');

  const getTranslationState = useCallback(
    (docId: string, pageId?: string): PageTranslationState => {
      if (!pageId) return EMPTY_TRANSLATION;
      return translations[transKey(docId, pageId)] ?? EMPTY_TRANSLATION;
    },
    [translations]
  );

  const isDocTranslating = useCallback(
    (docId: string): boolean => {
      const prefix = `${docId}:`;
      return Object.entries(translations).some(
        ([k, v]) => k.startsWith(prefix) && v.phase !== 'idle'
      );
    },
    [translations]
  );

  const clearTranslationError = useCallback((docId: string, pageId: string) => {
    const k = transKey(docId, pageId);
    setTranslations((prev) => {
      const cur = prev[k];
      if (!cur || !cur.error) return prev;
      return { ...prev, [k]: { ...cur, error: null } };
    });
  }, []);

  const finishTranslationReveal = useCallback((docId: string, pageId: string) => {
    const k = transKey(docId, pageId);
    setTranslations((prev) => {
      if (!prev[k]) return prev;
      return { ...prev, [k]: EMPTY_TRANSLATION };
    });
  }, []);

  const stopPageTranslation = useCallback((docId: string, pageId: string) => {
    const k = transKey(docId, pageId);
    const controller = transAbortRefs.current[k];
    if (controller) {
      delete transAbortRefs.current[k];
      controller.abort();
    }
    setTranslations((prev) => ({
      ...prev,
      [k]: EMPTY_TRANSLATION,
    }));
  }, []);

  const startPageTranslation = useCallback(
    async ({
      doc,
      pageId,
      targetLanguage,
      existingCategories,
      galleryContext = [],
      onPromotedDocs,
      onPatchDocument,
      onToast,
      onRevealReady,
    }: StartTranslationParams) => {
      const page = doc.pages.find((p) => p.id === pageId);
      if (!page) return;
      const k = transKey(doc.id, pageId);

      if (transAbortRefs.current[k]) {
        transAbortRefs.current[k].abort();
      }
      const controller = new AbortController();
      transAbortRefs.current[k] = controller;

      const baseImage = page.processedDataUrl || page.rawDataUrl;
      const needsOcr = page.ocrSource !== 'ai' || !page.ocrBlocks || page.ocrBlocks.length === 0;

      setTranslations((prev) => ({
        ...prev,
        [k]: {
          phase: needsOcr ? 'ocr' : 'translating',
          targetLanguage,
          error: null,
          revealUrl: null,
          sourceUrl: baseImage,
        },
      }));

      try {
        let sourceBlocks: OcrBlock[] = page.ocrBlocks || [];
        let baseMetaUpdate: Partial<ScannedDocument> = {};

        if (needsOcr) {
          const robust = await runRobustPageOcr({
            imageUrl: baseImage,
            rawFallbackUrl: page.rawDataUrl,
            existingCategories,
            galleryContext,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          const ocrResult = robust.result;
          if (!ocrResult && !robust.hasExtractedText) {
            throw new Error('Analyse OCR impossible.');
          }
          sourceBlocks = robust.blocks;
          if (sourceBlocks.length === 0) {
            if (robust.ocrText) {
              onPatchDocument(doc.id, (prevDoc) => ({
                ...prevDoc,
                ocrText: robust.ocrText || prevDoc.ocrText,
                summary: prevDoc.summary || ocrResult?.summary || '',
                language: ocrResult?.language || prevDoc.language,
                updatedAt: new Date().toISOString(),
              }));
            }
            throw new Error(
              robust.ocrText
                ? 'Le texte a été extrait mais sa position exacte n’a pas pu être replacée visuellement.'
                : 'Aucun texte détecté à traduire sur cette image.'
            );
          }
          const resolvedCategory = normalizeCategoryTag(ocrResult?.category);
          const promotedIds: string[] = Array.isArray(ocrResult?.promotedDocIds)
            ? ocrResult!.promotedDocIds
            : [];
          if (promotedIds.length > 0 && resolvedCategory !== 'Autre') {
            onPromotedDocs?.(resolvedCategory, promotedIds);
          }
          baseMetaUpdate = {
            ocrText: robust.ocrText || doc.ocrText || '',
            summary: doc.summary || ocrResult?.summary || '',
            language: ocrResult?.language || doc.language,
            ...(doc.category === 'Autre' || doc.category === 'Documents'
              ? { category: resolvedCategory }
              : {}),
          };
        }

        if (controller.signal.aborted) return;
        setTranslations((prev) => ({
          ...prev,
          [k]: {
            phase: 'translating',
            targetLanguage,
            error: null,
            revealUrl: null,
            sourceUrl: baseImage,
          },
        }));

        const data = await postAiJson<{ translatedBlocks?: OcrBlock[] }>(
          'translate-blocks',
          {
            blocks: sourceBlocks,
            targetLanguage,
          },
          controller.signal
        );
        if (controller.signal.aborted) return;

        setTranslations((prev) => ({
          ...prev,
          [k]: {
            phase: 'rendering',
            targetLanguage,
            error: null,
            revealUrl: null,
            sourceUrl: baseImage,
          },
        }));

        const rawTranslatedBlocks: OcrBlock[] = data.translatedBlocks || [];
        const rendered = await renderTranslatedPageImage({
          baseDataUrl: baseImage,
          originalBlocks: sourceBlocks,
          translatedBlocks: rawTranslatedBlocks,
        });
        if (controller.signal.aborted) return;

        // Pre-decode the rendered image BEFORE triggering the optical reveal wipe (zero flicker/pop!)
        await decodeAndPreloadImage(rendered.dataUrl);
        if (controller.signal.aborted) return;

        onPatchDocument(doc.id, (prevDoc) => ({
          ...prevDoc,
          ...baseMetaUpdate,
          pages: prevDoc.pages.map((p) =>
            p.id === pageId
              ? {
                  ...p,
                  ocrBlocks: sourceBlocks,
                  ocrSource: 'ai' as const,
                  translatedBlocks: rendered.translatedBlocks,
                  translatedDataUrl: rendered.dataUrl,
                  translatedLang: targetLanguage,
                }
              : p
          ),
          updatedAt: new Date().toISOString(),
        }));

        setTranslations((prev) => ({
          ...prev,
          [k]: {
            phase: 'revealing',
            targetLanguage,
            error: null,
            revealUrl: rendered.dataUrl,
            sourceUrl: baseImage,
          },
        }));

        onRevealReady?.(doc.id, pageId);
      } catch (err) {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : 'Erreur pendant la traduction.';
        setTranslations((prev) => ({
          ...prev,
          [k]: {
            phase: 'idle',
            targetLanguage: null,
            error: msg,
            revealUrl: null,
            sourceUrl: null,
          },
        }));
      } finally {
        if (transAbortRefs.current[k] === controller) {
          delete transAbortRefs.current[k];
        }
      }
    },
    []
  );

  const isPageOcrRunning = useCallback(
    (pageId?: string): boolean => (pageId ? Boolean(runningOcrPageIds[pageId]) : false),
    [runningOcrPageIds]
  );

  const isDocOcrRunning = useCallback(
    (doc: ScannedDocument | null | undefined): boolean =>
      Boolean(doc && doc.pages.some((p) => runningOcrPageIds[p.id])),
    [runningOcrPageIds]
  );

  const bindPageOcrToDoc = useCallback(
    (
      pageId: string,
      docId: string,
      onPatchDocument: (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => void,
      onPromotedDocs?: (category: string, promotedDocIds: string[]) => void
    ) => {
      ocrTargetsRef.current[pageId] = {
        docId,
        onPatchDocument,
        onPromotedDocs,
      };
    },
    []
  );

  const startBackgroundPageOcr = useCallback(
    async ({
      pageId,
      imageUrl,
      rawFallbackUrl,
      existingCategories,
      galleryContext = [],
      initialDocId = null,
      onPatchDocument,
      onPromotedDocs,
      onResult,
    }: StartBackgroundPageOcrParams): Promise<BackgroundOcrOutcome> => {
      const seq = (ocrRunSeqRef.current[pageId] ?? 0) + 1;
      ocrRunSeqRef.current[pageId] = seq;
      ocrTargetsRef.current[pageId] = {
        docId: initialDocId ?? ocrTargetsRef.current[pageId]?.docId ?? null,
        onPatchDocument,
        onPromotedDocs,
      };

      setRunningOcrPageIds((prev) => ({ ...prev, [pageId]: true }));

      try {
        const robust = await runRobustPageOcr({
          imageUrl,
          rawFallbackUrl,
          existingCategories,
          galleryContext,
        });
        const r = robust.result ?? {};
        const detectedCat = normalizeCategoryTag(r.category);
        const promotedIds: string[] = Array.isArray(r.promotedDocIds) ? r.promotedDocIds : [];

        const outcome: BackgroundOcrOutcome = {
          blocks: robust.blocks,
          ocrText: robust.ocrText,
          hasExtractedText: robust.hasExtractedText,
          title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : undefined,
          category: detectedCat,
          language: typeof r.language === 'string' && r.language.trim() ? r.language.trim() : undefined,
          summary: typeof r.summary === 'string' ? r.summary : undefined,
          keyFields: Array.isArray(r.keyFields) ? r.keyFields : undefined,
          actionItems: Array.isArray(r.actionItems) ? r.actionItems : undefined,
          tags: Array.isArray(r.tags) ? r.tags : undefined,
          promotedDocIds: promotedIds,
          ...(!robust.result && !robust.hasExtractedText
            ? { error: 'Texte non récupéré. Touchez pour réessayer.' }
            : {}),
        };

        // Ignore stale OCR finishes if this page was re-cropped/rotated while OCR was in flight
        if (ocrRunSeqRef.current[pageId] !== seq) {
          return outcome;
        }

        const bound = ocrTargetsRef.current[pageId];
        if (!outcome.error && promotedIds.length > 0 && detectedCat !== 'Autre') {
          (bound?.onPromotedDocs ?? onPromotedDocs)?.(detectedCat, promotedIds);
        }

        if (bound?.docId && !outcome.error) {
          const targetId = bound.docId;
          bound.onPatchDocument(targetId, (prev) => {
            const defaultFileNameTitle = prev.originalFileName
              ? prev.originalFileName.replace(/\.[^.]+$/, '')
              : '';
            const isAutoTitle =
              !prev.hasCustomTitle &&
              (prev.title.startsWith('Scan du ') ||
                (Boolean(defaultFileNameTitle) && prev.title === defaultFileNameTitle));
            const prevMs = Date.parse(prev.updatedAt || '') || 0;
            return {
              ...prev,
              title: isAutoTitle && outcome.title ? outcome.title : prev.title,
              category:
                prev.category === 'Autre' || prev.category === 'Documents'
                  ? detectedCat
                  : prev.category,
              language: outcome.language || prev.language,
              summary: prev.summary || outcome.summary || '',
              ocrText: outcome.hasExtractedText
                ? [prev.ocrText, outcome.ocrText].filter(Boolean).join('\n\n')
                : prev.ocrText,
              keyFields: prev.keyFields.length ? prev.keyFields : outcome.keyFields || [],
              actionItems: prev.actionItems.length ? prev.actionItems : outcome.actionItems || [],
              tags: prev.tags.length ? prev.tags : outcome.tags || [],
              pages: prev.pages.map((p) =>
                p.id === pageId
                  ? {
                      ...p,
                      ocrBlocks: outcome.blocks,
                      ...(outcome.hasExtractedText
                        ? { ocrSource: 'ai' as const }
                        : { ocrSource: undefined }),
                    }
                  : p
              ),
              updatedAt: new Date(Math.max(Date.now(), prevMs + 1)).toISOString(),
            };
          });
        }

        onResult?.(outcome);
        return outcome;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Texte non récupéré. Touchez pour réessayer.';
        const failOutcome: BackgroundOcrOutcome = {
          blocks: [],
          ocrText: '',
          hasExtractedText: false,
          category: 'Autre',
          error: msg,
        };
        if (ocrRunSeqRef.current[pageId] === seq) {
          onResult?.(failOutcome);
        }
        return failOutcome;
      } finally {
        if (ocrRunSeqRef.current[pageId] === seq) {
          delete ocrTargetsRef.current[pageId];
          setRunningOcrPageIds((prev) => {
            if (!prev[pageId]) return prev;
            const next = { ...prev };
            delete next[pageId];
            return next;
          });
        }
      }
    },
    []
  );

  const resetAllTasks = useCallback(() => {
    for (const id of Object.values(chatWatchdogRefs.current)) {
      window.clearTimeout(id);
    }
    chatWatchdogRefs.current = {};
    for (const controller of Object.values(chatAbortRefs.current)) {
      controller.abort();
    }
    chatAbortRefs.current = {};
    for (const controller of Object.values(transAbortRefs.current)) {
      controller.abort();
    }
    transAbortRefs.current = {};
    chatMessagesRefs.current = {};
    ocrTargetsRef.current = {};
    ocrRunSeqRef.current = {};
    setChats({});
    setTranslations({});
    setRunningOcrPageIds({});
  }, []);

  return (
    <DocumentTasksContext.Provider
      value={{
        getChatState,
        sendChatQuestion,
        stopChat,
        isAnyChatRunning,
        appendAssistantActionMessage,
        markRetakeResolved,
        markAppendPageAdded,
        markAppendCardFinished,
        getTranslationState,
        startPageTranslation,
        stopPageTranslation,
        finishTranslationReveal,
        clearTranslationError,
        isDocTranslating,
        startBackgroundPageOcr,
        bindPageOcrToDoc,
        isPageOcrRunning,
        isDocOcrRunning,
        resetAllTasks,
      }}
    >
      {children}
    </DocumentTasksContext.Provider>
  );
};

export function useDocumentTasks(): DocumentTasksContextValue {
  const ctx = useContext(DocumentTasksContext);
  if (!ctx) {
    throw new Error('useDocumentTasks must be used inside DocumentTasksProvider');
  }
  return ctx;
}
