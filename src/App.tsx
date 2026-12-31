import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Camera,
  Cloud,
  RefreshCw,
  Search,
  Star,
  Upload,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type { DocCategory, ScannedDocument } from './types';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import {
  clearCachedWorkspaceToken,
  formatFirebaseAuthError,
  getCachedWorkspaceToken,
  initWorkspaceAuth,
  isUnauthorizedDomainError,
  signInWithGoogleWorkspace,
  signOutWorkspace,
} from './utils/workspaceAuth';
import {
  clearDocumentsFromIdb,
  loadDocuments,
  loadDocumentsFromIdb,
  loadTheme,
  saveDocuments,
  saveDocumentsToIdb,
  saveTheme,
} from './utils/storage';
import {
  clearLocalAiPreferences,
  getDefaultAiPreferences,
  loadLocalAiPreferences,
  saveLocalAiPreferences,
  type LocalAiPreferences,
} from './utils/aiSettings';
import {
  buildCloudSyncPayload,
  clearLocalLibraryTouched,
  clearPendingDriveSync,
  getLastSyncedAccountUid,
  hasLocalLibraryEdits,
  hasPendingDriveSync,
  loadDriveSyncState,
  markLocalLibraryTouched,
  mergeDocumentsForAccount,
  prepareLocalDocsForAccount,
  purgeDriveFolioScanFolder,
  resolveSyncedAiPreferences,
  saveDriveSyncState,
  setLastSyncedAccountUid,
  setPendingDriveSync,
} from './utils/driveSync';
import { postAiJson } from './utils/aiClient';
import {
  deriveDynamicCategories,
  formatBytes,
  formatShortDate,
  normalizeCategoryTag,
} from './utils/scannerMath';
import {
  ALL_IMPORT_ACCEPT_ATTR,
  inferMimeType,
  isImageFile,
} from './utils/fileFormats';
import { decodeAndPreloadImage, renderPerspectiveScan } from './utils/imageProcessor';
import { AccountMenuPopover, type DriveSyncStatus } from './components/AccountMenuPopover';
import { ConfirmDialog } from './components/ConfirmDialog';
import { ScannerView } from './components/ScannerView';
import { DocumentEditorModal } from './components/DocumentEditorModal';
import { GalleryAssistantModal } from './components/GalleryAssistantModal';
import { WorkspaceDrawer } from './components/WorkspaceGate';
import { GeminiSparkle } from './components/BrandIcons';
import { assessGalleryQuality } from './utils/documentQuality';
import {
  DocumentTasksProvider,
  type GalleryDocSummary,
  useDocumentTasks,
} from './context/DocumentTasksContext';

function FolioScanApp() {
  const { isAnyChatRunning, isDocTranslating, resetAllTasks } = useDocumentTasks();
  const isOnline = useOnlineStatus();
  const [theme, setTheme] = useState<'light' | 'dark'>(() => loadTheme());
  const [docs, setDocs] = useState<ScannedDocument[]>(() => loadDocuments());
  const [category, setCategory] = useState<'Tous' | DocCategory>('Tous');
  const categories = useMemo(() => deriveDynamicCategories(docs), [docs]);
  const existingCategories = useMemo(
    () => categories.filter((c) => c !== 'Tous' && c !== 'Autre'),
    [categories]
  );
  const galleryContext = useMemo<GalleryDocSummary[]>(
    () =>
      docs.slice(0, 35).map((d) => ({
        id: d.id,
        title: d.title,
        category: d.category,
        summary: d.summary,
      })),
    [docs]
  );
  const [search, setSearch] = useState('');
  const [semanticOrder, setSemanticOrder] = useState<string[] | null>(null);
  const [searchingSemantic, setSearchingSemantic] = useState(false);

  useEffect(() => {
    if (category !== 'Tous' && !categories.includes(category)) {
      setCategory('Tous');
    }
  }, [categories, category]);

  const [scannerOpen, setScannerOpen] = useState(false);
  const [pendingImportFiles, setPendingImportFiles] = useState<File[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [editorFromScanner, setEditorFromScanner] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [galleryAssistantOpen, setGalleryAssistantOpen] = useState(false);
  const [importingFile, setImportingFile] = useState(false);
  const [confirmPurgeOpen, setConfirmPurgeOpen] = useState(false);
  const starterRectifiedRef = useRef(false);
  const lastReclusterSigRef = useRef<string>('');

  const [aiPrefs, setAiPrefs] = useState<LocalAiPreferences>(() => loadLocalAiPreferences());
  const [syncStatus, setSyncStatus] = useState<DriveSyncStatus>('idle');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [cloudHydratedUid, setCloudHydratedUid] = useState<string | null>(null);
  const [hasPendingSync, setHasPendingSync] = useState(false);
  const lastRemoteCheckRef = useRef(0);

  const docsRef = useRef(docs);
  docsRef.current = docs;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const aiPrefsRef = useRef(aiPrefs);
  aiPrefsRef.current = aiPrefs;

  const flaggedGalleryCount = useMemo(() => assessGalleryQuality(docs).length, [docs]);

  const [toast, setToast] = useState<{ message: string; tone: 'ok' | 'error' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Google Workspace Auth (strictly in-memory access token)
  const [user, setUser] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authIsDomainError, setAuthIsDomainError] = useState(false);

  const showToast = useCallback((message: string, tone: 'ok' | 'error' = 'ok') => {
    setToast({ message, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  const idbMutationSeqRef = useRef(0);
  const idbHydratedRef = useRef(false);

  const wipeLocalSessionState = useCallback(() => {
    idbMutationSeqRef.current += 1;
    const cleanPrefs = getDefaultAiPreferences();
    starterRectifiedRef.current = true;
    lastReclusterSigRef.current = '';
    resetAllTasks();
    clearLocalLibraryTouched();
    clearPendingDriveSync(getLastSyncedAccountUid());
    clearLocalAiPreferences();
    setLastSyncedAccountUid(null);
    setHasPendingSync(false);
    try {
      localStorage.setItem('folioscan_docs_v3', JSON.stringify([]));
      localStorage.removeItem('folioscan_theme_v1');
    } catch {
      // Ignore storage errors
    }
    void clearDocumentsFromIdb();
    docsRef.current = [];
    themeRef.current = 'light';
    aiPrefsRef.current = cleanPrefs;
    setDocs([]);
    setTheme('light');
    setAiPrefs(cleanPrefs);
    setCategory('Tous');
    setSearch('');
    setSemanticOrder(null);
    setActiveDocId(null);
    setEditorFromScanner(false);
    setScannerOpen(false);
    setPendingImportFiles([]);
    setWorkspaceOpen(false);
    setGalleryAssistantOpen(false);
    setConfirmPurgeOpen(false);
  }, [resetAllTasks]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    saveTheme(theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', theme === 'dark' ? '#101012' : '#F7F6F3');
    }
  }, [theme]);

  // Hydrate full HD documents from IndexedDB on startup when not already superseded by user actions or cloud sync
  useEffect(() => {
    let cancelled = false;
    const initialSeq = idbMutationSeqRef.current;
    void loadDocumentsFromIdb().then((idbDocs) => {
      idbHydratedRef.current = true;
      if (cancelled || idbDocs === null) return;
      if (idbMutationSeqRef.current !== initialSeq) return;
      docsRef.current = idbDocs;
      setDocs(idbDocs);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    saveDocuments(docs);
    if (idbHydratedRef.current || docs.length > 0) {
      void saveDocumentsToIdb(docs);
    }
  }, [docs]);

  useEffect(() => {
    saveLocalAiPreferences(aiPrefs);
  }, [aiPrefs]);

  useEffect(() => {
    const unsub = initWorkspaceAuth(
      (u, token) => {
        setUser(u);
        setAccessToken(token);
      },
      () => {
        setUser(null);
        setAccessToken(null);
        setCloudHydratedUid(null);
        setSyncStatus('idle');
      }
    );
    return unsub;
  }, []);

  const syncNowToDrive = useCallback(
    async (
      uid: string,
      token: string,
      nextTheme: 'light' | 'dark',
      nextDocs: ScannedDocument[],
      nextPrefs: LocalAiPreferences
    ) => {
      setSyncStatus('syncing');
      try {
        const payload = await buildCloudSyncPayload({
          uid,
          theme: nextTheme,
          documents: nextDocs,
          aiPrefs: nextPrefs,
        });
        await saveDriveSyncState(token, payload);
        clearPendingDriveSync(uid);
        setHasPendingSync(false);
        setSyncStatus('synced');
        setLastSyncedAt(payload.updatedAt);
      } catch (err) {
        setPendingDriveSync(uid);
        setHasPendingSync(true);
        if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
          clearCachedWorkspaceToken();
          setAccessToken(null);
        }
        setSyncStatus('error');
      }
    },
    []
  );

  useEffect(() => {
    if (!user) return;
    idbMutationSeqRef.current += 1;
    const prevUid = getLastSyncedAccountUid();
    if (prevUid && prevUid !== user.uid) {
      wipeLocalSessionState();
    } else if (!hasLocalLibraryEdits() && !hasPendingDriveSync(user.uid)) {
      const cleaned = prepareLocalDocsForAccount(docsRef.current, false);
      if (cleaned.length !== docsRef.current.length) {
        starterRectifiedRef.current = true;
        docsRef.current = cleaned;
        setDocs(cleaned);
      }
    }
    setHasPendingSync(hasPendingDriveSync(user.uid));
    setLastSyncedAccountUid(user.uid);
  }, [user, wipeLocalSessionState]);

  // Hydrate full per-account state from Google Drive `FolioScan/folioscan-sync.json` upon login
  useEffect(() => {
    if (!user || !accessToken || !isOnline) return;
    if (cloudHydratedUid === user.uid) return;

    let cancelled = false;
    setSyncStatus('syncing');

    void (async () => {
      try {
        const cloud = await loadDriveSyncState(accessToken);
        if (cancelled) return;

        idbMutationSeqRef.current += 1;
        const localEdited = hasLocalLibraryEdits() || hasPendingDriveSync(user.uid);
        let resolvedDocs = prepareLocalDocsForAccount(docsRef.current, localEdited);
        let resolvedTheme = themeRef.current;
        let resolvedPrefs = aiPrefsRef.current;

        if (cloud) {
          const cloudDocs = Array.isArray(cloud.documents) ? cloud.documents : [];
          resolvedDocs = mergeDocumentsForAccount(
            docsRef.current,
            cloudDocs,
            localEdited
          );
          if (cloud.theme === 'dark' || cloud.theme === 'light') {
            resolvedTheme = cloud.theme;
          }
          resolvedPrefs = await resolveSyncedAiPreferences(
            cloud.aiConfig,
            aiPrefsRef.current,
            user.uid
          );
          if (cancelled) return;

          setDocs(resolvedDocs);
          setTheme(resolvedTheme);
          setAiPrefs(resolvedPrefs);
          setLastSyncedAt(cloud.updatedAt || new Date().toISOString());

          // Immediately flush back to Drive if local scans or multi-folder merge added/updated documents
          const cloudSig = cloudDocs
            .map((d) => `${d.id}:${d.updatedAt || d.createdAt}`)
            .sort()
            .join('|');
          const resolvedSig = resolvedDocs
            .map((d) => `${d.id}:${d.updatedAt || d.createdAt}`)
            .sort()
            .join('|');
          if (localEdited || cloudSig !== resolvedSig) {
            const mergedPayload = await buildCloudSyncPayload({
              uid: user.uid,
              theme: resolvedTheme,
              documents: resolvedDocs,
              aiPrefs: resolvedPrefs,
            });
            await saveDriveSyncState(accessToken, mergedPayload);
            if (!cancelled) {
              setLastSyncedAt(mergedPayload.updatedAt);
            }
          }
          clearPendingDriveSync(user.uid);
          setHasPendingSync(false);
        } else {
          // Initialize Drive FolioScan sync file on first connection (never uploading starter demo docs)
          setDocs(resolvedDocs);
          const initialPayload = await buildCloudSyncPayload({
            uid: user.uid,
            theme: resolvedTheme,
            documents: resolvedDocs,
            aiPrefs: resolvedPrefs,
          });
          await saveDriveSyncState(accessToken, initialPayload);
          if (!cancelled) {
            clearPendingDriveSync(user.uid);
            setHasPendingSync(false);
            setLastSyncedAt(initialPayload.updatedAt);
          }
        }

        if (!cancelled) {
          lastRemoteCheckRef.current = Date.now();
          setCloudHydratedUid(user.uid);
          setSyncStatus('synced');
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
          clearCachedWorkspaceToken();
          setAccessToken(null);
        }
        setSyncStatus('error');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [user, accessToken, isOnline, cloudHydratedUid, wipeLocalSessionState]);

  // Debounced background sync to Google Drive whenever docs, theme, or encrypted AI config changes
  useEffect(() => {
    if (!user) return;
    if (!accessToken || !isOnline) {
      if (hasLocalLibraryEdits()) {
        setPendingDriveSync(user.uid);
        setHasPendingSync(true);
      }
      return;
    }
    if (cloudHydratedUid !== user.uid) return;

    const timer = window.setTimeout(() => {
      void syncNowToDrive(user.uid, accessToken, theme, docs, aiPrefs);
    }, 1200);

    return () => window.clearTimeout(timer);
  }, [user, accessToken, isOnline, cloudHydratedUid, theme, docs, aiPrefs, syncNowToDrive]);

  // Pull newer remote updates from another device when user switches back to this tab/device
  useEffect(() => {
    if (!user || !accessToken || !isOnline || cloudHydratedUid !== user.uid) return;

    const pullRemoteUpdates = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastRemoteCheckRef.current < 20_000) return;
      lastRemoteCheckRef.current = Date.now();
      void (async () => {
        try {
          const cloud = await loadDriveSyncState(accessToken);
          if (!cloud || !Array.isArray(cloud.documents)) return;
          const merged = mergeDocumentsForAccount(
            docsRef.current,
            cloud.documents,
            hasLocalLibraryEdits() || hasPendingDriveSync(user.uid)
          );
          const curSig = docsRef.current
            .map((d) => `${d.id}:${d.updatedAt || d.createdAt}`)
            .sort()
            .join('|');
          const nextSig = merged
            .map((d) => `${d.id}:${d.updatedAt || d.createdAt}`)
            .sort()
            .join('|');
          if (curSig !== nextSig) {
            idbMutationSeqRef.current += 1;
            setDocs(merged);
            setLastSyncedAt(cloud.updatedAt || new Date().toISOString());
          }
        } catch (err) {
          if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
            clearCachedWorkspaceToken();
            setAccessToken(null);
          }
        }
      })();
    };

    window.addEventListener('focus', pullRemoteUpdates);
    document.addEventListener('visibilitychange', pullRemoteUpdates);
    return () => {
      window.removeEventListener('focus', pullRemoteUpdates);
      document.removeEventListener('visibilitychange', pullRemoteUpdates);
    };
  }, [user, accessToken, isOnline, cloudHydratedUid]);

  // Automatically rectify unrectified starter sample scans once so every card looks crisp & flatbed-straight
  useEffect(() => {
    if (starterRectifiedRef.current) return;
    const needsRectify = docs.filter(
      (d) =>
        d.pages.length > 0 &&
        d.pages[0].ocrSource === 'starter' &&
        d.pages[0].processedDataUrl === d.pages[0].rawDataUrl
    );
    if (needsRectify.length === 0) return;
    starterRectifiedRef.current = true;

    let cancelled = false;
    void (async () => {
      for (const docItem of needsRectify) {
        if (cancelled) break;
        const page = docItem.pages[0];
        try {
          const rendered = await renderPerspectiveScan({
            sourceUrl: page.rawDataUrl,
            quad: page.quad,
            look: page.look || 'auto',
            rotation: page.rotation || 0,
            maxEdge: 1000,
          });
          if (cancelled) break;
          await decodeAndPreloadImage(rendered.dataUrl);
          if (cancelled) break;
          setDocs((prev) =>
            prev.map((d) =>
              d.id === docItem.id
                ? {
                    ...d,
                    pages: d.pages.map((p, i) =>
                      i === 0
                        ? {
                            ...p,
                            processedDataUrl: rendered.dataUrl,
                            width: rendered.width,
                            height: rendered.height,
                          }
                        : p
                    ),
                  }
                : d
            )
          );
        } catch {
          // Keep original thumbnail gracefully on error
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSignIn = async (): Promise<string | null> => {
    setIsSigningIn(true);
    setAuthError(null);
    setAuthIsDomainError(false);
    try {
      const result = await signInWithGoogleWorkspace(
        user && !accessToken && user.email ? { loginHint: user.email } : undefined
      );
      if (!result) return null;

      const prevUid = getLastSyncedAccountUid();
      idbMutationSeqRef.current += 1;
      if (prevUid && prevUid !== result.user.uid) {
        wipeLocalSessionState();
      } else {
        // Strip demo documents immediately when connecting/creating a Google account
        const accountLocalDocs = prepareLocalDocsForAccount(docsRef.current, hasLocalLibraryEdits());
        if (accountLocalDocs.length !== docsRef.current.length) {
          starterRectifiedRef.current = true;
          docsRef.current = accountLocalDocs;
          setDocs(accountLocalDocs);
        }
      }
      setLastSyncedAccountUid(result.user.uid);

      setCloudHydratedUid(null);
      setUser(result.user);
      setAccessToken(result.accessToken);
      setAuthError(null);
      setAuthIsDomainError(false);
      showToast('Compte Google connecté.');
      return result.accessToken;
    } catch (err) {
      const isDomain = isUnauthorizedDomainError(err);
      const msg = formatFirebaseAuthError(err);
      setAuthError(msg);
      setAuthIsDomainError(isDomain);
      if (!isDomain) {
        showToast(msg, 'error');
      }
      return null;
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    // Disarm Drive sync first so wiping local state never triggers an upload to the outgoing account
    setCloudHydratedUid(null);
    setAccessToken(null);
    setUser(null);
    setSyncStatus('idle');
    setLastSyncedAt(null);
    setAuthError(null);
    setAuthIsDomainError(false);
    wipeLocalSessionState();
    try {
      await signOutWorkspace();
    } catch {
      // Ignore sign-out network errors once local session is wiped
    }
    showToast('Compte Google déconnecté.');
  };

  const handleManualSync = async () => {
    if (!user) {
      showToast('Connectez votre compte Google pour synchroniser.', 'error');
      return;
    }
    if (!accessToken) {
      const freshToken = await handleSignIn();
      if (!freshToken) return;
      await syncNowToDrive(user.uid, freshToken, theme, docs, aiPrefs);
      return;
    }
    // Pull and merge remote changes before pushing local state
    try {
      setSyncStatus('syncing');
      const cloud = await loadDriveSyncState(accessToken);
      const merged = cloud && Array.isArray(cloud.documents)
        ? mergeDocumentsForAccount(
            docsRef.current,
            cloud.documents,
            hasLocalLibraryEdits() || hasPendingDriveSync(user.uid)
          )
        : docsRef.current;
      if (merged !== docsRef.current) {
        idbMutationSeqRef.current += 1;
        setDocs(merged);
      }
      await syncNowToDrive(user.uid, accessToken, theme, merged, aiPrefs);
    } catch (err) {
      if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
        clearCachedWorkspaceToken();
        setAccessToken(null);
      }
      setSyncStatus('error');
    }
  };

  const handleConfirmPurgeAllData = async () => {
    setConfirmPurgeOpen(false);
    setSyncStatus('syncing');
    try {
      const token = accessToken || getCachedWorkspaceToken();
      if (token) {
        const res = await purgeDriveFolioScanFolder(token);
        showToast(
          res.deletedCount > 0
            ? `Dossier FolioScan et sauvegardes supprimés de votre Drive (${res.deletedCount} élément${res.deletedCount > 1 ? 's' : ''}).`
            : 'Dossier FolioScan et synchronisation Drive supprimés.'
        );
      } else {
        showToast('Données locales FolioScan supprimées.');
      }
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Erreur lors de la suppression sur Google Drive.',
        'error'
      );
    } finally {
      wipeLocalSessionState();
      if (user) {
        setLastSyncedAccountUid(user.uid);
      }
      setLastSyncedAt(null);
      setSyncStatus('idle');
    }
  };

  const handleUnauthorized = () => {
    clearCachedWorkspaceToken();
    setAccessToken(null);
  };

  const applyPromotedCategories = (rawCategory: string, promotedIds: string[]) => {
    const targetCat = normalizeCategoryTag(rawCategory);
    if (targetCat === 'Autre' || promotedIds.length === 0) return;
    const promotedSet = new Set(promotedIds);
    markLocalLibraryTouched();
    setDocs((prev) =>
      prev.map((d) =>
        promotedSet.has(d.id) && d.category === 'Autre'
          ? { ...d, category: targetCat, updatedAt: new Date().toISOString() }
          : d
      )
    );
  };

  // Automatic emergent AI clustering: whenever >= 2 documents sit in 'Autre', check if they form a shared theme
  useEffect(() => {
    if (!isOnline) return;
    const others = docs.filter((d) => d.category === 'Autre');
    if (others.length < 2) return;
    const sig = others.map((d) => d.id).sort().join(',');
    if (!sig || sig === lastReclusterSigRef.current) return;

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      lastReclusterSigRef.current = sig;
      try {
        const data = await postAiJson<{ assignments?: Array<{ category: string; docIds: string[] }> }>(
          'recluster-categories',
          {
            documents: docs.slice(0, 24).map((d) => ({
              id: d.id,
              title: d.title,
              category: d.category,
              summary: d.summary,
              tags: d.tags,
            })),
          }
        );
        if (cancelled) return;
        const groups = Array.isArray(data?.assignments) ? data.assignments : [];
        if (groups.length === 0 || cancelled) return;

        const existingSet = new Set(existingCategories.map((c) => c.toLowerCase()));
        const assignments = new Map<string, string>();
        let createdLabel: string | null = null;

        for (const g of groups) {
          const cat = normalizeCategoryTag(g.category);
          if (cat === 'Autre') continue;
          const validIds = Array.isArray(g.docIds) ? g.docIds : [];
          if (validIds.length >= 2 || (validIds.length >= 1 && existingSet.has(cat.toLowerCase()))) {
            for (const id of validIds) assignments.set(id, cat);
            if (!existingSet.has(cat.toLowerCase()) && !createdLabel) {
              createdLabel = cat;
            }
          }
        }

        if (assignments.size > 0 && !cancelled) {
          markLocalLibraryTouched();
          setDocs((prev) =>
            prev.map((d) => {
              const nextCat = assignments.get(d.id);
              return nextCat && d.category === 'Autre'
                ? { ...d, category: nextCat, updatedAt: new Date().toISOString() }
                : d;
            })
          );
          if (createdLabel) {
            showToast(`Nouvelle catégorie détectée : ${createdLabel}`);
          }
        }
      } catch {
        // Silent fallback if AI clustering is temporarily unavailable
      }
    }, 900);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [docs, existingCategories, isOnline, showToast]);

  const handleSaveNewDoc = (doc: ScannedDocument) => {
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    if (user?.uid && (!accessToken || !isOnline)) {
      setPendingDriveSync(user.uid);
      setHasPendingSync(true);
    }
    // Mount DocumentEditorModal immediately underneath ScannerView so the crossfade never flashes the home screen
    setDocs((prev) => [doc, ...prev]);
    setEditorFromScanner(true);
    setActiveDocId(doc.id);
    setPendingImportFiles([]);
    window.requestAnimationFrame(() => {
      setScannerOpen(false);
    });
    const hasText =
      Boolean(doc.ocrText?.trim()) ||
      doc.pages.some((p) => Array.isArray(p.ocrBlocks) && p.ocrBlocks.length > 0);
    showToast(
      hasText
        ? doc.sourceType === 'upload'
          ? 'Image prête et enregistrée.'
          : 'Document scanné et enregistré.'
        : 'Enregistré — analyse du texte en attente.'
    );
  };

  const handleUpdateDoc = (updated: ScannedDocument) => {
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    if (user?.uid && (!accessToken || !isOnline)) {
      setPendingDriveSync(user.uid);
      setHasPendingSync(true);
    }
    setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
  };

  const handlePatchDoc = (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => {
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    if (user?.uid && (!accessToken || !isOnline)) {
      setPendingDriveSync(user.uid);
      setHasPendingSync(true);
    }
    setDocs((prev) => prev.map((d) => (d.id === docId ? updater(d) : d)));
  };

  const handleDeleteDoc = (id: string) => {
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    if (user?.uid && (!accessToken || !isOnline)) {
      setPendingDriveSync(user.uid);
      setHasPendingSync(true);
    }
    setDocs((prev) => prev.filter((d) => d.id !== id));
    setActiveDocId(null);
    showToast('Document supprimé.');
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files: File[] = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;

    const imageFiles: File[] = [];
    const docFiles: File[] = [];
    for (const f of files) {
      const normalizedMime = inferMimeType(f.name, f.type);
      if (isImageFile(f.name, normalizedMime)) {
        imageFiles.push(f);
      } else {
        docFiles.push(f);
      }
    }

    // Route ALL selected images cleanly into unified ScannerView (1 image -> reveal cinema; 2+ -> fast multi-page batch!)
    if (imageFiles.length > 0) {
      setPendingImportFiles(imageFiles);
      setScannerOpen(true);
    }

    if (docFiles.length === 0) return;

    setImportingFile(true);
    try {
      let lastImportedId: string | null = null;
      for (const file of docFiles) {
        const normalizedMime = inferMimeType(file.name, file.type);
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const res = String(reader.result || '');
            resolve(res.split(',')[1] || '');
          };
          reader.onerror = () => reject(new Error('Lecture du fichier impossible.'));
          reader.readAsDataURL(file);
        });

        const data = await postAiJson<{
          result?: {
            title?: string;
            category?: string;
            promotedDocIds?: string[];
            ocrText?: string;
            summary?: string;
            language?: string;
            keyFields?: ScannedDocument['keyFields'];
            actionItems?: string[];
            tags?: string[];
          };
        }>('analyze-doc', {
          fileBase64: base64,
          mimeType: normalizedMime,
          fileName: file.name,
          existingCategories,
          galleryContext,
        });
        const r = data.result || {};
        const resolvedCat = normalizeCategoryTag(r.category);
        const promotedIds: string[] = Array.isArray(r.promotedDocIds) ? r.promotedDocIds : [];

        const newDoc: ScannedDocument = {
          id: `doc-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          title: r.title || file.name.replace(/\.[^.]+$/, ''),
          category: resolvedCat,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          sourceType: 'upload',
          mimeType: normalizedMime,
          originalFileName: file.name,
          sizeBytes: file.size,
          pages: [],
          ocrText: r.ocrText || '',
          summary: r.summary || '',
          language: r.language || 'Français',
          keyFields: Array.isArray(r.keyFields) ? r.keyFields : [],
          actionItems: Array.isArray(r.actionItems) ? r.actionItems : [],
          tags: Array.isArray(r.tags) ? r.tags : [],
        };
        markLocalLibraryTouched();
        setDocs((prev) => [newDoc, ...prev]);
        if (promotedIds.length > 0 && resolvedCat !== 'Autre') {
          applyPromotedCategories(resolvedCat, promotedIds);
        }
        lastImportedId = newDoc.id;
      }
      if (lastImportedId && imageFiles.length === 0) {
        setActiveDocId(lastImportedId);
      }
      showToast(docFiles.length > 1 ? `${docFiles.length} fichiers importés.` : 'Fichier importé.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Erreur d’import.', 'error');
    } finally {
      setImportingFile(false);
    }
  };

  const handleSemanticSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = search.trim();
    if (!q || !isOnline || docs.length === 0) {
      setSemanticOrder(null);
      return;
    }
    setSearchingSemantic(true);
    try {
      const data = await postAiJson<{ results?: Array<{ id: string }> }>('embed-search', {
        query: q,
        documents: docs.map((d) => ({
          id: d.id,
          title: d.title,
          summary: d.summary,
          ocrText: d.ocrText,
          tags: d.tags,
        })),
      });
      if (Array.isArray(data.results)) {
        setSemanticOrder(data.results.map((r) => r.id));
      }
    } catch {
      // Fall back to local instant filtering
    } finally {
      setSearchingSemantic(false);
    }
  };

  const filteredDocs = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = docs.filter((d) => {
      if (category !== 'Tous' && d.category !== category) return false;
      if (!q || semanticOrder) return true;
      return (
        d.title.toLowerCase().includes(q) ||
        d.ocrText.toLowerCase().includes(q) ||
        d.summary.toLowerCase().includes(q) ||
        d.category.toLowerCase().includes(q)
      );
    });

    if (semanticOrder) {
      const rank = new Map(semanticOrder.map((id, i) => [id, i]));
      list = [...list].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999));
    }
    return list;
  }, [docs, category, search, semanticOrder]);

  const activeDoc = useMemo(
    () => docs.find((d) => d.id === activeDocId) ?? null,
    [docs, activeDocId]
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { Tous: docs.length };
    for (const d of docs) {
      counts[d.category] = (counts[d.category] || 0) + 1;
    }
    return counts;
  }, [docs]);

  return (
    <div className="relative min-h-screen bg-[#F7F6F3] dark:bg-[#101012] text-[#141413] dark:text-[#F5F4F0] flex flex-col overflow-x-clip">
      {/* Subtle Gemini-inspired living ambient aurora behind the hero */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-x-0 top-0 h-[360px] gemini-aurora-surface animate-aurora-drift -z-0"
      />

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={ALL_IMPORT_ACCEPT_ATTR}
        className="hidden"
        onChange={handleImportFile}
      />

      {/* Compact Single-Line Frosted Glass Header — logo left, single compact profile/sign-in menu right */}
      <header className="sticky top-0 z-30 h-14 gemini-glass border-x-0 border-t-0">
        <div className="max-w-5xl mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 shrink-0">
            <img
              src="./icon.svg"
              alt="FolioScan"
              className="w-7 h-7 rounded-lg shadow-xs"
            />
            <span className="font-display text-lg font-semibold tracking-tight whitespace-nowrap">
              FolioScan
            </span>
          </div>

          <AccountMenuPopover
            user={user}
            accessToken={accessToken}
            isSigningIn={isSigningIn}
            authError={authError}
            authIsDomainError={authIsDomainError}
            theme={theme}
            syncStatus={syncStatus}
            lastSyncedAt={lastSyncedAt}
            aiPrefs={aiPrefs}
            onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            onSignIn={handleSignIn}
            onSignOut={handleSignOut}
            onOpenWorkspace={() => setWorkspaceOpen(true)}
            onManualSync={handleManualSync}
            onUpdateAiPrefs={setAiPrefs}
            onRequestPurgeAllData={() => setConfirmPurgeOpen(true)}
            onToast={showToast}
          />
        </div>
      </header>

      {/* Main Minimalist Content */}
      <main className="relative z-10 flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 pt-5 sm:pt-10 pb-24 sm:pb-16 space-y-5 sm:space-y-6">
        {/* Clean Focal Action Area */}
        <motion.section
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
          className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4"
        >
          <div className="space-y-1">
            <h1 className="font-display text-2xl sm:text-4xl font-semibold tracking-tight leading-[1.1]">
              Vos documents
            </h1>
            <p className="text-sm text-[#78716C] dark:text-[#A8A29E]">
              {docs.length} document{docs.length > 1 ? 's' : ''} · texte sélectionnable &amp; PDF instantané
            </p>
          </div>

          <div className="hidden sm:flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={importingFile}
              className="h-14 px-5 rounded-2xl border border-[#E5E2DB] dark:border-[#2E2D2A] bg-white dark:bg-[#191918] text-sm font-medium text-[#141413] dark:text-[#F5F4F0] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] inline-flex items-center gap-2 transition cursor-pointer disabled:opacity-50"
            >
              <Upload className="w-4 h-4" />
              <span>{importingFile ? 'Import…' : 'Importer'}</span>
            </button>

            <motion.button
              type="button"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.96 }}
              onClick={() => {
                setPendingImportFiles([]);
                setScannerOpen(true);
              }}
              data-testid="primary-scan-button"
              className="inline-flex h-14 px-8 rounded-2xl bg-[#D94126] hover:bg-[#BE351D] text-white text-base font-semibold items-center gap-3 shadow-[0_12px_30px_rgba(217,65,38,0.28)] hover:shadow-[0_16px_38px_rgba(217,65,38,0.38)] transition cursor-pointer"
            >
              <Camera className="w-5 h-5" />
              <span>Scanner</span>
            </motion.button>
          </div>
        </motion.section>

        {/* Visible 1-click reconnect/retry prompt when signed-in Drive token expired or upload failed */}
        {user && (!accessToken || syncStatus === 'error') && isOnline && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 rounded-2xl border border-[#FCD34D]/60 dark:border-[#F59E0B]/30 bg-[#FFFBEB] dark:bg-[#2B2212] text-xs text-[#92400E] dark:text-[#FCD34D]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Cloud className="w-4 h-4 shrink-0 text-[#D97706] dark:text-[#FBBF24]" />
              <span className="truncate font-medium">
                {!accessToken
                  ? hasPendingSync
                    ? 'Session Drive expirée : des scans locaux attendent d’être synchronisés.'
                    : 'Session Google Drive expirée — reconnectez-vous pour synchroniser vos appareils.'
                  : 'La synchronisation Google Drive a rencontré une erreur temporaire.'}
              </span>
            </div>
            <button
              type="button"
              disabled={isSigningIn || syncStatus === 'syncing'}
              onClick={() => {
                if (!accessToken) {
                  void handleSignIn();
                } else {
                  void handleManualSync();
                }
              }}
              className="h-8 px-3 rounded-xl bg-[#D97706] hover:bg-[#B45309] text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isSigningIn || syncStatus === 'syncing' ? 'animate-spin' : ''}`} />
              <span>{!accessToken ? 'Synchroniser' : 'Réessayer'}</span>
            </button>
          </div>
        )}

        {/* Compact Search + Category Strip */}
        <section className="space-y-3">
          <form onSubmit={handleSemanticSearch} className="relative group flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-[#78716C] absolute left-4 top-1/2 -translate-y-1/2 z-10 pointer-events-none transition-colors group-focus-within:text-[#9B72CB]" />
              <input
                type="search"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  if (!e.target.value.trim()) setSemanticOrder(null);
                }}
                placeholder="Rechercher un titre, montant, mot…"
                aria-label="Rechercher dans vos documents"
                className="w-full h-11 pl-11 pr-14 rounded-2xl gemini-glass text-sm placeholder:text-[#A8A29E] focus:outline-none focus:ring-2 focus:ring-[#9B72CB]/30 focus:border-[#9B72CB]/55 transition shadow-[0_4px_20px_rgba(20,20,19,0.03)]"
              />
              {searchingSemantic && (
                <span className="absolute right-10 top-1/2 -translate-y-1/2 z-10 pointer-events-none">
                  <GeminiSparkle id="search-sparkle" className="w-4 h-4 animate-sparkle-breathe" />
                </span>
              )}
              <AnimatePresence>
                {(search || searchingSemantic) && (
                  <motion.button
                    type="button"
                    initial={{ opacity: 0, scale: 0.7 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.7 }}
                    transition={{ type: 'spring', stiffness: 460, damping: 28 }}
                    onClick={() => {
                      setSearch('');
                      setSemanticOrder(null);
                    }}
                    aria-label="Effacer la recherche"
                    className="w-8 h-8 z-10 flex items-center justify-center rounded-lg text-[#78716C] absolute right-2 top-1/2 -translate-y-1/2 hover:bg-[#EFEDE8] dark:hover:bg-[#222220] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </motion.button>
                )}
              </AnimatePresence>
            </div>
            <motion.button
              type="button"
              whileHover={{ scale: 1.04 }}
              whileTap={{ scale: 0.95 }}
              onClick={() => setGalleryAssistantOpen(true)}
              aria-label="Assistant IA sur toute la galerie"
              title="Trier, analyser et vérifier tous vos documents avec l’IA"
              data-testid="gallery-ai-button"
              className="relative h-11 px-3.5 sm:px-4 rounded-2xl gemini-glass border border-[#E5E2DB] dark:border-white/10 hover:border-[#9B72CB]/55 text-xs font-semibold text-[#141413] dark:text-[#F5F4F0] inline-flex items-center gap-2 shrink-0 shadow-[0_4px_20px_rgba(20,20,19,0.03)] cursor-pointer transition"
            >
              <GeminiSparkle id="home-gallery-ai" className="w-4 h-4 shrink-0" />
              <span className="hidden sm:inline">Assistant</span>
              {flaggedGalleryCount > 0 && (
                <span
                  aria-label={`${flaggedGalleryCount} alerte de lisibilité`}
                  className="w-2 h-2 rounded-full bg-[#F59E0B] ring-2 ring-white dark:ring-[#18181B]"
                />
              )}
            </motion.button>
          </form>

          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 -mx-1 px-1">
            {categories.map((cat) => {
              const active = category === cat;
              const count = categoryCounts[cat] ?? 0;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategory(cat)}
                  className={`relative z-10 h-9 px-3.5 rounded-full text-xs font-medium whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition cursor-pointer ${
                    active
                      ? 'text-white dark:text-[#141413]'
                      : 'text-[#57534E] dark:text-[#A1A1AA] hover:text-[#141413] dark:hover:text-white'
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="home-category-pill"
                      transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                      className="absolute inset-0 -z-10 rounded-full bg-[#141413] dark:bg-[#F5F4F0] shadow-xs"
                    />
                  )}
                  <span>{cat}</span>
                  {count > 0 && (
                    <span
                      className={`text-[10px] font-mono tabular-nums ${
                        active ? 'opacity-70' : 'opacity-50'
                      }`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </section>

        {/* Clean Document Grid */}
        {filteredDocs.length === 0 ? (
          <div className="py-16 text-center space-y-4 rounded-3xl border border-dashed border-[#E5E2DB] dark:border-[#2E2D2A] bg-white/50 dark:bg-[#191918]/50">
            <p className="text-sm text-[#78716C]">Aucun document trouvé.</p>
            <button
              type="button"
              onClick={() => setScannerOpen(true)}
              className="h-12 px-6 rounded-2xl bg-[#D94126] text-white text-sm font-semibold inline-flex items-center gap-2 cursor-pointer"
            >
              <Camera className="w-4 h-4" />
              <span>Scanner maintenant</span>
            </button>
          </div>
        ) : (
          <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3.5 sm:gap-5">
            {filteredDocs.map((doc, idx) => {
              const cover = doc.pages[0]?.translatedDataUrl || doc.pages[0]?.processedDataUrl || doc.pages[0]?.rawDataUrl;
              return (
                <motion.button
                  key={doc.id}
                  layout
                  type="button"
                  initial={{ opacity: 0, y: 14, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  transition={{
                    duration: 0.28,
                    delay: Math.min(idx * 0.045, 0.24),
                    ease: [0.22, 1, 0.36, 1],
                  }}
                  whileHover={{ y: -3, transition: { type: 'spring', stiffness: 380, damping: 26 } }}
                  whileTap={{ scale: 0.97 }}
                  onClick={() => {
                    setEditorFromScanner(false);
                    setActiveDocId(doc.id);
                  }}
                  className="group text-left rounded-2xl bg-white/95 dark:bg-[#18181B]/95 border border-[#E5E2DB] dark:border-white/[0.08] overflow-hidden hover:border-[#9B72CB]/45 dark:hover:border-[#9B72CB]/55 hover:shadow-[0_18px_40px_rgba(20,20,19,0.12)] dark:hover:shadow-[0_20px_44px_rgba(0,0,0,0.45)] transition-all duration-300 cursor-pointer flex flex-col"
                >
                  <div className="aspect-[3/4] w-full bg-[#EFEDE8] dark:bg-[#222226] overflow-hidden relative">
                    {cover ? (
                      <img
                        src={cover}
                        alt={doc.title}
                        decoding="async"
                        className="w-full h-full object-cover group-hover:scale-[1.035] transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center p-4 text-center text-xs text-[#78716C]">
                        {doc.summary || doc.title}
                      </div>
                    )}
                    {doc.starred && (
                      <span
                        aria-label="Document favori"
                        className="absolute top-2 right-2 w-6 h-6 rounded-full bg-black/55 text-[#FBBF24] flex items-center justify-center backdrop-blur-xs"
                      >
                        <Star className="w-3.5 h-3.5 fill-current" />
                      </span>
                    )}
                    {doc.pages.length > 1 && (
                      <span className="absolute bottom-2 right-2 rounded-md bg-black/65 px-1.5 py-0.5 text-[10px] font-mono text-white">
                        {doc.pages.length} p.
                      </span>
                    )}
                  </div>
                  <div className="p-3 space-y-0.5">
                    <h2 className="text-sm font-semibold text-[#141413] dark:text-[#F5F4F0] truncate">
                      {doc.title}
                    </h2>
                    <p className="text-[11px] font-mono text-[#78716C] dark:text-[#A8A29E] truncate flex items-center gap-1.5">
                      {(isAnyChatRunning(doc.id) || isDocTranslating(doc.id)) && (
                        <span
                          aria-label={isDocTranslating(doc.id) ? 'Traduction en cours' : 'Analyse en cours'}
                          className="w-2 h-2 rounded-full bg-[#D94126] animate-pulse shrink-0"
                        />
                      )}
                      <span className="truncate">
                        {isDocTranslating(doc.id)
                          ? 'Traduction en cours…'
                          : isAnyChatRunning(doc.id)
                          ? 'Analyse en cours…'
                          : `${formatShortDate(doc.updatedAt)} · ${formatBytes(doc.sizeBytes)}`}
                      </span>
                    </p>
                  </div>
                </motion.button>
              );
            })}
          </section>
        )}
      </main>

      {/* Mobile Balanced 2-Action Bottom Dock (low profile, crisp hierarchy, >= 48px touch targets) */}
      <div className="sm:hidden fixed inset-x-4 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 flex justify-center pointer-events-none">
        <div className="pointer-events-auto w-full max-w-sm flex items-center gap-2 p-1.5 rounded-3xl gemini-glass shadow-[0_14px_38px_rgba(20,20,19,0.16)] dark:shadow-[0_18px_46px_rgba(0,0,0,0.52)]">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={importingFile}
            className="flex-1 h-12 px-4 rounded-2xl text-sm font-medium text-[#141413] dark:text-[#F5F4F0] hover:bg-[#EFEDE8]/80 dark:hover:bg-[#25252B]/80 inline-flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-50"
          >
            <Upload className="w-4 h-4 shrink-0" />
            <span>{importingFile ? 'Import…' : 'Importer'}</span>
          </button>

          <motion.button
            type="button"
            whileTap={{ scale: 0.95 }}
            onClick={() => {
              setPendingImportFiles([]);
              setScannerOpen(true);
            }}
            aria-label="Scanner"
            className="flex-[1.35] h-12 px-5 rounded-2xl bg-[#D94126] hover:bg-[#BE351D] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 shadow-[0_8px_22px_rgba(217,65,38,0.38)] cursor-pointer"
          >
            <Camera className="w-[18px] h-[18px] shrink-0" />
            <span>Scanner</span>
          </motion.button>
        </div>
      </div>

      {/* Unified Full-Screen Auto-Scanner (handles both Camera capture AND single/multi-image imports) */}
      <AnimatePresence>
        {scannerOpen && (
          <ScannerView
            isOnline={isOnline}
            initialImportFiles={pendingImportFiles}
            existingCategories={existingCategories}
            galleryContext={galleryContext}
            onPromotedDocs={applyPromotedCategories}
            onClose={() => {
              setScannerOpen(false);
              setPendingImportFiles([]);
            }}
            onSaveDocument={handleSaveNewDoc}
            onPatchDocument={handlePatchDoc}
          />
        )}
      </AnimatePresence>

      {/* Unified Single-Document View (mounted underneath ScannerView for seamless crossfade) */}
      <AnimatePresence>
        {activeDoc && (
          <DocumentEditorModal
            doc={activeDoc}
            allDocs={docs}
            fromScanner={editorFromScanner}
            existingCategories={existingCategories}
            galleryContext={galleryContext}
            onPromotedDocs={applyPromotedCategories}
            onReplaceDocs={(updater) => {
              markLocalLibraryTouched();
              setDocs(updater);
            }}
            onOpenDocument={(id) => {
              setEditorFromScanner(false);
              setActiveDocId(id);
            }}
            onClose={() => {
              setEditorFromScanner(false);
              setActiveDocId(null);
            }}
            onUpdate={handleUpdateDoc}
            onPatchDocument={handlePatchDoc}
            onDelete={handleDeleteDoc}
            user={user}
            accessToken={accessToken}
            isSigningIn={isSigningIn}
            authError={authError}
            authIsDomainError={authIsDomainError}
            onSignIn={handleSignIn}
            onUnauthorized={handleUnauthorized}
            onToast={showToast}
          />
        )}
      </AnimatePresence>

      {/* Gallery-Wide AI Assistant Modal */}
      <GalleryAssistantModal
        open={galleryAssistantOpen}
        docs={docs}
        existingCategories={existingCategories}
        galleryContext={galleryContext}
        onClose={() => setGalleryAssistantOpen(false)}
        onReplaceDocs={(updater) => {
          markLocalLibraryTouched();
          setDocs(updater);
        }}
        onOpenDocument={(id) => {
          setEditorFromScanner(false);
          setActiveDocId(id);
        }}
        onToast={showToast}
      />

      {/* Google Drive & Gmail Drawer */}
      <WorkspaceDrawer
        open={workspaceOpen}
        onClose={() => setWorkspaceOpen(false)}
        user={user}
        accessToken={accessToken}
        isSigningIn={isSigningIn}
        authError={authError}
        authIsDomainError={authIsDomainError}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
        onUnauthorized={handleUnauthorized}
      />

      {/* Explicit Confirmation before wiping FolioScan Drive folder + local account data */}
      <ConfirmDialog
        open={confirmPurgeOpen}
        title="Supprimer toutes mes données FolioScan ?"
        description="Le dossier « FolioScan » et tout son contenu (documents numérisés, sauvegardes et configuration) seront définitivement effacés de votre Google Drive. L’ensemble de vos documents, clé API et préférences enregistrés localement sur cet appareil et vos autres appareils connectés à ce compte seront également supprimés."
        confirmLabel="Tout supprimer"
        danger
        onConfirm={() => void handleConfirmPurgeAllData()}
        onCancel={() => setConfirmPurgeOpen(false)}
      />

      {/* Minimal Top-Center Toast (never obscures bottom action sheets or Sign-In button) */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: -16, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -12, scale: 0.96 }}
            transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            role="status"
            className={`fixed top-[4.5rem] left-1/2 -translate-x-1/2 z-[80] max-w-[92vw] px-4 py-2.5 rounded-full text-xs font-medium shadow-xl pointer-events-none ${
              toast.tone === 'error'
                ? 'bg-[#B91C1C] text-white'
                : 'bg-[#141413] text-white dark:bg-[#F5F4F0] dark:text-[#141413]'
            }`}
          >
            {toast.message}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default function App() {
  return (
    <DocumentTasksProvider>
      <FolioScanApp />
    </DocumentTasksProvider>
  );
}
