import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Camera,
  FolderOpen,
  Moon,
  Search,
  Sun,
  Upload,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type { DocCategory, ScannedDocument } from './types';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import {
  clearCachedWorkspaceToken,
  initWorkspaceAuth,
  signInWithGoogleWorkspace,
  signOutWorkspace,
} from './utils/workspaceAuth';
import {
  loadDocuments,
  loadTheme,
  saveDocuments,
  saveTheme,
} from './utils/storage';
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
import { renderPerspectiveScan } from './utils/imageProcessor';
import { PWAInstallButton } from './components/PWAInstallButton';
import { ScannerView } from './components/ScannerView';
import { DocumentEditorModal } from './components/DocumentEditorModal';
import { WorkspaceDrawer } from './components/WorkspaceGate';

export default function App() {
  const isOnline = useOnlineStatus();
  const [theme, setTheme] = useState<'light' | 'dark'>(() => loadTheme());
  const [docs, setDocs] = useState<ScannedDocument[]>(() => loadDocuments());
  const [category, setCategory] = useState<'Tous' | DocCategory>('Tous');
  const categories = useMemo(() => deriveDynamicCategories(docs), [docs]);
  const existingCategories = useMemo(
    () => categories.filter((c) => c !== 'Tous'),
    [categories]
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
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [importingFile, setImportingFile] = useState(false);
  const starterRectifiedRef = useRef(false);

  const [toast, setToast] = useState<{ message: string; tone: 'ok' | 'error' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Google Workspace Auth (strictly in-memory access token)
  const [user, setUser] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const showToast = (message: string, tone: 'ok' | 'error' = 'ok') => {
    setToast({ message, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  };

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    saveTheme(theme);
  }, [theme]);

  useEffect(() => {
    saveDocuments(docs);
  }, [docs]);

  useEffect(() => {
    const unsub = initWorkspaceAuth(
      (u, token) => {
        setUser(u);
        setAccessToken(token);
      },
      () => {
        setUser(null);
        setAccessToken(null);
      }
    );
    return unsub;
  }, []);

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

  const handleSignIn = async () => {
    setIsSigningIn(true);
    setAuthError(null);
    try {
      const result = await signInWithGoogleWorkspace();
      if (!result) return;
      setUser(result.user);
      setAccessToken(result.accessToken);
      showToast('Compte Google connecté.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connexion Google impossible.';
      setAuthError(msg);
      showToast(msg, 'error');
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await signOutWorkspace();
    setUser(null);
    setAccessToken(null);
    showToast('Compte Google déconnecté.');
  };

  const handleUnauthorized = () => {
    clearCachedWorkspaceToken();
    setAccessToken(null);
  };

  const handleSaveNewDoc = (doc: ScannedDocument) => {
    setDocs((prev) => [doc, ...prev]);
    setScannerOpen(false);
    setPendingImportFile(null);
    setActiveDocId(doc.id);
    showToast(doc.sourceType === 'upload' ? 'Image prête et enregistrée.' : 'Document scanné et enregistré.');
  };

  const handleUpdateDoc = (updated: ScannedDocument) => {
    setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
  };

  const handlePatchDoc = (docId: string, updater: (prev: ScannedDocument) => ScannedDocument) => {
    setDocs((prev) => prev.map((d) => (d.id === docId ? updater(d) : d)));
  };

  const handleDeleteDoc = (id: string) => {
    setDocs((prev) => prev.filter((d) => d.id !== id));
    setActiveDocId(null);
    showToast('Document supprimé.');
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportingFile(true);
    try {
      const normalizedMime = inferMimeType(file.name, file.type);

      // Route ALL image extensions (JPEG, PNG, WebP, AVIF, HEIC, HEIF, TIFF, BMP, GIF, SVG, ICO, JXL…)
      // through the EXACT SAME unified ScannerView review/crop/look/HD/OCR pipeline as camera capture!
      if (isImageFile(file.name, normalizedMime)) {
        setPendingImportFile(file);
        setScannerOpen(true);
        setImportingFile(false);
        return;
      }

      // Non-image documents (PDF, DOC/DOCX, ODT, RTF, XLS/XLSX, ODS, CSV/TSV, PPT/PPTX, ODP, TXT, MD, HTML, JSON, XML)
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const res = String(reader.result || '');
          resolve(res.split(',')[1] || '');
        };
        reader.onerror = () => reject(new Error('Lecture du fichier impossible.'));
        reader.readAsDataURL(file);
      });

      const res = await fetch('/api/ai/analyze-doc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileBase64: base64,
          mimeType: normalizedMime,
          fileName: file.name,
          existingCategories,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Analyse impossible.');
      const r = data.result || {};
      const newDoc: ScannedDocument = {
        id: `doc-${Date.now()}`,
        title: r.title || file.name.replace(/\.[^.]+$/, ''),
        category: normalizeCategoryTag(r.category),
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
      setDocs((prev) => [newDoc, ...prev]);
      setActiveDocId(newDoc.id);
      showToast('Fichier importé.');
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
      const res = await fetch('/api/ai/embed-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: q,
          documents: docs.map((d) => ({
            id: d.id,
            title: d.title,
            summary: d.summary,
            ocrText: d.ocrText,
            tags: d.tags,
          })),
        }),
      });
      const data = await res.json();
      if (res.ok && Array.isArray(data.results)) {
        setSemanticOrder(data.results.map((r: { id: string }) => r.id));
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

  return (
    <div className="min-h-screen bg-[#F7F6F3] dark:bg-[#111110] text-[#141413] dark:text-[#F5F4F0] flex flex-col">
      <input
        ref={fileInputRef}
        type="file"
        accept={ALL_IMPORT_ACCEPT_ATTR}
        className="hidden"
        onChange={handleImportFile}
      />

      {/* Compact Single-Line Header */}
      <header className="sticky top-0 z-30 h-14 border-b border-[#E5E2DB] dark:border-[#2E2D2A] bg-[#F7F6F3]/90 dark:bg-[#111110]/90 backdrop-blur-md">
        <div className="max-w-5xl mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 shrink-0">
            <img
              src="/icon.svg"
              alt="FolioScan"
              className="w-7 h-7 rounded-lg"
            />
            <span className="font-display text-lg font-semibold tracking-tight whitespace-nowrap">
              FolioScan
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <PWAInstallButton compact />

            <button
              type="button"
              onClick={() => setWorkspaceOpen(true)}
              aria-label="Google Drive et Gmail"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-[#57534E] dark:text-[#A8A29E] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] transition cursor-pointer"
            >
              <FolderOpen className="w-[18px] h-[18px]" />
            </button>

            <button
              type="button"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              aria-label={theme === 'dark' ? 'Mode clair' : 'Mode sombre'}
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-[#57534E] dark:text-[#A8A29E] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] transition cursor-pointer"
            >
              {theme === 'dark' ? <Sun className="w-[18px] h-[18px]" /> : <Moon className="w-[18px] h-[18px]" />}
            </button>
          </div>
        </div>
      </header>

      {/* Main Minimalist Content */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 pt-6 sm:pt-10 pb-28 sm:pb-16 space-y-6">
        {/* Clean Focal Action Area with BIG Scanner Button */}
        <section className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-5">
          <div className="space-y-1.5">
            <h1 className="font-display text-3xl sm:text-4xl font-semibold tracking-tight leading-[1.1]">
              Vos documents
            </h1>
            <p className="text-sm text-[#78716C] dark:text-[#A8A29E]">
              {docs.length} document{docs.length > 1 ? 's' : ''} · texte sélectionnable &amp; PDF instantané
            </p>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={importingFile}
              className="w-full sm:w-auto justify-center h-11 sm:h-14 px-5 rounded-2xl border border-[#E5E2DB] dark:border-[#2E2D2A] bg-white dark:bg-[#191918] text-sm font-medium text-[#141413] dark:text-[#F5F4F0] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] inline-flex items-center gap-2 transition cursor-pointer disabled:opacity-50"
            >
              <Upload className="w-4 h-4" />
              <span>{importingFile ? 'Import…' : 'Importer'}</span>
            </button>

            <motion.button
              type="button"
              whileHover={{ scale: 1.02 }}
              whileTap={{ scale: 0.96 }}
              onClick={() => {
                setPendingImportFile(null);
                setScannerOpen(true);
              }}
              data-testid="primary-scan-button"
              className="hidden sm:inline-flex h-14 px-8 rounded-2xl bg-[#D94126] hover:bg-[#BE351D] text-white text-base font-semibold items-center gap-3 shadow-[0_12px_30px_rgba(217,65,38,0.28)] hover:shadow-[0_16px_38px_rgba(217,65,38,0.38)] transition cursor-pointer"
            >
              <Camera className="w-5 h-5" />
              <span>Scanner</span>
            </motion.button>
          </div>
        </section>

        {/* Compact Search + Category Strip */}
        <section className="space-y-3">
          <form onSubmit={handleSemanticSearch} className="relative">
            <Search className="w-4 h-4 text-[#78716C] absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                if (!e.target.value.trim()) setSemanticOrder(null);
              }}
              placeholder="Rechercher un titre, montant, mot…"
              aria-label="Rechercher dans vos documents"
              className="w-full h-11 pl-11 pr-10 rounded-2xl bg-white dark:bg-[#191918] border border-[#E5E2DB] dark:border-[#2E2D2A] text-sm placeholder:text-[#A8A29E] focus:outline-none focus:border-[#D94126] transition"
            />
            {(search || searchingSemantic) && (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setSemanticOrder(null);
                }}
                aria-label="Effacer la recherche"
                className="w-8 h-8 flex items-center justify-center rounded-lg text-[#78716C] absolute right-2 top-1/2 -translate-y-1/2 hover:bg-[#EFEDE8] dark:hover:bg-[#222220] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </form>

          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 -mx-1 px-1">
            {categories.map((cat) => {
              const active = category === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategory(cat)}
                  className={`relative z-10 h-9 px-3.5 rounded-full text-xs font-medium whitespace-nowrap shrink-0 transition cursor-pointer ${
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
                  {cat}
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
                  type="button"
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.24, delay: Math.min(idx * 0.04, 0.2) }}
                  whileTap={{ scale: 0.97 }}
                  onClick={() => setActiveDocId(doc.id)}
                  className="group text-left rounded-2xl bg-white dark:bg-[#191918] border border-[#E5E2DB] dark:border-[#2E2D2A] overflow-hidden hover:border-[#D94126]/50 hover:shadow-[0_10px_28px_rgba(20,20,19,0.08)] transition cursor-pointer flex flex-col"
                >
                  <div className="aspect-[3/4] w-full bg-[#EFEDE8] dark:bg-[#222220] overflow-hidden relative">
                    {cover ? (
                      <img
                        src={cover}
                        alt={doc.title}
                        className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-300"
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
                    <p className="text-[11px] font-mono text-[#78716C] dark:text-[#A8A29E] truncate">
                      {formatShortDate(doc.updatedAt)} · {formatBytes(doc.sizeBytes)}
                    </p>
                  </div>
                </motion.button>
              );
            })}
          </section>
        )}
      </main>

      {/* Mobile Primary BIG Floating "Scanner" Button */}
      <div className="sm:hidden fixed inset-x-0 bottom-[max(1.1rem,env(safe-area-inset-bottom))] z-30 flex justify-center px-6 pointer-events-none">
        <motion.button
          type="button"
          whileTap={{ scale: 0.94 }}
          onClick={() => {
            setPendingImportFile(null);
            setScannerOpen(true);
          }}
          aria-label="Scanner un document"
          className="pointer-events-auto h-16 px-10 rounded-full bg-[#D94126] hover:bg-[#BE351D] text-white text-lg font-semibold flex items-center gap-3 shadow-[0_14px_34px_rgba(217,65,38,0.42)] cursor-pointer"
        >
          <Camera className="w-6 h-6" />
          <span>Scanner</span>
        </motion.button>
      </div>

      {/* Unified Full-Screen Auto-Scanner (handles both Camera capture AND File imports) */}
      <AnimatePresence>
        {scannerOpen && (
          <ScannerView
            isOnline={isOnline}
            initialImportFile={pendingImportFile}
            existingCategories={existingCategories}
            onClose={() => {
              setScannerOpen(false);
              setPendingImportFile(null);
            }}
            onSaveDocument={handleSaveNewDoc}
            onPatchDocument={handlePatchDoc}
          />
        )}
      </AnimatePresence>

      {/* Unified Single-Document View (Invisible OCR, In-Place Translation, Summary, Q&A, Export) */}
      <AnimatePresence>
        {activeDoc && (
          <DocumentEditorModal
            doc={activeDoc}
            existingCategories={existingCategories}
            onClose={() => setActiveDocId(null)}
            onUpdate={handleUpdateDoc}
            onDelete={handleDeleteDoc}
            user={user}
            accessToken={accessToken}
            isSigningIn={isSigningIn}
            onSignIn={handleSignIn}
            onUnauthorized={handleUnauthorized}
            onToast={showToast}
          />
        )}
      </AnimatePresence>

      {/* Google Drive & Gmail Drawer */}
      <WorkspaceDrawer
        open={workspaceOpen}
        onClose={() => setWorkspaceOpen(false)}
        user={user}
        accessToken={accessToken}
        isSigningIn={isSigningIn}
        authError={authError}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
        onUnauthorized={handleUnauthorized}
      />

      {/* Minimal Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 16 }}
            role="status"
            className={`fixed bottom-24 left-1/2 -translate-x-1/2 z-[80] max-w-[90vw] px-4 py-2.5 rounded-full text-xs font-medium shadow-xl pointer-events-none ${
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
