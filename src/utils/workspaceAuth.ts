import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const WORKSPACE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.compose',
];

const WORKSPACE_SESSION_TOKEN_KEY = 'folioscan_ws_token_v1';
export const WORKSPACE_TOKEN_TTL_MS = 50 * 60 * 1000;

export interface CachedSessionTokenRecord {
  uid: string;
  accessToken: string;
  expiresAt: number;
}

export function serializeSessionTokenRecord(
  uid: string,
  accessToken: string,
  now = Date.now(),
  ttlMs = WORKSPACE_TOKEN_TTL_MS
): string {
  const record: CachedSessionTokenRecord = {
    uid: uid.trim(),
    accessToken,
    expiresAt: now + ttlMs,
  };
  return JSON.stringify(record);
}

export function parseValidSessionTokenRecordWithExpiry(
  raw: string | null,
  expectedUid: string,
  now = Date.now()
): { accessToken: string; expiresAt: number } | null {
  if (!raw || !expectedUid) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedSessionTokenRecord>;
    if (
      typeof parsed?.uid !== 'string' ||
      typeof parsed?.accessToken !== 'string' ||
      typeof parsed?.expiresAt !== 'number'
    ) {
      return null;
    }
    if (parsed.uid !== expectedUid.trim()) return null;
    if (!parsed.accessToken.trim()) return null;
    if (parsed.expiresAt <= now) return null;
    return { accessToken: parsed.accessToken, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

export function parseValidSessionTokenRecord(
  raw: string | null,
  expectedUid: string,
  now = Date.now()
): string | null {
  return parseValidSessionTokenRecordWithExpiry(raw, expectedUid, now)?.accessToken ?? null;
}

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

function buildGoogleWorkspaceProvider(
  loginHint?: string | null,
  forceConsent = false
): GoogleAuthProvider {
  const p = new GoogleAuthProvider();
  for (const scope of WORKSPACE_SCOPES) {
    p.addScope(scope);
  }
  const cleanHint = typeof loginHint === 'string' ? loginHint.trim() : '';
  if (cleanHint) {
    p.setCustomParameters(
      forceConsent
        ? { login_hint: cleanHint, prompt: 'consent' }
        : { login_hint: cleanHint }
    );
  } else {
    p.setCustomParameters({ prompt: 'select_account' });
  }
  return p;
}

let isSigningIn = false;
let cachedAccessToken: string | null = null;
let cachedTokenUid: string | null = null;
let cachedTokenExpiresAt = 0;

function writeSessionToken(uid: string, accessToken: string): void {
  const now = Date.now();
  cachedAccessToken = accessToken;
  cachedTokenUid = uid;
  cachedTokenExpiresAt = now + WORKSPACE_TOKEN_TTL_MS;
  const serialized = serializeSessionTokenRecord(uid, accessToken, now, WORKSPACE_TOKEN_TTL_MS);
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(WORKSPACE_SESSION_TOKEN_KEY, serialized);
    }
  } catch {
    // Ignore restricted sessionStorage contexts
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(WORKSPACE_SESSION_TOKEN_KEY, serialized);
    }
  } catch {
    // Ignore restricted localStorage contexts
  }
}

function readValidTokenForUid(uid: string): string | null {
  const now = Date.now();
  if (
    cachedAccessToken &&
    cachedTokenUid === uid &&
    cachedTokenExpiresAt > now
  ) {
    return cachedAccessToken;
  }
  const stores: Storage[] = [];
  try {
    if (typeof sessionStorage !== 'undefined') stores.push(sessionStorage);
  } catch {
    // Ignore
  }
  try {
    if (typeof localStorage !== 'undefined') stores.push(localStorage);
  } catch {
    // Ignore
  }
  for (const store of stores) {
    try {
      const restored = parseValidSessionTokenRecordWithExpiry(
        store.getItem(WORKSPACE_SESSION_TOKEN_KEY),
        uid,
        now
      );
      if (restored) {
        cachedAccessToken = restored.accessToken;
        cachedTokenUid = uid;
        // Keep the real expiration timestamp instead of extending TTL on every reload
        cachedTokenExpiresAt = restored.expiresAt;
        return restored.accessToken;
      }
    } catch {
      // Ignore storage read errors
    }
  }
  return null;
}

export function initWorkspaceAuth(
  onAuthResolved: (user: User, token: string | null) => void,
  onSignedOut: () => void
) {
  return onAuthStateChanged(auth, (user) => {
    if (user) {
      const token = readValidTokenForUid(user.uid);
      onAuthResolved(user, token);
    } else if (!isSigningIn) {
      clearCachedWorkspaceToken();
      onSignedOut();
    }
  });
}

let gisLoadPromise: Promise<boolean> | null = null;
let silentRefreshPromise: Promise<string | null> | null = null;

function loadGoogleIdentityScript(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(false);
  }
  const win = window as unknown as {
    google?: { accounts?: { oauth2?: { initTokenClient?: unknown } } };
  };
  if (win.google?.accounts?.oauth2?.initTokenClient) {
    return Promise.resolve(true);
  }
  if (gisLoadPromise) return gisLoadPromise;
  gisLoadPromise = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-folioscan-gis="1"]');
    if (existing) {
      existing.addEventListener('load', () => resolve(true), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      window.setTimeout(() => resolve(Boolean(win.google?.accounts?.oauth2?.initTokenClient)), 3500);
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.dataset.folioscanGis = '1';
    script.onload = () => resolve(Boolean(win.google?.accounts?.oauth2?.initTokenClient));
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
    window.setTimeout(() => resolve(Boolean(win.google?.accounts?.oauth2?.initTokenClient)), 4500);
  });
  return gisLoadPromise;
}

/**
 * Attempts a silent background Google OAuth access token renewal (prompt: 'none')
 * for an already authenticated Firebase Google user when the 50-min token expires.
 */
export async function trySilentWorkspaceTokenRefresh(
  uid: string,
  loginHint?: string | null
): Promise<string | null> {
  const clientId = (firebaseConfig as { oAuthClientId?: string }).oAuthClientId;
  if (!uid || !clientId || typeof window === 'undefined') return null;

  const cached = readValidTokenForUid(uid);
  if (cached) return cached;

  if (silentRefreshPromise) return silentRefreshPromise;

  silentRefreshPromise = (async () => {
    try {
      const loaded = await loadGoogleIdentityScript();
      if (!loaded) return null;
      const win = window as unknown as {
        google?: {
          accounts?: {
            oauth2?: {
              initTokenClient?: (cfg: {
                client_id: string;
                scope: string;
                hint?: string;
                prompt?: string;
                callback: (resp: { access_token?: string; error?: string }) => void;
                error_callback?: () => void;
              }) => { requestAccessToken: (overrideConfig?: { prompt?: string }) => void };
            };
          };
        };
      };
      const initTokenClient = win.google?.accounts?.oauth2?.initTokenClient;
      if (!initTokenClient) return null;

      return await new Promise<string | null>((resolve) => {
        let settled = false;
        const finish = (token: string | null) => {
          if (settled) return;
          settled = true;
          resolve(token);
        };
        const timer = window.setTimeout(() => finish(null), 5000);
        try {
          const client = initTokenClient({
            client_id: clientId,
            scope: WORKSPACE_SCOPES.join(' '),
            ...(loginHint?.trim() ? { hint: loginHint.trim() } : {}),
            prompt: 'none',
            callback: (resp) => {
              window.clearTimeout(timer);
              if (resp?.access_token && !resp.error) {
                writeSessionToken(uid, resp.access_token);
                finish(resp.access_token);
              } else {
                finish(null);
              }
            },
            error_callback: () => {
              window.clearTimeout(timer);
              finish(null);
            },
          });
          client.requestAccessToken({ prompt: 'none' });
        } catch {
          window.clearTimeout(timer);
          finish(null);
        }
      });
    } finally {
      silentRefreshPromise = null;
    }
  })();

  return silentRefreshPromise;
}

export async function signInWithGoogleWorkspace(options?: {
  loginHint?: string | null;
}): Promise<{
  user: User;
  accessToken: string;
} | null> {
  try {
    isSigningIn = true;
    const provider = buildGoogleWorkspaceProvider(options?.loginHint);
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error("Impossible d'obtenir le jeton d'accès Google.");
    }
    writeSessionToken(result.user.uid, credential.accessToken);
    return { user: result.user, accessToken: credential.accessToken };
  } finally {
    isSigningIn = false;
  }
}

export function getCachedWorkspaceToken(): string | null {
  if (!cachedAccessToken || Date.now() >= cachedTokenExpiresAt) {
    return null;
  }
  return cachedAccessToken;
}

export function clearCachedWorkspaceToken(): void {
  cachedAccessToken = null;
  cachedTokenUid = null;
  cachedTokenExpiresAt = 0;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(WORKSPACE_SESSION_TOKEN_KEY);
    }
  } catch {
    // Ignore
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(WORKSPACE_SESSION_TOKEN_KEY);
    }
  } catch {
    // Ignore
  }
}

export function isUnauthorizedDomainError(err: unknown): boolean {
  const code = (err as { code?: string })?.code || '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return code === 'auth/unauthorized-domain' || msg.includes('auth/unauthorized-domain');
}

export function formatFirebaseAuthError(err: unknown): string {
  const code = (err as { code?: string })?.code || '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (code === 'auth/unauthorized-domain' || msg.includes('auth/unauthorized-domain')) {
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    return host
      ? `Ce domaine (${host}) n’est pas encore autorisé dans Firebase Auth.`
      : 'Ce domaine n’est pas encore autorisé dans Firebase Auth.';
  }
  if (code === 'auth/popup-blocked' || msg.includes('auth/popup-blocked')) {
    return 'La fenêtre de connexion Google a été bloquée par votre navigateur. Autorisez les pop-ups puis réessayez.';
  }
  if (code === 'auth/popup-closed-by-user' || msg.includes('auth/popup-closed-by-user')) {
    return 'Connexion Google annulée.';
  }
  if (code === 'auth/network-request-failed' || msg.includes('auth/network-request-failed')) {
    return 'Connexion réseau indisponible. Vérifiez votre accès internet.';
  }
  return msg || 'Connexion Google impossible.';
}

export async function signOutWorkspace(): Promise<void> {
  clearCachedWorkspaceToken();
  await auth.signOut();
}
