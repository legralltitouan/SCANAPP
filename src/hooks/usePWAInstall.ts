import { useEffect, useState } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

let capturedInstallPrompt: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e: Event) => {
    e.preventDefault();
    capturedInstallPrompt = e as BeforeInstallPromptEvent;
    listeners.forEach((fn) => fn());
  });
  window.addEventListener('appinstalled', () => {
    capturedInstallPrompt = null;
    listeners.forEach((fn) => fn());
  });
}

function detectIsStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.matchMedia?.('(display-mode: fullscreen)').matches ||
    window.matchMedia?.('(display-mode: minimal-ui)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true ||
    document.referrer.includes('android-app://')
  );
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(
    () => capturedInstallPrompt
  );
  const [isInstalled, setIsInstalled] = useState<boolean>(() => detectIsStandalone());
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    const checkStandalone = () => {
      setIsInstalled(detectIsStandalone());
    };
    checkStandalone();

    const ua = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(ua));

    const syncPrompt = () => {
      setDeferredPrompt(capturedInstallPrompt);
      checkStandalone();
    };
    listeners.add(syncPrompt);
    syncPrompt();

    const mediaStandalone = window.matchMedia?.('(display-mode: standalone)');
    const mediaFullscreen = window.matchMedia?.('(display-mode: fullscreen)');
    const mediaMinimal = window.matchMedia?.('(display-mode: minimal-ui)');

    mediaStandalone?.addEventListener?.('change', checkStandalone);
    mediaFullscreen?.addEventListener?.('change', checkStandalone);
    mediaMinimal?.addEventListener?.('change', checkStandalone);

    const onInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };
    window.addEventListener('appinstalled', onInstalled);

    return () => {
      listeners.delete(syncPrompt);
      mediaStandalone?.removeEventListener?.('change', checkStandalone);
      mediaFullscreen?.removeEventListener?.('change', checkStandalone);
      mediaMinimal?.removeEventListener?.('change', checkStandalone);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const install = async () => {
    const promptEvent = deferredPrompt || capturedInstallPrompt;
    if (!promptEvent) return false;
    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    if (outcome === 'accepted') {
      capturedInstallPrompt = null;
      setIsInstalled(true);
      setDeferredPrompt(null);
      return true;
    }
    return false;
  };

  return {
    isInstallable: Boolean(deferredPrompt || capturedInstallPrompt),
    isInstalled,
    isIOS,
    install,
  };
}
