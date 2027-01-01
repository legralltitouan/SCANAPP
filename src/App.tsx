import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Camera,
  Cloud,
  RefreshCw,
  Search,
  Star,
  Trash2,
  Undo2,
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
  trySilentWorkspaceTokenRefresh,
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
  clearLocalDeletedTombstones,
  clearLocalLibraryTouched,
  clearPendingDriveSync,
  computeDocsSyncSignature,
  getLastSyncedAccountUid,
  getMonotonicIsoTimestamp,
  hasLocalLibraryEdits,
  hasPendingDriveSync,
  loadDriveSyncState,
  loadLocalDeletedTombstones,
  markLocalLibraryTouched,
  mergeDeletedTombstones,
  mergeDocumentsForAccount,
  prepareLocalDocsForAccount,
  purgeDriveFolioScanFolder,
  recordLocalDeletedTombstone,
  removeLocalDeletedTombstone,
  resolveSyncedAiPreferences,
  saveDriveSyncState,
  saveLocalDeletedTombstones,
  setLastSyncedAccountUid,
  setPendingDriveSync,
} from './utils/driveSync';
import { postAiJson } from './utils/aiClient';
import {
  deriveDynamicCategories,
  formatBytes,
  formatShortDate,
  isBroadCatchAllCategory,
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
  const [category, setCategory] = useState<'Tous' | 'Favoris' | DocCategory>('Tous');
  const starredCount = useMemo(() => docs.filter((d) => Boolean(d.starred)).length, [docs]);
  const categories = useMemo(() => {
    const base = deriveDynamicCategories(docs);
    if (starredCount > 0 || category === 'Favoris') {
      return ['Tous', 'Favoris', ...base.slice(1)];
    }
    return base;
  }, [docs, starredCount, category]);
  const existingCategories = useMemo(
    () => categories.filter((c) => c !== 'Tous' && c !== 'Favoris' && c !== 'Autre'),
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
    if (category !== 'Tous' && category !== 'Favoris' && !categories.includes(category)) {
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
  const [hydrationRetryTick, setHydrationRetryTick] = useState(0);
  const [hasPendingSync, setHasPendingSync] = useState(false);
  const lastRemoteCheckRef = useRef(0);
  const lastLocalMutationSeqRef = useRef(0);
  const lastLocalMutationAtRef = useRef(0);
  const lastUploadSuccessAtRef = useRef(0);
  const dirtyDocIdsRef = useRef<Set<string>>(new Set());
  const pendingThemeDirtyRef = useRef(false);
  const pendingOrderDirtyRef = useRef(false);
  const themeUpdatedAtRef = useRef<string>('');
  const themeUpdatedAtInitRef = useRef(false);
  if (!themeUpdatedAtInitRef.current) {
    themeUpdatedAtInitRef.current = true;
    try {
      themeUpdatedAtRef.current = localStorage.getItem('folioscan_theme_updated_at_v1') || '';
    } catch {
      themeUpdatedAtRef.current = '';
    }
  }
  const orderUpdatedAtRef = useRef<string>('');
  const orderUpdatedAtInitRef = useRef(false);
  if (!orderUpdatedAtInitRef.current) {
    orderUpdatedAtInitRef.current = true;
    try {
      orderUpdatedAtRef.current = localStorage.getItem('folioscan_order_updated_at_v1') || '';
    } catch {
      orderUpdatedAtRef.current = '';
    }
  }

  const docsRef = useRef(docs);
  docsRef.current = docs;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const aiPrefsRef = useRef(aiPrefs);
  aiPrefsRef.current = aiPrefs;
  const userRef = useRef<User | null>(null);
  const accessTokenRef = useRef<string | null>(null);
  const cloudHydratedUidRef = useRef<string | null>(null);
  cloudHydratedUidRef.current = cloudHydratedUid;
  const syncChainRef = useRef<Promise<void>>(Promise.resolve());
  const immediateSyncTimerRef = useRef<number | null>(null);

  const flaggedGalleryCount = useMemo(() => assessGalleryQuality(docs).length, [docs]);

  const [toast, setToast] = useState<{ message: string; tone: 'ok' | 'error' } | null>(null);
  const [recentDeletion, setRecentDeletion] = useState<{
    id: string;
    docs: ScannedDocument[];
    expiresAt: number;
  } | null>(null);
  const [deletionSecondsLeft, setDeletionSecondsLeft] = useState(0);
  const toastTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!recentDeletion) {
      setDeletionSecondsLeft(0);
      return;
    }
    const updateRemaining = () => {
      const remaining = Math.ceil((recentDeletion.expiresAt - Date.now()) / 1000);
      if (remaining <= 0) {
        setRecentDeletion(null);
        setDeletionSecondsLeft(0);
      } else {
        setDeletionSecondsLeft(remaining);
      }
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 500);
    return () => window.clearInterval(timer);
  }, [recentDeletion]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (immediateSyncTimerRef.current) window.clearTimeout(immediateSyncTimerRef.current);
    };
  }, []);

  // Google Workspace Auth (strictly in-memory access token)
  const [user, setUser] = useState<User | null>(null);
  userRef.current = user;
  const [accessToken, setAccessToken] = useState<string | null>(null);
  accessTokenRef.current = accessToken;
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
  const [idbLoaded, setIdbLoaded] = useState(false);

  const wipeLocalSessionState = useCallback(() => {
    idbMutationSeqRef.current += 1;
    const cleanPrefs = getDefaultAiPreferences();
    starterRectifiedRef.current = true;
    lastReclusterSigRef.current = '';
    resetAllTasks();
    clearLocalLibraryTouched();
    clearLocalDeletedTombstones();
    clearPendingDriveSync(getLastSyncedAccountUid());
    clearLocalAiPreferences();
    setLastSyncedAccountUid(null);
    setHasPendingSync(false);
    try {
      localStorage.setItem('folioscan_docs_v3', JSON.stringify([]));
      localStorage.removeItem('folioscan_theme_v1');
      localStorage.removeItem('folioscan_theme_updated_at_v1');
      localStorage.removeItem('folioscan_order_updated_at_v1');
    } catch {
      // Ignore storage errors
    }
    dirtyDocIdsRef.current.clear();
    pendingThemeDirtyRef.current = false;
    pendingOrderDirtyRef.current = false;
    themeUpdatedAtRef.current = '';
    orderUpdatedAtRef.current = '';
    lastLocalMutationSeqRef.current += 1;
    lastLocalMutationAtRef.current = 0;
    lastUploadSuccessAtRef.current = 0;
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
      if (cancelled) return;
      if (idbDocs !== null && idbMutationSeqRef.current === initialSeq) {
        docsRef.current = idbDocs;
        setDocs(idbDocs);
      }
      setIdbLoaded(true);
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
    let active = true;
    const unsub = initWorkspaceAuth(
      (u, token) => {
        setUser(u);
        setAccessToken(token);
        if (!token && navigator.onLine) {
          void trySilentWorkspaceTokenRefresh(u.uid, u.email).then((refreshed) => {
            if (active && refreshed && userRef.current?.uid === u.uid && !accessTokenRef.current) {
              setAccessToken(refreshed);
            }
          });
        }
      },
      () => {
        setUser(null);
        setAccessToken(null);
        setCloudHydratedUid(null);
        setSyncStatus('idle');
      }
    );
    return () => {
      active = false;
      unsub();
    };
  }, []);

  const syncNowToDrive = useCallback(
    (
      uid: string,
      token: string,
      _nextTheme?: 'light' | 'dark',
      _nextDocs?: ScannedDocument[],
      _nextPrefs?: LocalAiPreferences,
      options?: { keepalive?: boolean; skipPreRead?: boolean }
    ): Promise<void> => {
      const run = async () => {
        if (userRef.current?.uid !== uid || !accessTokenRef.current) return;
        const activeToken = accessTokenRef.current || token;
        setSyncStatus('syncing');
        try {
          // Always capture fresh live state from refs — never trust stale closure snapshots!
          let seqAtStart = lastLocalMutationSeqRef.current;
          let localTombstones = loadLocalDeletedTombstones();
          let remote: Awaited<ReturnType<typeof loadDriveSyncState>> = null;

          if (!options?.skipPreRead) {
            remote = await loadDriveSyncState(activeToken).catch((err) => {
              if (err instanceof Error && err.message === 'AUTH_EXPIRED') throw err;
              return null;
            });
          }

          // Re-read fresh refs AFTER the async Drive read so concurrent local/AI edits are NEVER clobbered!
          const curDocs = docsRef.current;
          const curTheme = themeRef.current;
          const curThemeTs = themeUpdatedAtRef.current;
          const curOrderTs = orderUpdatedAtRef.current;
          const curPrefs = aiPrefsRef.current;
          const mutationOccurredDuringRead = lastLocalMutationSeqRef.current !== seqAtStart;

          let mergedDocs = curDocs;
          let resolvedTheme = curTheme;
          let resolvedThemeTs = curThemeTs;
          let resolvedOrderTs = curOrderTs;
          let resolvedOrderIds = curDocs.map((d) => d.id);
          let resolvedPrefs = curPrefs;

          if (remote) {
            localTombstones = mergeDeletedTombstones(localTombstones, remote.deletedDocIds);
            saveLocalDeletedTombstones(localTombstones);

            const localOrderMs = Date.parse(curOrderTs || '') || 0;
            const remoteOrderMs = Date.parse(remote.orderUpdatedAt || '') || 0;
            const useLocalOrder =
              pendingOrderDirtyRef.current ||
              (localOrderMs > 0 && localOrderMs >= remoteOrderMs);
            const preferredOrderIds = useLocalOrder
              ? curDocs.map((d) => d.id)
              : Array.isArray(remote.galleryOrder) && remote.galleryOrder.length > 0
              ? remote.galleryOrder
              : undefined;

            mergedDocs = mergeDocumentsForAccount(
              curDocs,
              Array.isArray(remote.documents) ? remote.documents : [],
              true,
              localTombstones,
              {
                preferredOrderIds,
                protectedLocalIds: dirtyDocIdsRef.current,
              }
            );
            resolvedOrderIds = mergedDocs.map((d) => d.id);
            resolvedOrderTs = useLocalOrder
              ? curOrderTs
              : remote.orderUpdatedAt || curOrderTs;

            // Only push remote merges back into React state if NO new local mutation happened during fetch
            if (!mutationOccurredDuringRead) {
              const curSig = computeDocsSyncSignature(curDocs);
              const mergedSig = computeDocsSyncSignature(mergedDocs);
              if (curSig !== mergedSig && userRef.current?.uid === uid) {
                idbMutationSeqRef.current += 1;
                docsRef.current = mergedDocs;
                setDocs(mergedDocs);
              }
              if (!useLocalOrder && remote.orderUpdatedAt) {
                orderUpdatedAtRef.current = remote.orderUpdatedAt;
                try {
                  localStorage.setItem('folioscan_order_updated_at_v1', remote.orderUpdatedAt);
                } catch {
                  // Ignore
                }
              }
            }

            // Never let a stale remote theme clobber a local theme toggle
            const localThemeMs = Date.parse(curThemeTs || '') || 0;
            const remoteThemeMs = Date.parse(remote.themeUpdatedAt || '') || 0;
            if (
              !pendingThemeDirtyRef.current &&
              (remote.theme === 'dark' || remote.theme === 'light') &&
              remoteThemeMs > localThemeMs &&
              !mutationOccurredDuringRead
            ) {
              resolvedTheme = remote.theme;
              resolvedThemeTs = remote.themeUpdatedAt || '';
              themeRef.current = resolvedTheme;
              themeUpdatedAtRef.current = resolvedThemeTs;
              try {
                localStorage.setItem('folioscan_theme_updated_at_v1', resolvedThemeTs);
              } catch {
                // Ignore
              }
              setTheme(resolvedTheme);
            }

            resolvedPrefs = await resolveSyncedAiPreferences(remote.aiConfig, curPrefs, uid);
            const remoteAiTs = Date.parse(remote.aiConfig?.updatedAt || '') || 0;
            const localAiTs = Date.parse(curPrefs.updatedAt || '') || 0;
            if (remoteAiTs > localAiTs && !mutationOccurredDuringRead && userRef.current?.uid === uid) {
              aiPrefsRef.current = resolvedPrefs;
              setAiPrefs(resolvedPrefs);
            }
          }

          // Snapshot exactly what we are uploading so we only clear dirty flags for acknowledged versions
          const uploadedUpdatedAtById = new Map(
            mergedDocs.map((d) => [d.id, d.updatedAt || d.createdAt || ''])
          );
          const uploadedOrderSig = resolvedOrderIds.join(',');
          const payload = await buildCloudSyncPayload({
            uid,
            theme: resolvedTheme,
            themeUpdatedAt: resolvedThemeTs || undefined,
            galleryOrder: resolvedOrderIds,
            orderUpdatedAt: resolvedOrderTs || undefined,
            documents: mergedDocs,
            deletedDocIds: localTombstones,
            aiPrefs: resolvedPrefs,
          });
          await saveDriveSyncState(activeToken, payload, { keepalive: options?.keepalive });
          lastUploadSuccessAtRef.current = Date.now();
          lastRemoteCheckRef.current = Date.now();
          setSyncStatus('synced');
          setLastSyncedAt(payload.updatedAt);

          // Clear dirty tracking ONLY for items whose exact version we just uploaded
          for (const dirtyId of Array.from(dirtyDocIdsRef.current)) {
            const liveDoc = docsRef.current.find((d) => d.id === dirtyId);
            const uploadedTs = uploadedUpdatedAtById.get(dirtyId);
            if (!liveDoc) {
              // Deleted doc was acknowledged when tombstone uploaded
              if (localTombstones.some((t) => t.id === dirtyId)) {
                dirtyDocIdsRef.current.delete(dirtyId);
              }
            } else if ((liveDoc.updatedAt || liveDoc.createdAt || '') === uploadedTs) {
              dirtyDocIdsRef.current.delete(dirtyId);
            }
          }
          if (
            themeRef.current === resolvedTheme &&
            themeUpdatedAtRef.current === resolvedThemeTs
          ) {
            pendingThemeDirtyRef.current = false;
          }
          if (docsRef.current.map((d) => d.id).join(',') === uploadedOrderSig) {
            pendingOrderDirtyRef.current = false;
          }

          const stillDirty =
            dirtyDocIdsRef.current.size > 0 ||
            pendingThemeDirtyRef.current ||
            pendingOrderDirtyRef.current;

          if (!stillDirty) {
            clearPendingDriveSync(uid);
            setHasPendingSync(false);
          } else if (userRef.current?.uid === uid && accessTokenRef.current && navigator.onLine) {
            window.setTimeout(() => {
              const u = userRef.current;
              const t = accessTokenRef.current;
              if (u && u.uid === uid && t && navigator.onLine) {
                void syncNowToDrive(uid, t);
              }
            }, 80);
          }
        } catch (err) {
          setPendingDriveSync(uid);
          setHasPendingSync(true);
          if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
            clearCachedWorkspaceToken();
            const curUser = userRef.current;
            if (curUser && navigator.onLine) {
              const refreshed = await trySilentWorkspaceTokenRefresh(curUser.uid, curUser.email);
              if (refreshed && userRef.current?.uid === uid) {
                setAccessToken(refreshed);
                window.setTimeout(() => {
                  if (userRef.current?.uid === uid && navigator.onLine) {
                    void syncNowToDrive(uid, refreshed);
                  }
                }, 80);
                return;
              }
            }
            setAccessToken(null);
          }
          setSyncStatus('error');
        }
      };

      syncChainRef.current = syncChainRef.current.then(run, run);
      return syncChainRef.current;
    },
    []
  );

  const scheduleImmediateSync = useCallback(
    (_nextDocsOverride?: ScannedDocument[]) => {
      if (immediateSyncTimerRef.current) {
        window.clearTimeout(immediateSyncTimerRef.current);
      }
      immediateSyncTimerRef.current = window.setTimeout(() => {
        immediateSyncTimerRef.current = null;
        const curUser = userRef.current;
        const curToken = accessTokenRef.current;
        if (!curUser || !curToken || !navigator.onLine) return;
        if (cloudHydratedUidRef.current !== curUser.uid) return;
        void syncNowToDrive(curUser.uid, curToken);
      }, 60);
    },
    [syncNowToDrive]
  );

  useEffect(() => {
    if (!user || !idbLoaded) return;
    const prevUid = getLastSyncedAccountUid();
    if (prevUid && prevUid !== user.uid) {
      idbMutationSeqRef.current += 1;
      wipeLocalSessionState();
    } else if (!hasLocalLibraryEdits() && !hasPendingDriveSync(user.uid)) {
      const cleaned = prepareLocalDocsForAccount(docsRef.current, false);
      if (cleaned.length !== docsRef.current.length) {
        idbMutationSeqRef.current += 1;
        starterRectifiedRef.current = true;
        docsRef.current = cleaned;
        setDocs(cleaned);
      }
    }
    setHasPendingSync(hasPendingDriveSync(user.uid));
    setLastSyncedAccountUid(user.uid);
  }, [user, idbLoaded, wipeLocalSessionState]);

  // Silently re-acquire Drive token on focus/visibility if user is signed in without an active token
  useEffect(() => {
    if (!user || accessToken || !isOnline) return;
    let refreshing = false;
    const attemptSilent = () => {
      if (refreshing || document.visibilityState === 'hidden' || !navigator.onLine) return;
      refreshing = true;
      void trySilentWorkspaceTokenRefresh(user.uid, user.email)
        .then((refreshed) => {
          if (refreshed && userRef.current?.uid === user.uid && !accessTokenRef.current) {
            setAccessToken(refreshed);
          }
        })
        .finally(() => {
          refreshing = false;
        });
    };
    window.addEventListener('focus', attemptSilent);
    window.addEventListener('online', attemptSilent);
    document.addEventListener('visibilitychange', attemptSilent);
    return () => {
      window.removeEventListener('focus', attemptSilent);
      window.removeEventListener('online', attemptSilent);
      document.removeEventListener('visibilitychange', attemptSilent);
    };
  }, [user, accessToken, isOnline]);

  // Hydrate full per-account state from Google Drive `FolioScan/folioscan-sync.json` upon login
  useEffect(() => {
    if (!idbLoaded || !user || !accessToken || !isOnline) return;
    if (cloudHydratedUid === user.uid) return;

    let cancelled = false;
    setSyncStatus('syncing');

    void (async () => {
      try {
        const cloud = await loadDriveSyncState(accessToken);
        if (cancelled) return;

        idbMutationSeqRef.current += 1;
        const localEdited = hasLocalLibraryEdits() || hasPendingDriveSync(user.uid);
        let tombstones = loadLocalDeletedTombstones();
        let resolvedDocs = prepareLocalDocsForAccount(docsRef.current, localEdited);
        let resolvedTheme = themeRef.current;
        let resolvedPrefs = aiPrefsRef.current;

        if (cloud) {
          const cloudDocs = Array.isArray(cloud.documents) ? cloud.documents : [];
          tombstones = mergeDeletedTombstones(tombstones, cloud.deletedDocIds);
          saveLocalDeletedTombstones(tombstones);
          const localOrderMs = Date.parse(orderUpdatedAtRef.current || '') || 0;
          const remoteOrderMs = Date.parse(cloud.orderUpdatedAt || '') || 0;
          const useLocalOrder =
            pendingOrderDirtyRef.current || (localOrderMs > 0 && localOrderMs >= remoteOrderMs);
          resolvedDocs = mergeDocumentsForAccount(
            docsRef.current,
            cloudDocs,
            localEdited,
            tombstones,
            {
              preferredOrderIds: useLocalOrder
                ? docsRef.current.map((d) => d.id)
                : Array.isArray(cloud.galleryOrder) && cloud.galleryOrder.length > 0
                ? cloud.galleryOrder
                : undefined,
              protectedLocalIds: dirtyDocIdsRef.current,
            }
          );
          const localThemeMs = Date.parse(themeUpdatedAtRef.current || '') || 0;
          const remoteThemeMs = Date.parse(cloud.themeUpdatedAt || cloud.updatedAt || '') || 0;
          if (
            !pendingThemeDirtyRef.current &&
            (cloud.theme === 'dark' || cloud.theme === 'light') &&
            remoteThemeMs > localThemeMs
          ) {
            resolvedTheme = cloud.theme;
            themeUpdatedAtRef.current = cloud.themeUpdatedAt || cloud.updatedAt || '';
            try {
              localStorage.setItem('folioscan_theme_updated_at_v1', themeUpdatedAtRef.current);
            } catch {
              // Ignore
            }
          }
          if (!useLocalOrder && cloud.orderUpdatedAt) {
            orderUpdatedAtRef.current = cloud.orderUpdatedAt;
            try {
              localStorage.setItem('folioscan_order_updated_at_v1', cloud.orderUpdatedAt);
            } catch {
              // Ignore
            }
          }
          resolvedPrefs = await resolveSyncedAiPreferences(
            cloud.aiConfig,
            aiPrefsRef.current,
            user.uid
          );
          if (cancelled) return;

          docsRef.current = resolvedDocs;
          setDocs(resolvedDocs);
          themeRef.current = resolvedTheme;
          setTheme(resolvedTheme);
          aiPrefsRef.current = resolvedPrefs;
          setAiPrefs(resolvedPrefs);
          setLastSyncedAt(cloud.updatedAt || new Date().toISOString());

          // Immediately flush back to Drive if local scans, deletes, or multi-folder merge changed documents
          const cloudSig = computeDocsSyncSignature(cloudDocs);
          const resolvedSig = computeDocsSyncSignature(resolvedDocs);
          if (localEdited || pendingThemeDirtyRef.current || pendingOrderDirtyRef.current || cloudSig !== resolvedSig) {
            const mergedPayload = await buildCloudSyncPayload({
              uid: user.uid,
              theme: resolvedTheme,
              themeUpdatedAt: themeUpdatedAtRef.current || undefined,
              galleryOrder: resolvedDocs.map((d) => d.id),
              orderUpdatedAt: orderUpdatedAtRef.current || undefined,
              documents: resolvedDocs,
              deletedDocIds: tombstones,
              aiPrefs: resolvedPrefs,
            });
            await saveDriveSyncState(accessToken, mergedPayload);
            lastUploadSuccessAtRef.current = Date.now();
            if (!cancelled) {
              setLastSyncedAt(mergedPayload.updatedAt);
            }
          }
          dirtyDocIdsRef.current.clear();
          pendingThemeDirtyRef.current = false;
          pendingOrderDirtyRef.current = false;
          clearPendingDriveSync(user.uid);
          setHasPendingSync(false);
        } else {
          // Initialize Drive FolioScan sync file on first connection (never uploading starter demo docs)
          docsRef.current = resolvedDocs;
          setDocs(resolvedDocs);
          const initialPayload = await buildCloudSyncPayload({
            uid: user.uid,
            theme: resolvedTheme,
            themeUpdatedAt: themeUpdatedAtRef.current || undefined,
            galleryOrder: resolvedDocs.map((d) => d.id),
            orderUpdatedAt: orderUpdatedAtRef.current || undefined,
            documents: resolvedDocs,
            deletedDocIds: tombstones,
            aiPrefs: resolvedPrefs,
          });
          await saveDriveSyncState(accessToken, initialPayload);
          lastUploadSuccessAtRef.current = Date.now();
          if (!cancelled) {
            dirtyDocIdsRef.current.clear();
            pendingThemeDirtyRef.current = false;
            pendingOrderDirtyRef.current = false;
            clearPendingDriveSync(user.uid);
            setHasPendingSync(false);
            setLastSyncedAt(initialPayload.updatedAt);
          }
        }

        if (!cancelled) {
          lastRemoteCheckRef.current = Date.now();
          cloudHydratedUidRef.current = user.uid;
          setCloudHydratedUid(user.uid);
          setSyncStatus('synced');
          if (hasPendingDriveSync(user.uid)) {
            scheduleImmediateSync();
          }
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
  }, [idbLoaded, user, accessToken, isOnline, cloudHydratedUid, hydrationRetryTick, wipeLocalSessionState, scheduleImmediateSync]);

  // Retry initial Drive hydration automatically on mobile if the first network read failed
  useEffect(() => {
    if (!idbLoaded || !user || !accessToken || !isOnline) return;
    if (cloudHydratedUid === user.uid) return;
    const retry = () => setHydrationRetryTick((t) => t + 1);
    const timer = window.setTimeout(retry, 15_000);
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('online', retry);
      window.removeEventListener('focus', retry);
    };
  }, [idbLoaded, user, accessToken, isOnline, cloudHydratedUid, hydrationRetryTick]);

  // Background sync to Google Drive whenever docs, theme, or encrypted AI config changes
  useEffect(() => {
    if (!user) return;
    if (!accessToken || !isOnline) {
      if (hasLocalLibraryEdits() || dirtyDocIdsRef.current.size > 0 || pendingThemeDirtyRef.current) {
        setPendingDriveSync(user.uid);
        setHasPendingSync(true);
      }
      return;
    }
    if (cloudHydratedUid !== user.uid) return;
    // Only auto-push when something was actually mutated locally
    if (
      dirtyDocIdsRef.current.size === 0 &&
      !pendingThemeDirtyRef.current &&
      !pendingOrderDirtyRef.current &&
      !hasPendingDriveSync(user.uid)
    ) {
      return;
    }

    const timer = window.setTimeout(() => {
      void syncNowToDrive(user.uid, accessToken);
    }, 450);

    return () => window.clearTimeout(timer);
  }, [user, accessToken, isOnline, cloudHydratedUid, theme, docs, aiPrefs, syncNowToDrive]);

  // Flush any pending local edits immediately when leaving/backgrounding mobile browser + pull live remote changes
  useEffect(() => {
    if (!user || !accessToken || !isOnline || cloudHydratedUid !== user.uid) return;

    const pullRemoteUpdates = (force = false) => {
      if (document.visibilityState === 'hidden') return;
      const uid = user.uid;
      // Never fight active local edits or eventual-consistency lag right after uploading to Drive!
      if (
        dirtyDocIdsRef.current.size > 0 ||
        pendingThemeDirtyRef.current ||
        pendingOrderDirtyRef.current ||
        hasPendingDriveSync(uid)
      ) {
        if (accessTokenRef.current && navigator.onLine) {
          void syncNowToDrive(uid, accessTokenRef.current);
        }
        return;
      }
      if (!force && Date.now() - lastLocalMutationAtRef.current < 10_000) return;
      if (!force && Date.now() - lastUploadSuccessAtRef.current < 8_000) return;
      if (!force && Date.now() - lastRemoteCheckRef.current < 5_000) return;
      lastRemoteCheckRef.current = Date.now();
      const seqBeforePull = lastLocalMutationSeqRef.current;

      const runPull = async () => {
        if (userRef.current?.uid !== uid || !accessTokenRef.current) return;
        // Re-check dirty flags inside the serialized queue before touching Drive
        if (
          dirtyDocIdsRef.current.size > 0 ||
          pendingThemeDirtyRef.current ||
          pendingOrderDirtyRef.current ||
          lastLocalMutationSeqRef.current !== seqBeforePull
        ) {
          return;
        }
        const curToken = accessTokenRef.current;
        try {
          const cloud = await loadDriveSyncState(curToken);
          // Abort apply if ANY local edit happened while Drive was responding!
          if (
            !cloud ||
            !Array.isArray(cloud.documents) ||
            lastLocalMutationSeqRef.current !== seqBeforePull ||
            dirtyDocIdsRef.current.size > 0 ||
            pendingThemeDirtyRef.current ||
            pendingOrderDirtyRef.current
          ) {
            return;
          }

          const tombstones = mergeDeletedTombstones(loadLocalDeletedTombstones(), cloud.deletedDocIds);
          saveLocalDeletedTombstones(tombstones);

          const localOrderMs = Date.parse(orderUpdatedAtRef.current || '') || 0;
          const remoteOrderMs = Date.parse(cloud.orderUpdatedAt || '') || 0;
          const useRemoteOrder =
            Array.isArray(cloud.galleryOrder) &&
            cloud.galleryOrder.length > 0 &&
            remoteOrderMs > localOrderMs;
          const merged = mergeDocumentsForAccount(
            docsRef.current,
            cloud.documents,
            hasLocalLibraryEdits(),
            tombstones,
            {
              preferredOrderIds: useRemoteOrder
                ? cloud.galleryOrder
                : localOrderMs > 0
                ? docsRef.current.map((d) => d.id)
                : undefined,
              protectedLocalIds: dirtyDocIdsRef.current,
            }
          );

          const curSig = computeDocsSyncSignature(docsRef.current);
          const nextSig = computeDocsSyncSignature(merged);
          if (curSig !== nextSig && userRef.current?.uid === uid) {
            idbMutationSeqRef.current += 1;
            docsRef.current = merged;
            setDocs(merged);
            setLastSyncedAt(cloud.updatedAt || new Date().toISOString());
            if (useRemoteOrder && cloud.orderUpdatedAt) {
              orderUpdatedAtRef.current = cloud.orderUpdatedAt;
              try {
                localStorage.setItem('folioscan_order_updated_at_v1', cloud.orderUpdatedAt);
              } catch {
                // Ignore
              }
            }
          }

          // Only apply remote theme when remote has a strictly newer themeUpdatedAt timestamp
          const localThemeMs = Date.parse(themeUpdatedAtRef.current || '') || 0;
          const remoteThemeMs = Date.parse(cloud.themeUpdatedAt || '') || 0;
          if (
            (cloud.theme === 'dark' || cloud.theme === 'light') &&
            cloud.theme !== themeRef.current &&
            remoteThemeMs > localThemeMs
          ) {
            themeRef.current = cloud.theme;
            themeUpdatedAtRef.current = cloud.themeUpdatedAt || '';
            try {
              localStorage.setItem('folioscan_theme_updated_at_v1', themeUpdatedAtRef.current);
            } catch {
              // Ignore
            }
            setTheme(cloud.theme);
          }

          const resolvedPrefs = await resolveSyncedAiPreferences(cloud.aiConfig, aiPrefsRef.current, uid);
          const remoteAiTs = Date.parse(cloud.aiConfig?.updatedAt || '') || 0;
          const localAiTs = Date.parse(aiPrefsRef.current.updatedAt || '') || 0;
          if (remoteAiTs > localAiTs && userRef.current?.uid === uid) {
            aiPrefsRef.current = resolvedPrefs;
            setAiPrefs(resolvedPrefs);
          }
        } catch (err) {
          if (err instanceof Error && err.message === 'AUTH_EXPIRED') {
            clearCachedWorkspaceToken();
            const refreshed = await trySilentWorkspaceTokenRefresh(uid, userRef.current?.email);
            if (refreshed && userRef.current?.uid === uid) {
              setAccessToken(refreshed);
              return;
            }
            setAccessToken(null);
          }
        }
      };
      syncChainRef.current = syncChainRef.current.then(runPull, runPull);
    };

    const flushBeforeHide = () => {
      if (
        hasPendingDriveSync(user.uid) ||
        dirtyDocIdsRef.current.size > 0 ||
        pendingThemeDirtyRef.current ||
        pendingOrderDirtyRef.current
      ) {
        const activeTok = accessTokenRef.current || accessToken;
        if (activeTok) {
          void syncNowToDrive(user.uid, activeTok, undefined, undefined, undefined, {
            keepalive: true,
            skipPreRead: true,
          });
        }
      }
    };

    const onVisibilityOrHide = () => {
      if (document.visibilityState === 'hidden') {
        flushBeforeHide();
      } else {
        pullRemoteUpdates(true);
      }
    };

    const onPageHide = () => flushBeforeHide();
    const onFocusOrOnline = () => pullRemoteUpdates(true);
    const pollInterval = window.setInterval(() => pullRemoteUpdates(false), 15_000);

    window.addEventListener('focus', onFocusOrOnline);
    window.addEventListener('online', onFocusOrOnline);
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityOrHide);
    return () => {
      window.clearInterval(pollInterval);
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityOrHide);
    };
  }, [user, accessToken, isOnline, cloudHydratedUid, syncNowToDrive]);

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
      if (user && !accessToken && navigator.onLine) {
        const silentToken = await trySilentWorkspaceTokenRefresh(user.uid, user.email);
        if (silentToken) {
          setAccessToken(silentToken);
          setAuthError(null);
          setAuthIsDomainError(false);
          return silentToken;
        }
      }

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

  const handleEnsureGoogleToken = useCallback(async (): Promise<string | null> => {
    if (accessTokenRef.current) return accessTokenRef.current;
    return handleSignIn();
  }, []);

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
      await syncNowToDrive(user.uid, freshToken, themeRef.current, docsRef.current, aiPrefsRef.current);
      return;
    }
    await syncNowToDrive(user.uid, accessToken, themeRef.current, docsRef.current, aiPrefsRef.current);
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

  const markUserPendingSync = useCallback(() => {
    lastLocalMutationSeqRef.current += 1;
    lastLocalMutationAtRef.current = Date.now();
    const uid = userRef.current?.uid;
    if (!uid) return;
    setPendingDriveSync(uid);
    setHasPendingSync(true);
  }, []);

  const applyThemeChange = useCallback(
    (nextTheme: 'light' | 'dark') => {
      const nextTs = getMonotonicIsoTimestamp(themeUpdatedAtRef.current);
      themeUpdatedAtRef.current = nextTs;
      pendingThemeDirtyRef.current = true;
      try {
        localStorage.setItem('folioscan_theme_updated_at_v1', nextTs);
      } catch {
        // Ignore
      }
      themeRef.current = nextTheme;
      markUserPendingSync();
      setTheme(nextTheme);
      scheduleImmediateSync();
    },
    [markUserPendingSync, scheduleImmediateSync]
  );

  const applyPromotedCategories = (rawCategory: string, promotedIds: string[]) => {
    const targetCat = normalizeCategoryTag(rawCategory);
    if (targetCat === 'Autre' || isBroadCatchAllCategory(targetCat) || promotedIds.length === 0) return;
    const promotedSet = new Set(promotedIds);
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    markUserPendingSync();
    const nextDocs = docsRef.current.map((d) => {
      if (promotedSet.has(d.id) && d.category === 'Autre') {
        dirtyDocIdsRef.current.add(d.id);
        return { ...d, category: targetCat, updatedAt: getMonotonicIsoTimestamp(d.updatedAt) };
      }
      return d;
    });
    docsRef.current = nextDocs;
    setDocs(nextDocs);
    scheduleImmediateSync();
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
          if (isBroadCatchAllCategory(cat) && validIds.length < 2) continue;
          if (validIds.length >= 2 || (validIds.length >= 1 && existingSet.has(cat.toLowerCase()) && !isBroadCatchAllCategory(cat))) {
            for (const id of validIds) assignments.set(id, cat);
            if (!existingSet.has(cat.toLowerCase()) && !createdLabel) {
              createdLabel = cat;
            }
          }
        }

        if (assignments.size > 0 && !cancelled) {
          idbMutationSeqRef.current += 1;
          markLocalLibraryTouched();
          markUserPendingSync();
          const nextDocs = docsRef.current.map((d) => {
            const nextCat = assignments.get(d.id);
            return nextCat && d.category === 'Autre'
              ? { ...d, category: nextCat, updatedAt: new Date().toISOString() }
              : d;
          });
          docsRef.current = nextDocs;
          setDocs(nextDocs);
          scheduleImmediateSync(nextDocs);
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
  }, [docs, existingCategories, isOnline, markUserPendingSync, scheduleImmediateSync, showToast]);

  const handleSaveNewDoc = (doc: ScannedDocument) => {
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    markUserPendingSync();
    dirtyDocIdsRef.current.add(doc.id);
    const stampedDoc = { ...doc, updatedAt: getMonotonicIsoTimestamp(doc.updatedAt) };
    const nextDocs = [stampedDoc, ...docsRef.current];
    docsRef.current = nextDocs;
    // Mount DocumentEditorModal immediately underneath ScannerView so the crossfade never flashes the home screen
    setDocs(nextDocs);
    setEditorFromScanner(true);
    setActiveDocId(stampedDoc.id);
    setPendingImportFiles([]);
    scheduleImmediateSync();
    window.requestAnimationFrame(() => {
      setScannerOpen(false);
    });
    const needsReconnectHint = Boolean(userRef.current && (!accessTokenRef.current || !isOnline));
    const hasText =
      Boolean(stampedDoc.ocrText?.trim()) ||
      stampedDoc.pages.some((p) => Array.isArray(p.ocrBlocks) && p.ocrBlocks.length > 0);
    showToast(
      needsReconnectHint
        ? 'Enregistré localement — touchez « Synchroniser » pour envoyer sur Drive.'
        : hasText
        ? stampedDoc.sourceType === 'upload'
          ? 'Image prête et enregistrée.'
          : 'Document scanné et enregistré.'
        : 'Enregistré — analyse du texte en cours en arrière-plan…'
    );
  };

  const handleUpdateDoc = (updated: ScannedDocument) => {
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    markUserPendingSync();
    dirtyDocIdsRef.current.add(updated.id);
    const existing = docsRef.current.find((d) => d.id === updated.id);
    const stamped = {
      ...updated,
      updatedAt: getMonotonicIsoTimestamp(existing?.updatedAt, updated.updatedAt),
    };
    const nextDocs = docsRef.current.map((d) => (d.id === stamped.id ? stamped : d));
    docsRef.current = nextDocs;
    setDocs(nextDocs);
    scheduleImmediateSync();
  };

  const handlePatchDoc = (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => {
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    markUserPendingSync();
    dirtyDocIdsRef.current.add(docId);
    const nextDocs = docsRef.current.map((d) => {
      if (d.id !== docId) return d;
      const patched = updater(d);
      return {
        ...patched,
        updatedAt: getMonotonicIsoTimestamp(d.updatedAt, patched.updatedAt),
      };
    });
    docsRef.current = nextDocs;
    setDocs(nextDocs);
    scheduleImmediateSync();
  };

  const handleToggleStar = (docId: string) => {
    const match = docsRef.current.find((d) => d.id === docId);
    if (!match) return;
    const nextStarred = !Boolean(match.starred);
    handlePatchDoc(docId, (prev) => ({
      ...prev,
      starred: nextStarred,
      updatedAt: getMonotonicIsoTimestamp(prev.updatedAt),
    }));
    showToast(nextStarred ? 'Ajouté aux favoris.' : 'Retiré des favoris.');
  };

  const handleReplaceDocs = (updater: (prev: ScannedDocument[]) => ScannedDocument[]) => {
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    markUserPendingSync();
    const prevDocs = docsRef.current;
    const prevById = new Map(prevDocs.map((d) => [d.id, d]));
    const rawNext = updater(prevDocs);
    const nextIds = new Set(rawNext.map((d) => d.id));

    const removedDocs = prevDocs.filter((d) => !nextIds.has(d.id));
    for (const removed of removedDocs) {
      dirtyDocIdsRef.current.add(removed.id);
      recordLocalDeletedTombstone(removed.id);
    }
    if (removedDocs.length > 0) {
      setRecentDeletion({
        id: `del-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        docs: removedDocs,
        expiresAt: Date.now() + 60_000,
      });
    }

    const restoredIds = rawNext.filter((d) => !prevById.has(d.id)).map((d) => d.id);
    const restoredSet = new Set(restoredIds);
    if (restoredIds.length > 0) {
      removeLocalDeletedTombstone(restoredIds);
      setRecentDeletion((cur) => {
        if (!cur) return null;
        const remaining = cur.docs.filter((d) => !restoredSet.has(d.id));
        return remaining.length > 0 ? { ...cur, docs: remaining } : null;
      });
    }

    const normalizedNext = rawNext.map((d) => {
      const prev = prevById.get(d.id);
      if (!prev || restoredSet.has(d.id) || prev !== d) {
        dirtyDocIdsRef.current.add(d.id);
        return { ...d, updatedAt: getMonotonicIsoTimestamp(prev?.updatedAt, d.updatedAt) };
      }
      return d;
    });

    // Track explicit gallery order changes (e.g. move_document_position / sort_gallery)
    const prevOrder = prevDocs.filter((d) => nextIds.has(d.id)).map((d) => d.id).join(',');
    const nextOrder = normalizedNext.filter((d) => prevById.has(d.id)).map((d) => d.id).join(',');
    if (prevOrder !== nextOrder) {
      const nextOrderTs = getMonotonicIsoTimestamp(orderUpdatedAtRef.current);
      orderUpdatedAtRef.current = nextOrderTs;
      pendingOrderDirtyRef.current = true;
      try {
        localStorage.setItem('folioscan_order_updated_at_v1', nextOrderTs);
      } catch {
        // Ignore
      }
    }

    docsRef.current = normalizedNext;
    setDocs(normalizedNext);
    scheduleImmediateSync();
  };

  const handleDeleteDoc = (id: string) => {
    const deletedDoc = docsRef.current.find((d) => d.id === id) ?? null;
    idbMutationSeqRef.current += 1;
    markLocalLibraryTouched();
    markUserPendingSync();
    dirtyDocIdsRef.current.add(id);
    recordLocalDeletedTombstone(id);
    const nextDocs = docsRef.current.filter((d) => d.id !== id);
    docsRef.current = nextDocs;
    setDocs(nextDocs);
    setActiveDocId(null);
    scheduleImmediateSync();
    if (deletedDoc) {
      setRecentDeletion({
        id: `del-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        docs: [deletedDoc],
        expiresAt: Date.now() + 60_000,
      });
    } else {
      showToast('Document supprimé.');
    }
  };

  const handleRestoreRecentDeletion = (onlyDocIds?: string[]): number => {
    if (!recentDeletion || Date.now() > recentDeletion.expiresAt) {
      setRecentDeletion(null);
      showToast('Délai de restauration de 60 secondes expiré.', 'error');
      return 0;
    }
    const filterSet =
      Array.isArray(onlyDocIds) && onlyDocIds.length > 0 ? new Set(onlyDocIds) : null;
    const restoredDocs = filterSet
      ? recentDeletion.docs.filter((d) => filterSet.has(d.id))
      : recentDeletion.docs;
    if (restoredDocs.length === 0) {
      return 0;
    }
    const restoredIds = restoredDocs.map((d) => d.id);
    removeLocalDeletedTombstone(restoredIds);
    const existingIds = new Set(docsRef.current.map((d) => d.id));
    const toInsert = restoredDocs
      .filter((d) => !existingIds.has(d.id))
      .map((d) => ({ ...d, updatedAt: getMonotonicIsoTimestamp(d.updatedAt) }));
    if (toInsert.length > 0) {
      idbMutationSeqRef.current += 1;
      lastLocalMutationSeqRef.current += 1;
      lastLocalMutationAtRef.current = Date.now();
      for (const d of toInsert) {
        dirtyDocIdsRef.current.add(d.id);
      }
      markLocalLibraryTouched();
      markUserPendingSync();
      const nextDocs = [...toInsert, ...docsRef.current];
      docsRef.current = nextDocs;
      setDocs(nextDocs);
      scheduleImmediateSync(nextDocs);
    }
    const restoredIdSet = new Set(restoredIds);
    setRecentDeletion((cur) => {
      if (!cur) return null;
      const remaining = cur.docs.filter((d) => !restoredIdSet.has(d.id));
      return remaining.length > 0 ? { ...cur, docs: remaining } : null;
    });
    showToast(
      restoredDocs.length > 1
        ? `${restoredDocs.length} documents restaurés.`
        : `« ${restoredDocs[0].title} » restauré.`
    );
    return toInsert.length > 0 ? toInsert.length : restoredDocs.length;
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
        markUserPendingSync();
        const nextDocs = [newDoc, ...docsRef.current];
        docsRef.current = nextDocs;
        setDocs(nextDocs);
        if (promotedIds.length > 0 && resolvedCat !== 'Autre') {
          applyPromotedCategories(resolvedCat, promotedIds);
        }
        lastImportedId = newDoc.id;
      }
      scheduleImmediateSync();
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
      if (category === 'Favoris') {
        if (!d.starred) return false;
      } else if (category !== 'Tous' && d.category !== category) {
        return false;
      }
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
    const counts: Record<string, number> = { Tous: docs.length, Favoris: starredCount };
    for (const d of docs) {
      counts[d.category] = (counts[d.category] || 0) + 1;
    }
    return counts;
  }, [docs, starredCount]);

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
            onToggleTheme={() => {
              applyThemeChange(themeRef.current === 'dark' ? 'light' : 'dark');
            }}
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
                  {cat === 'Favoris' && (
                    <Star
                      className={`w-3 h-3 shrink-0 ${
                        active ? 'fill-[#FBBF24] text-[#FBBF24]' : 'fill-[#F59E0B] text-[#F59E0B]'
                      }`}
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
                <motion.div
                  key={doc.id}
                  layout
                  initial={{ opacity: 0, y: 14, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  transition={{
                    duration: 0.28,
                    delay: Math.min(idx * 0.045, 0.24),
                    ease: [0.22, 1, 0.36, 1],
                  }}
                  whileHover={{ y: -3, transition: { type: 'spring', stiffness: 380, damping: 26 } }}
                  className="group relative rounded-2xl bg-white/95 dark:bg-[#18181B]/95 border border-[#E5E2DB] dark:border-white/[0.08] overflow-hidden hover:border-[#9B72CB]/45 dark:hover:border-[#9B72CB]/55 hover:shadow-[0_18px_40px_rgba(20,20,19,0.12)] dark:hover:shadow-[0_20px_44px_rgba(0,0,0,0.45)] transition-all duration-300 flex flex-col"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setEditorFromScanner(false);
                      setActiveDocId(doc.id);
                    }}
                    className="w-full flex-1 text-left flex flex-col cursor-pointer focus:outline-none"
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
                  </button>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggleStar(doc.id);
                    }}
                    aria-label={doc.starred ? `Retirer ${doc.title} des favoris` : `Ajouter ${doc.title} aux favoris`}
                    aria-pressed={Boolean(doc.starred)}
                    data-testid={`card-star-${doc.id}`}
                    className={`absolute top-2 right-2 z-10 w-8 h-8 rounded-full flex items-center justify-center backdrop-blur-xs transition cursor-pointer ${
                      doc.starred
                        ? 'bg-black/60 text-[#FBBF24] opacity-100 shadow-xs'
                        : 'bg-black/35 text-white/90 opacity-85 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 hover:bg-black/55 hover:text-[#FBBF24]'
                    }`}
                  >
                    <Star className={`w-4 h-4 ${doc.starred ? 'fill-current' : ''}`} />
                  </button>
                </motion.div>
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
            onReplaceDocs={handleReplaceDocs}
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
            recentDeletion={recentDeletion}
            onRestoreRecentDeletion={handleRestoreRecentDeletion}
            onSetTheme={(nextTheme) => {
              applyThemeChange(nextTheme);
            }}
            onFilterGallery={({ category: nextCat, searchQuery }) => {
              if (nextCat) {
                const matchedCat = categories.find(
                  (c) => c.toLowerCase() === nextCat.toLowerCase()
                );
                setCategory(matchedCat || nextCat);
              }
              if (searchQuery !== undefined) {
                setSearch(searchQuery);
                if (!searchQuery) setSemanticOrder(null);
              }
            }}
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
        recentDeletion={recentDeletion}
        onRestoreRecentDeletion={handleRestoreRecentDeletion}
        onPromotedDocs={applyPromotedCategories}
        onPatchDocument={handlePatchDoc}
        onSetTheme={(nextTheme) => {
          applyThemeChange(nextTheme);
        }}
        onFilterGallery={({ category: nextCat, searchQuery }) => {
          if (nextCat) {
            const matchedCat = categories.find(
              (c) => c.toLowerCase() === nextCat.toLowerCase()
            );
            setCategory(matchedCat || nextCat);
          }
          if (searchQuery !== undefined) {
            setSearch(searchQuery);
            if (!searchQuery) setSemanticOrder(null);
          }
        }}
        onEnsureGoogleToken={handleEnsureGoogleToken}
        onUnauthorized={handleUnauthorized}
        onClose={() => setGalleryAssistantOpen(false)}
        onReplaceDocs={handleReplaceDocs}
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

      {/* Global 60-Second Undo Banner for Deleted Documents */}
      <AnimatePresence>
        {recentDeletion && deletionSecondsLeft > 0 && (
          <motion.div
            key={recentDeletion.id}
            initial={{ opacity: 0, y: 20, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 16, scale: 0.96 }}
            transition={{ type: 'spring', stiffness: 420, damping: 30 }}
            role="status"
            data-testid="restore-deleted-banner"
            className="fixed bottom-[max(5.5rem,calc(env(safe-area-inset-bottom)+4.75rem))] sm:bottom-6 left-1/2 -translate-x-1/2 z-[75] w-[min(420px,calc(100vw-2rem))] flex items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 border border-[#10B981]/35 bg-white/97 dark:bg-[#19191E]/97 backdrop-blur-xl text-[#141413] dark:text-[#F5F4F0] text-xs shadow-[0_18px_45px_rgba(0,0,0,0.18)]"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <Trash2 className="w-4 h-4 shrink-0 text-[#10B981]" />
              <div className="min-w-0">
                <p className="font-semibold truncate">
                  {recentDeletion.docs.length > 1
                    ? `${recentDeletion.docs.length} documents supprimés`
                    : 'Document supprimé'}
                </p>
                <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
                  {recentDeletion.docs.map((d) => d.title).join(', ')}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => handleRestoreRecentDeletion()}
                data-testid="restore-deleted-button"
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-xl text-[11px] font-semibold text-[#141413] dark:text-[#F5F4F0] bg-[#EFEDE8] dark:bg-[#2A2A32] hover:bg-[#E5E2DB] dark:hover:bg-[#34343D] transition cursor-pointer"
              >
                <Undo2 className="w-3.5 h-3.5 text-[#10B981]" />
                <span>Restaurer ({deletionSecondsLeft}s)</span>
              </button>
              <button
                type="button"
                onClick={() => setRecentDeletion(null)}
                aria-label="Fermer"
                className="w-7 h-7 rounded-lg flex items-center justify-center text-[#78716C] hover:text-[#141413] dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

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
