import React, { useEffect, useState } from 'react';
import { ExternalLink, FileText, FolderOpen, LogOut, RefreshCw, X } from 'lucide-react';
import type { User } from 'firebase/auth';
import type { WorkspaceDriveFile } from '../types';
import { formatBytes, formatShortDate, isSafeHttpUrl, mimeToShortLabel } from '../utils/scannerMath';

export const GoogleSignInButton: React.FC<{
  onClick: () => void;
  loading?: boolean;
  label?: string;
}> = ({ onClick, loading = false, label = 'Sign in with Google' }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={loading}
    className="gsi-material-button"
  >
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
    <span>{loading ? 'Connexion…' : label}</span>
  </button>
);

interface WorkspaceDrawerProps {
  open: boolean;
  onClose: () => void;
  user: User | null;
  accessToken: string | null;
  isSigningIn: boolean;
  authError: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onUnauthorized: () => void;
}

export const WorkspaceDrawer: React.FC<WorkspaceDrawerProps> = ({
  open,
  onClose,
  user,
  accessToken,
  isSigningIn,
  authError,
  onSignIn,
  onSignOut,
  onUnauthorized,
}) => {
  const [files, setFiles] = useState<WorkspaceDriveFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchFiles = async () => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/workspace/drive/files', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || data?.error || 'Impossible de lire Google Drive.');
      }
      setFiles(Array.isArray(data.files) ? data.files : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur Google Drive.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open && accessToken) {
      fetchFiles();
    }
  }, [open, accessToken]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="workspace-drawer-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl max-h-[85vh] flex flex-col rounded-t-3xl sm:rounded-2xl bg-white dark:bg-[#191918] border border-[#E5E2DB] dark:border-[#2E2D2A] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#E5E2DB] dark:border-[#2E2D2A]">
          <div>
            <h2 id="workspace-drawer-title" className="text-lg font-semibold text-[#141413] dark:text-[#F5F4F0]">
              Google Drive & Gmail
            </h2>
            <p className="text-xs text-[#78716C] dark:text-[#A8A29E]">
              Synchronisation directe avec votre compte Google
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fermer le panneau Google Workspace"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-[#57534E] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {!user || !accessToken ? (
            <div className="py-6 text-center space-y-5">
              <div className="mx-auto w-14 h-14 rounded-2xl bg-[#FDF1EE] dark:bg-[#2A1916] flex items-center justify-center">
                <FolderOpen className="w-7 h-7 text-[#D94126]" />
              </div>
              <div className="max-w-sm mx-auto space-y-2">
                <h3 className="text-base font-semibold text-[#141413] dark:text-[#F5F4F0]">
                  Connectez votre espace Google
                </h3>
                <p className="text-sm leading-relaxed text-[#57534E] dark:text-[#A8A29E]">
                  Connectez-vous pour enregistrer vos PDF dans <strong>Google Drive</strong>, consulter vos fichiers récents et envoyer vos scans par e-mail via <strong>Gmail</strong>.
                </p>
              </div>
              {authError && (
                <p className="text-xs text-[#B91C1C] bg-[#FEF2F2] dark:bg-[#2A1515] px-4 py-2.5 rounded-xl inline-block">
                  {authError}
                </p>
              )}
              <div>
                <GoogleSignInButton onClick={onSignIn} loading={isSigningIn} />
              </div>
            </div>
          ) : (
            <div className="space-y-5">
              <div className="flex items-center justify-between gap-4 pb-4 border-b border-[#E5E2DB] dark:border-[#2E2D2A]">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-[#141413] dark:text-[#F5F4F0] truncate">
                    {user.displayName || user.email}
                  </p>
                  <p className="text-xs text-[#78716C] truncate">{user.email}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={fetchFiles}
                    aria-label="Actualiser Google Drive"
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl border border-[#E5E2DB] dark:border-[#2E2D2A] text-[#57534E] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] cursor-pointer"
                  >
                    <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={onSignOut}
                    aria-label="Se déconnecter de Google"
                    className="inline-flex items-center gap-1.5 h-[38px] px-3 rounded-xl border border-[#E5E2DB] dark:border-[#2E2D2A] text-xs font-medium text-[#57534E] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Déconnecter</span>
                  </button>
                </div>
              </div>

              <div>
                <h3 className="text-sm font-semibold text-[#141413] dark:text-[#F5F4F0] mb-3">
                  Fichiers récents sur Google Drive
                </h3>

                {loading ? (
                  <div className="space-y-2.5">
                    {[1, 2, 3, 4].map((i) => (
                      <div key={i} className="h-14 rounded-xl bg-[#EFEDE8] dark:bg-[#222220] animate-pulse" />
                    ))}
                  </div>
                ) : error ? (
                  <div className="p-4 rounded-xl bg-[#FEF2F2] dark:bg-[#2A1515] text-sm text-[#B91C1C] space-y-3">
                    <p>{error}</p>
                    <button
                      type="button"
                      onClick={fetchFiles}
                      className="text-xs font-medium underline cursor-pointer"
                    >
                      Réessayer
                    </button>
                  </div>
                ) : files.length === 0 ? (
                  <div className="py-10 text-center text-sm text-[#78716C] border border-dashed border-[#E5E2DB] dark:border-[#2E2D2A] rounded-2xl">
                    Aucun fichier trouvé sur votre Google Drive pour le moment.
                  </div>
                ) : (
                  <ul className="divide-y divide-[#E5E2DB] dark:divide-[#2E2D2A]">
                    {files.map((f) => (
                      <li key={f.id} className="flex items-center justify-between gap-3 py-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-9 h-9 rounded-lg bg-[#F7F6F3] dark:bg-[#222220] flex items-center justify-center shrink-0">
                            <FileText className="w-4 h-4 text-[#57534E]" />
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-[#141413] dark:text-[#F5F4F0] truncate">
                              {f.name}
                            </p>
                            <p className="text-xs text-[#78716C] font-mono">
                              {mimeToShortLabel(f.mimeType)}
                              {f.size ? ` · ${formatBytes(Number(f.size))}` : ''}
                              {f.modifiedTime ? ` · ${formatShortDate(f.modifiedTime)}` : ''}
                            </p>
                          </div>
                        </div>
                        {f.webViewLink && isSafeHttpUrl(f.webViewLink) && (
                          <a
                            href={f.webViewLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Ouvrir ${f.name} dans Google Drive`}
                            className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-[#57534E] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] shrink-0"
                          >
                            <ExternalLink className="w-4 h-4" />
                          </a>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
