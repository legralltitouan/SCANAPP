import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Check,
  Cloud,
  Eye,
  EyeOff,
  Loader2,
  LogOut,
  Moon,
  Sparkles,
  Sun,
  Trash2,
  User as UserIcon,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import { maskApiKey, type LocalAiPreferences } from '../utils/aiSettings';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { PWAInstallButton } from './PWAInstallButton';
import { AuthDiagnosticCard, GoogleSignInButton } from './WorkspaceGate';

export type DriveSyncStatus = 'idle' | 'syncing' | 'synced' | 'error';

interface AccountMenuPopoverProps {
  user: User | null;
  accessToken: string | null;
  isSigningIn: boolean;
  authError: string | null;
  authIsDomainError?: boolean;
  theme: 'light' | 'dark';
  syncStatus: DriveSyncStatus;
  lastSyncedAt: string | null;
  aiPrefs: LocalAiPreferences;
  onToggleTheme: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  onOpenWorkspace?: () => void;
  onManualSync: () => void;
  onUpdateAiPrefs: (next: LocalAiPreferences) => void;
  onRequestPurgeAllData: () => void;
  onToast: (message: string, tone?: 'ok' | 'error') => void;
}

export const AccountMenuPopover: React.FC<AccountMenuPopoverProps> = ({
  user,
  accessToken,
  isSigningIn,
  authError,
  authIsDomainError = false,
  theme,
  syncStatus,
  lastSyncedAt,
  aiPrefs,
  onToggleTheme,
  onSignIn,
  onSignOut,
  onManualSync,
  onUpdateAiPrefs,
  onRequestPurgeAllData,
  onToast,
}) => {
  const [open, setOpen] = useState(false);
  const [draftKey, setDraftKey] = useState(aiPrefs.apiKey);
  const [showKey, setShowKey] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const { isInstalled } = usePWAInstall();

  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraftKey(aiPrefs.apiKey);
    if (!aiPrefs.apiKey) setShowKey(false);
  }, [aiPrefs.apiKey]);

  useEffect(() => {
    setAvatarFailed(false);
  }, [user?.photoURL]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onOutside);
    window.addEventListener('keydown', onEsc);
    return () => {
      window.removeEventListener('pointerdown', onOutside);
      window.removeEventListener('keydown', onEsc);
    };
  }, [open]);

  const initials = (user?.displayName || user?.email || 'G')
    .trim()
    .charAt(0)
    .toUpperCase();

  return (
    <div ref={rootRef} className="relative flex items-center">
      {user ? (
        <motion.button
          type="button"
          whileTap={{ scale: 0.94 }}
          onClick={() => setOpen((v) => !v)}
          aria-label="Profil et paramètres du compte"
          aria-expanded={open}
          data-testid="account-menu-trigger"
          className="relative w-10 h-10 rounded-full p-[1.5px] bg-gradient-to-tr from-[#D94126]/65 via-[#9B72CB]/65 to-[#4285F4]/65 shadow-xs hover:shadow-md transition cursor-pointer"
        >
          <span className="w-full h-full rounded-full overflow-hidden bg-white dark:bg-[#1E1E24] flex items-center justify-center text-xs font-semibold text-[#141413] dark:text-white">
            {user.photoURL && !avatarFailed ? (
              <img
                src={user.photoURL}
                alt={user.displayName || 'Profil Google'}
                referrerPolicy="no-referrer"
                onError={() => setAvatarFailed(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              initials
            )}
          </span>
          <span
            aria-hidden="true"
            className={`absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full ring-2 ring-[#F7F6F3] dark:ring-[#101012] ${
              syncStatus === 'syncing'
                ? 'bg-[#9B72CB] animate-pulse'
                : syncStatus === 'error'
                ? 'bg-[#F59E0B]'
                : accessToken
                ? 'bg-[#10B981]'
                : 'bg-[#A8A29E]'
            }`}
          />
        </motion.button>
      ) : (
        <motion.button
          type="button"
          whileTap={{ scale: 0.96 }}
          onClick={() => setOpen((v) => !v)}
          aria-label="Se connecter et ouvrir le menu"
          aria-expanded={open}
          data-testid="account-menu-trigger"
          className="h-10 pl-2 pr-3 rounded-full border border-[#E5E2DB] dark:border-white/15 bg-white/90 dark:bg-[#1A1A20]/90 hover:border-[#9B72CB]/55 text-xs font-semibold text-[#141413] dark:text-[#F5F4F0] inline-flex items-center gap-2 shadow-xs transition cursor-pointer"
        >
          <span className="w-6 h-6 rounded-full bg-[#EFEDE8] dark:bg-[#272730] flex items-center justify-center text-[#57534E] dark:text-[#D4D4D8]">
            <UserIcon className="w-3.5 h-3.5" />
          </span>
          <span>Connexion</span>
        </motion.button>
      )}

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: -8, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.96 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            role="dialog"
            aria-label="Menu du compte"
            data-testid="account-menu-popover"
            className="absolute right-0 top-12 w-[min(340px,calc(100vw-2rem))] max-h-[82vh] overflow-y-auto rounded-3xl bg-white/97 dark:bg-[#18181D]/97 backdrop-blur-xl border border-[#E5E2DB] dark:border-white/10 shadow-[0_24px_64px_rgba(0,0,0,0.22)] p-3.5 space-y-2.5 z-50"
          >
            {/* Account Header + Connect / Disconnect */}
            {user ? (
              <div className="rounded-2xl bg-[#F5F4F0] dark:bg-[#222228] p-3 space-y-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-10 h-10 rounded-full overflow-hidden bg-white dark:bg-[#2C2C35] border border-black/10 flex items-center justify-center text-sm font-semibold shrink-0">
                    {user.photoURL && !avatarFailed ? (
                      <img
                        src={user.photoURL}
                        alt={user.displayName || 'Profil Google'}
                        referrerPolicy="no-referrer"
                        onError={() => setAvatarFailed(true)}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      initials
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-[#141413] dark:text-[#F5F4F0] truncate">
                      {user.displayName || 'Compte Google'}
                    </p>
                    <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] truncate">
                      {user.email}
                    </p>
                  </div>
                </div>

                {/* Sync indicator + Refresh / Reconnect / Sign Out */}
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#E5E2DB] dark:border-white/10">
                  <button
                    type="button"
                    onClick={() => {
                      if (!accessToken) {
                        onSignIn();
                      } else {
                        onManualSync();
                      }
                    }}
                    disabled={syncStatus === 'syncing' || isSigningIn}
                    className={`inline-flex items-center gap-1.5 text-[11px] font-medium cursor-pointer disabled:opacity-60 transition ${
                      !accessToken
                        ? 'text-[#D94126] dark:text-[#FF8A65] font-semibold hover:underline'
                        : 'text-[#57534E] dark:text-[#D4D4D8] hover:text-[#141413] dark:hover:text-white'
                    }`}
                  >
                    {syncStatus === 'syncing' || isSigningIn ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#9B72CB]" />
                    ) : (
                      <Cloud className={`w-3.5 h-3.5 ${accessToken ? 'text-[#10B981]' : 'text-[#D94126]'}`} />
                    )}
                    <span className="truncate">
                      {isSigningIn
                        ? 'Connexion…'
                        : syncStatus === 'syncing'
                        ? 'Sync Drive…'
                        : !accessToken
                        ? 'Reconnecter Drive'
                        : lastSyncedAt
                        ? 'Synchronisé sur Drive'
                        : 'Drive prêt'}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onSignOut();
                    }}
                    className="h-8 px-2.5 rounded-xl bg-white dark:bg-[#2A2A32] border border-[#E5E2DB] dark:border-white/10 text-[11px] font-semibold text-[#57534E] dark:text-[#E4E4E7] hover:text-[#B91C1C] hover:border-[#FECACA] inline-flex items-center gap-1.5 transition cursor-pointer shrink-0"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Déconnecter</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-2xl bg-[#F5F4F0] dark:bg-[#222228] p-3 space-y-2.5">
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold text-[#141413] dark:text-[#F5F4F0]">
                    Synchronisation Google Drive
                  </p>
                  <p className="text-[11px] text-[#78716C] dark:text-[#A1A1AA] leading-snug">
                    Sauvegardez vos documents, thème et clé API sur tous vos appareils.
                  </p>
                </div>
                {authError && (
                  <AuthDiagnosticCard error={authError} isDomainError={authIsDomainError} />
                )}
                <div className="flex justify-center">
                  <GoogleSignInButton onClick={onSignIn} loading={isSigningIn} />
                </div>
              </div>
            )}

            {/* Theme + App Install (Hidden if already running as installed app) */}
            <div className="space-y-1.5">
              <button
                type="button"
                onClick={onToggleTheme}
                className="w-full h-11 px-3 rounded-2xl flex items-center justify-between text-sm font-medium text-[#141413] dark:text-[#F5F4F0] hover:bg-[#F5F4F0] dark:hover:bg-[#24242B] transition cursor-pointer"
              >
                <span className="flex items-center gap-2.5">
                  {theme === 'dark' ? <Sun className="w-4 h-4 text-[#F59E0B]" /> : <Moon className="w-4 h-4" />}
                  <span>{theme === 'dark' ? 'Mode clair' : 'Mode sombre'}</span>
                </span>
              </button>

              {!isInstalled && <PWAInstallButton />}
            </div>

            {/* Gemini API Key — Minimalist, direct, transparent cascading in background */}
            {aiPrefs.apiKey ? (
              <div
                data-testid="gemini-key-card"
                className="p-3 rounded-2xl bg-[#F5F4F0] dark:bg-[#222228] border border-[#E5E2DB] dark:border-white/10 flex items-center justify-between gap-2.5"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-xl bg-[#9B72CB]/15 text-[#9B72CB] flex items-center justify-center shrink-0">
                    <Sparkles className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-[#141413] dark:text-[#F5F4F0]">
                        Clé API Gemini
                      </span>
                      <span className="inline-flex items-center px-1.5 py-0.2 rounded-full text-[9px] font-medium bg-[#10B981]/15 text-[#059669] dark:text-[#34D399]">
                        Active
                      </span>
                    </div>
                    <p className="text-[10px] font-mono text-[#78716C] dark:text-[#A1A1AA] truncate">
                      {maskApiKey(aiPrefs.apiKey)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onUpdateAiPrefs({
                      ...aiPrefs,
                      apiKey: '',
                      updatedAt: new Date().toISOString(),
                    });
                    setDraftKey('');
                    onToast('Clé API Gemini supprimée.');
                  }}
                  aria-label="Supprimer la clé API Gemini"
                  title="Supprimer la clé"
                  className="w-8 h-8 rounded-xl flex items-center justify-center text-[#78716C] hover:text-[#B91C1C] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3A1C1D] transition cursor-pointer shrink-0"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <div className="p-3 rounded-2xl bg-[#F5F4F0] dark:bg-[#222228] border border-[#E5E2DB] dark:border-white/10 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Sparkles className="w-3.5 h-3.5 text-[#9B72CB] shrink-0" />
                    <span className="text-xs font-semibold text-[#141413] dark:text-[#F5F4F0] truncate">
                      Clé API Gemini (optionnelle)
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <div className="relative flex-1">
                    <input
                      type={showKey ? 'text' : 'password'}
                      value={draftKey}
                      onChange={(e) => setDraftKey(e.target.value)}
                      placeholder="AIza…"
                      autoComplete="off"
                      aria-label="Entrer votre clé API Gemini"
                      className="w-full h-8.5 pl-2.5 pr-7 rounded-xl border border-[#E5E2DB] dark:border-[#2E2E36] bg-white dark:bg-[#1E1E24] text-xs font-mono text-[#141413] dark:text-white focus:outline-none focus:border-[#9B72CB]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey((v) => !v)}
                      aria-label={showKey ? 'Masquer la clé' : 'Afficher la clé'}
                      className="w-6 h-6 flex items-center justify-center rounded-lg text-[#78716C] hover:text-[#141413] dark:hover:text-white absolute right-1 top-1.5 cursor-pointer"
                    >
                      {showKey ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const cleaned = draftKey.trim();
                      if (!cleaned) return;
                      onUpdateAiPrefs({
                        ...aiPrefs,
                        apiKey: cleaned,
                        updatedAt: new Date().toISOString(),
                      });
                      onToast('Clé API Gemini enregistrée.');
                    }}
                    aria-label="Enregistrer la clé API"
                    className="h-8.5 px-2.5 rounded-xl bg-[#141413] dark:bg-[#F5F4F0] text-white dark:text-[#141413] text-xs font-semibold shrink-0 cursor-pointer hover:opacity-90 transition flex items-center justify-center"
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {/* Danger Zone: Purge all FolioScan data from Google Drive + local device */}
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onRequestPurgeAllData();
              }}
              data-testid="purge-folioscan-data"
              className="w-full h-10 px-3 rounded-2xl border border-[#FECACA]/80 dark:border-[#5C2324] bg-[#FEF2F2]/75 dark:bg-[#2B1718]/75 hover:bg-[#FEE2E2] dark:hover:bg-[#3A1C1D] text-xs font-semibold text-[#B91C1C] dark:text-[#F87171] flex items-center justify-center gap-2 transition cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Supprimer mes données FolioScan</span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

