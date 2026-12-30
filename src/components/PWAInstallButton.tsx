import React, { useState } from 'react';
import { Download, Share, WifiOff, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

export const PWAInstallButton: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) return null;

  const handleClick = async () => {
    if (isInstallable) {
      await install();
    } else {
      setShowGuide(true);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        aria-label="Installer FolioScan sur cet appareil"
        className={`inline-flex items-center justify-center gap-2 rounded-xl border border-[#E5E2DB] dark:border-[#2E2D2A] bg-white dark:bg-[#191918] text-[#141413] dark:text-[#F5F4F0] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-[#D94126] ${
          compact ? 'h-10 px-3 text-xs font-medium' : 'w-full h-11 px-4 text-sm font-medium'
        }`}
      >
        <Download className="w-4 h-4 shrink-0" />
        <span>{compact ? 'Installer' : "Installer l'application"}</span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-xs p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pwa-guide-title"
          onClick={() => setShowGuide(false)}
        >
          <div
            className="w-full max-w-md rounded-t-3xl sm:rounded-2xl bg-white dark:bg-[#191918] p-6 border border-[#E5E2DB] dark:border-[#2E2D2A] shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 id="pwa-guide-title" className="text-lg font-semibold text-[#141413] dark:text-[#F5F4F0]">
                  Installer FolioScan
                </h3>
                <p className="mt-1 text-sm text-[#57534E] dark:text-[#A8A29E]">
                  Accès instantané depuis votre écran d’accueil, même hors ligne.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Fermer le guide d’installation"
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-[#57534E] hover:bg-[#EFEDE8] dark:hover:bg-[#222220] cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="mt-5 space-y-3 text-sm text-[#141413] dark:text-[#F5F4F0]">
              {isIOS ? (
                <>
                  <div className="flex items-start gap-3 p-3 rounded-xl bg-[#F7F6F3] dark:bg-[#222220]">
                    <span className="font-mono text-xs text-[#D94126] mt-0.5">01</span>
                    <p>
                      Touchez le bouton <strong>Partager</strong>{' '}
                      <Share className="inline w-4 h-4 mx-0.5 -mt-0.5" /> dans la barre Safari.
                    </p>
                  </div>
                  <div className="flex items-start gap-3 p-3 rounded-xl bg-[#F7F6F3] dark:bg-[#222220]">
                    <span className="font-mono text-xs text-[#D94126] mt-0.5">02</span>
                    <p>
                      Faites défiler puis sélectionnez <strong>Sur l’écran d’accueil</strong>.
                    </p>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-start gap-3 p-3 rounded-xl bg-[#F7F6F3] dark:bg-[#222220]">
                    <span className="font-mono text-xs text-[#D94126] mt-0.5">01</span>
                    <p>
                      Ouvrez le menu de votre navigateur (icône <strong>⋮</strong> ou icône d’installation dans la barre d’adresse).
                    </p>
                  </div>
                  <div className="flex items-start gap-3 p-3 rounded-xl bg-[#F7F6F3] dark:bg-[#222220]">
                    <span className="font-mono text-xs text-[#D94126] mt-0.5">02</span>
                    <p>
                      Choisissez <strong>Installer l’application</strong> ou <strong>Ajouter à l’écran d’accueil</strong>.
                    </p>
                  </div>
                </>
              )}
            </div>

            <button
              type="button"
              onClick={() => setShowGuide(false)}
              className="mt-6 w-full h-11 rounded-xl bg-[#141413] dark:bg-[#F5F4F0] text-white dark:text-[#141413] text-sm font-medium hover:opacity-90 transition cursor-pointer"
            >
              Compris
            </button>
          </div>
        </div>
      )}
    </>
  );
};

export const OfflineBanner: React.FC = () => {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;
  return (
    <div
      role="status"
      className="fixed bottom-20 lg:bottom-5 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 rounded-xl bg-[#141413] text-[#F7F6F3] dark:bg-[#F5F4F0] dark:text-[#141413] px-4 py-2.5 text-xs font-medium shadow-lg whitespace-nowrap"
    >
      <WifiOff className="w-4 h-4 text-[#D94126]" />
      <span>Mode hors ligne — vos documents locaux restent accessibles.</span>
    </div>
  );
};
