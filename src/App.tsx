import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  AlertCircle,
  ChevronDown,
  Film,
  Globe,
  Info,
  Loader2,
  LogOut,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Star,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import {
  apiFetch,
  clearApiSessionToken,
  getDeviceLabel,
  getOrCreateDeviceId,
  refreshActiveSession,
  setApiSessionToken,
  useSessionStatus,
  verifyCandidateSessionToken,
} from './lib/apiClient';
import {
  addManualMediaToLibrary,
  appendRemainingSeasonsToLibrary,
  auth,
  bulkImportWatchlistTitles,
  consumeGoogleRedirectResult,
  deleteLibraryMedia,
  enrichManualMediaInLibrary,
  extractFirestoreErrorDetails,
  fetchMediaSeasons,
  mapGoogleAuthError,
  refreshFirebaseUserAndToken,
  saveDiscoveredMediaToLibrary,
  setLibraryWatchStatus,
  signInWithGoogle,
  signOutUser,
  subscribeUserLibrary,
  swapLibraryOrders,
  syncUpdatedSeasonsToLibrary,
  updateEpisodeSourceInFirestore,
  updateWatchProgress,
  upsertUserProfile,
  type ProfileSyncResult,
} from './lib/firebase';
import {
  formatPlaybackTime,
  normalizeVideoSource,
} from './lib/formatTime';
import {
  applyDocumentDirection,
  getSavedLang,
  mediaTypeLabelTranslated,
  setSavedLang,
  t,
  type AppLang,
} from './lib/i18n';
import {
  getEffectiveWatchStatus,
  getNextAppendOrder,
  sortByManualOrder,
  type ParsedBulkLine,
} from './lib/watchlist';
import type {
  DiscoveredMediaPayload,
  EpisodeItem,
  LibraryMedia,
  MediaType,
  SeasonData,
  SourceType,
  WatchStatus,
} from './types/media';
import { AddContentModal } from './components/AddContentModal';
import { AdminPanel } from './components/AdminPanel';
import { BulkImportModal } from './components/BulkImportModal';
import { DashboardView, type WatchlistFilter } from './components/DashboardView';
import { ImportBridgeModal } from './components/ImportBridgeModal';
import { LoginScreen, type AuthTabMode } from './components/LoginScreen';
import { MediaPoster } from './components/MediaPoster';
import { ShowDetailView } from './components/ShowDetailView';
import { WatchlistView } from './components/WatchlistView';
import { WatchView } from './components/WatchView';
import { WelcomeScreen } from './components/WelcomeScreen';

type ActiveSection = 'dashboard' | 'watchlist' | 'library';
type FilterType = 'all' | MediaType;

interface WatchTarget {
  mediaId: string;
  seasonNumber: number;
  episodeNumber: number;
}

interface ContextMenuState {
  x: number;
  y: number;
  item: LibraryMedia;
}

interface VerifiedSession {
  uid: string;
  role: 'user' | 'admin';
  username: string;
}

const WELCOME_SEEN_KEY = 'nyxo_welcome_seen';

function getInitialWelcomeSeen(): boolean {
  try {
    return window.localStorage.getItem(WELCOME_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

export default function App() {
  const [lang, setLang] = useState<AppLang>(() => getSavedLang());
  const langRef = useRef<AppLang>(lang);
  langRef.current = lang;
  const [welcomeSeen, setWelcomeSeen] = useState<boolean>(() => getInitialWelcomeSeen());

  const [user, setUser] = useState<User | null>(null);
  const [verifiedSession, setVerifiedSession] = useState<VerifiedSession | null>(null);
  const verifiedSessionRef = useRef<VerifiedSession | null>(null);
  verifiedSessionRef.current = verifiedSession;

  const [authReady, setAuthReady] = useState(false);
  const [authInitialMode, setAuthInitialMode] = useState<AuthTabMode>('signup');
  const [authNotice, setAuthNotice] = useState('');
  const [pendingGoogleUser, setPendingGoogleUser] = useState<{
    user: User;
    intent: 'user' | 'admin';
  } | null>(null);
  const [accountGoogleLoading, setAccountGoogleLoading] = useState(false);
  const accountGoogleLoadingRef = useRef(false);
  accountGoogleLoadingRef.current = accountGoogleLoading;
  const [accountGoogleError, setAccountGoogleError] = useState('');

  const [showAdminPanel, setShowAdminPanel] = useState(false);
  const [pendingOtpCount, setPendingOtpCount] = useState(0);

  const [library, setLibrary] = useState<LibraryMedia[]>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(true);
  const [libraryError, setLibraryError] = useState<{ code: string; message: string } | null>(null);
  const [libraryRetryNonce, setLibraryRetryNonce] = useState(0);
  const [isRetryingLibrary, setIsRetryingLibrary] = useState(false);

  // The users/{uid} document is what puts an account in the admin user list, so a failed profile
  // write is never discarded. This is the single place it is reported, and the single place to
  // add an on-screen notice if you want one.
  const reportProfileSyncFailure = useCallback((result: ProfileSyncResult) => {
    if (result.ok) return;
    console.error('[profile-sync] users/{uid} write failed:', result.code, result.error);
  }, []);

  const [activeSection, setActiveSection] = useState<ActiveSection>('dashboard');
  const [watchlistFilter, setWatchlistFilter] = useState<WatchlistFilter>('all');
  const [filterType, setFilterType] = useState<FilterType>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isBulkImportOpen, setIsBulkImportOpen] = useState(false);

  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [watchingTarget, setWatchingTarget] = useState<WatchTarget | null>(null);
  const [selectedSeasons, setSelectedSeasons] = useState<SeasonData[]>([]);
  const [isLoadingSeasons, setIsLoadingSeasons] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [pendingImport, setPendingImport] = useState<{ url: string; title: string } | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [signOutConfirmOpen, setSignOutConfirmOpen] = useState(false);
  const [deleteConfirmItem, setDeleteConfirmItem] = useState<LibraryMedia | null>(null);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const appExpiredModalRef = useRef<HTMLDivElement | null>(null);
  const appReauthButtonRef = useRef<HTMLButtonElement | null>(null);
  const sessionStatus = useSessionStatus();
  const [isReauthenticatingSession, setIsReauthenticatingSession] = useState(false);
  const [reauthError, setReauthError] = useState('');

  // Keep <html lang dir> synchronized
  useEffect(() => {
    applyDocumentDirection(lang);
  }, [lang]);

  const handleChangeLang = useCallback((nextLang: AppLang) => {
    setLang(nextLang);
    setSavedLang(nextLang);
  }, []);

  const handleCompleteWelcome = useCallback(() => {
    try {
      window.localStorage.setItem(WELCOME_SEEN_KEY, '1');
    } catch {
      // ignore storage quota errors
    }
    setWelcomeSeen(true);
  }, []);

  const handleReopenWelcome = useCallback(() => {
    try {
      window.localStorage.removeItem(WELCOME_SEEN_KEY);
    } catch {
      // ignore
    }
    setWelcomeSeen(false);
  }, []);

  const bootstrapServerSession = useCallback(
    async (
      firebaseUser: User,
      options?: { preserveOnNetworkError?: boolean }
    ): Promise<{ restored: boolean; requiresAdminPin?: boolean; banned?: boolean }> => {
      try {
        const { user: freshUser, idToken } = await refreshFirebaseUserAndToken(firebaseUser);
        setUser(freshUser);
        const res = await apiFetch('/api/auth/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            idToken,
            deviceId: getOrCreateDeviceId(),
            deviceLabel: getDeviceLabel(),
          }),
        });
        const data = await res.json().catch(() => null);

        if (res.ok && data?.authenticated && typeof data.sessionToken === 'string') {
          setApiSessionToken(
            data.sessionToken,
            typeof data.expiresInMs === 'number' ? data.expiresInMs : undefined
          );
          const resolvedRole: 'user' | 'admin' = data.role === 'admin' ? 'admin' : 'user';
          const resolvedUsername =
            data.user?.username ||
            freshUser.displayName ||
            (resolvedRole === 'admin' ? 'ADMIN' : 'User');
          setVerifiedSession({
            uid: freshUser.uid,
            role: resolvedRole,
            username: resolvedUsername,
          });
          setAuthNotice('');
          setReauthError('');
          upsertUserProfile(freshUser, '', '', resolvedRole === 'admin').then(reportProfileSyncFailure);
          setAuthReady(true);
          return { restored: true };
        }

        if (options?.preserveOnNetworkError && !res.ok && !data) {
          setReauthError(
            t(
              langRef.current,
              'تعذر الاتصال بالخادم لتجديد الجلسة. حاول مرة أخرى.',
              'Could not reach the server to restore your session. Please try again.'
            )
          );
          return { restored: false };
        }

        clearApiSessionToken();
        setVerifiedSession(null);

        if (data?.banned || data?.deleted) {
          setAuthNotice(
            data?.deleted
              ? t(
                  langRef.current,
                  'تم حذف هذا الحساب من قِبل الإدارة.',
                  'This account has been deleted by Admin.'
                )
              : t(
                  langRef.current,
                  'هذا الحساب موقوف من قِبل الإدارة.',
                  'This account has been suspended by the Admin.'
                )
          );
          await signOutUser().catch(() => {});
          setAuthReady(true);
          return { restored: false, banned: true };
        }

        if (data?.requiresAdminPin) {
          setAuthInitialMode('admin');
          setAuthNotice('');
          return { restored: false, requiresAdminPin: true };
        }

        setAuthInitialMode('returning');
        setAuthNotice('');
        return { restored: false };
      } catch {
        if (options?.preserveOnNetworkError) {
          setReauthError(
            t(
              langRef.current,
              'تعذر الاتصال بالخادم لتجديد الجلسة. حاول مرة أخرى.',
              'Could not reach the server to restore your session. Please try again.'
            )
          );
          return { restored: false };
        }
        clearApiSessionToken();
        setVerifiedSession(null);
        return { restored: false };
      } finally {
        setAuthReady(true);
      }
    },
    []
  );

  // Auth listener + Google redirect completion + Strict Server Session / Device Verification Handshake
  useEffect(() => {
    let initialCheckDone = false;
    let redirectOutcomeConsumed = false;

    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (accountGoogleLoadingRef.current) {
        setUser(firebaseUser);
        return;
      }

      if (!redirectOutcomeConsumed) {
        const redirectOutcome = await consumeGoogleRedirectResult();
        redirectOutcomeConsumed = true;

        if (redirectOutcome.status === 'error') {
          const msg = mapGoogleAuthError(redirectOutcome.error, langRef.current);
          handleCompleteWelcome();
          setAuthInitialMode(redirectOutcome.intent === 'admin' ? 'admin' : 'returning');
          setAuthNotice(msg);
          if (firebaseUser) {
            setAccountGoogleError(msg);
          }
        } else if (redirectOutcome.status === 'success') {
          handleCompleteWelcome();
          setUser(redirectOutcome.user);
          initialCheckDone = true;
          const result = await bootstrapServerSession(redirectOutcome.user);
          if (!result.restored && !result.banned) {
            const targetIntent = result.requiresAdminPin ? 'admin' : redirectOutcome.intent;
            setAuthInitialMode(targetIntent === 'admin' ? 'admin' : 'returning');
            setPendingGoogleUser({
              user: redirectOutcome.user,
              intent: targetIntent,
            });
          }
          return;
        }
      }

      setUser(firebaseUser);

      if (!firebaseUser) {
        clearApiSessionToken();
        setVerifiedSession(null);
        setShowAdminPanel(false);
        setPendingOtpCount(0);
        setAuthReady(true);
        initialCheckDone = true;
        return;
      }

      // If LoginScreen already authenticated this exact user session, keep it intact
      if (verifiedSessionRef.current && verifiedSessionRef.current.uid === firebaseUser.uid) {
        setAuthReady(true);
        initialCheckDone = true;
        return;
      }

      // If initial check already finished and we are unverified inside LoginScreen,
      // don't interfere with active OTP / Admin PIN steps.
      if (initialCheckDone && !verifiedSessionRef.current) {
        return;
      }

      initialCheckDone = true;
      await bootstrapServerSession(firebaseUser);
    });

    return () => unsub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Proactively refresh the HttpOnly device-cert cookie & session token every 10 minutes
  useEffect(() => {
    if (!verifiedSession || sessionStatus !== 'active') return;
    const PROACTIVE_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
    const timer = window.setInterval(() => {
      void refreshActiveSession({ force: true });
    }, PROACTIVE_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [verifiedSession, sessionStatus]);

  const routeToLoginFromExpiredSession = useCallback(
    async (targetMode: 'returning' | 'admin' = 'returning', notice?: string) => {
      clearApiSessionToken();
      setVerifiedSession(null);
      setReauthError('');
      setAuthInitialMode(targetMode);
      setAuthNotice(
        notice ||
          t(
            lang,
            'تعذر استعادة الجلسة، يرجى تسجيل الدخول مجدداً.',
            'Could not restore your session. Please sign in again.'
          )
      );
      if (targetMode !== 'admin') {
        await signOutUser().catch(() => {});
      }
    },
    [lang]
  );

  const handleReauthenticateSession = useCallback(async (): Promise<boolean> => {
    const activeFbUser = auth.currentUser || user;
    if (!activeFbUser) {
      await routeToLoginFromExpiredSession('returning');
      return false;
    }
    setIsReauthenticatingSession(true);
    setReauthError('');
    try {
      const { user: freshUser, idToken } = await refreshFirebaseUserAndToken(activeFbUser);
      setUser(freshUser);

      const res = await apiFetch('/api/auth/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken,
          deviceId: getOrCreateDeviceId(),
          deviceLabel: getDeviceLabel(),
        }),
      });
      const data = await res.json().catch(() => null);

      if (!res.ok || !data?.authenticated || typeof data.sessionToken !== 'string') {
        if (data?.banned) {
          await routeToLoginFromExpiredSession(
            'returning',
            t(
              lang,
              'هذا الحساب موقوف من قِبل الإدارة.',
              'This account has been suspended by the Admin.'
            )
          );
        } else if (data?.requiresAdminPin) {
          await routeToLoginFromExpiredSession('admin');
        } else {
          await routeToLoginFromExpiredSession('returning');
        }
        return false;
      }

      const refreshCheck = await verifyCandidateSessionToken(data.sessionToken);
      if (!refreshCheck.ok || !refreshCheck.sessionToken) {
        await routeToLoginFromExpiredSession(data.role === 'admin' ? 'admin' : 'returning');
        return false;
      }

      const resolvedRole: 'user' | 'admin' = data.role === 'admin' ? 'admin' : 'user';
      const resolvedUsername =
        data.user?.username ||
        freshUser.displayName ||
        (resolvedRole === 'admin' ? 'ADMIN' : 'User');

      setVerifiedSession({
        uid: freshUser.uid,
        role: resolvedRole,
        username: resolvedUsername,
      });
      setAuthNotice('');
      setReauthError('');
      setAuthReady(true);
      setApiSessionToken(
        refreshCheck.sessionToken,
        refreshCheck.expiresInMs ??
          (typeof data.expiresInMs === 'number' ? data.expiresInMs : undefined)
      );
      upsertUserProfile(freshUser, '', '', resolvedRole === 'admin').then(reportProfileSyncFailure);
      return true;
    } catch {
      await routeToLoginFromExpiredSession('returning');
      return false;
    } finally {
      setIsReauthenticatingSession(false);
    }
  }, [user, lang, routeToLoginFromExpiredSession]);

  const handleAuthenticated = useCallback(
    (payload: { user: User; role: 'user' | 'admin'; sessionToken: string }) => {
      setApiSessionToken(payload.sessionToken);
      setUser(payload.user);
      setVerifiedSession({
        uid: payload.user.uid,
        role: payload.role,
        username: payload.user.displayName || (payload.role === 'admin' ? 'ADMIN' : 'User'),
      });
      setLibraryError(null);
      setAuthNotice('');
      setReauthError('');
      setAuthReady(true);
      void refreshFirebaseUserAndToken(payload.user)
        .then(({ user: freshUser }) => {
          setUser(freshUser);
          if (freshUser.emailVerified || payload.role === 'admin') {
            upsertUserProfile(freshUser, '', '', payload.role === 'admin').then(reportProfileSyncFailure);
            setLibraryError(null);
            setLibraryRetryNonce((n) => n + 1);
          }
        })
        .catch(() => {});
    },
    []
  );

  const handleSignOut = useCallback(async () => {
    setAccountMenuOpen(false);
    setSignOutConfirmOpen(false);
    setAccountGoogleError('');
    setPendingGoogleUser(null);
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore logout network failure
    }
    clearApiSessionToken();
    setVerifiedSession(null);
    setShowAdminPanel(false);
    setPendingOtpCount(0);
    setSelectedMediaId(null);
    setWatchingTarget(null);
    await signOutUser().catch(() => {});
  }, []);

  const handleAccountGoogleSignIn = useCallback(async () => {
    if (accountGoogleLoadingRef.current) return;
    accountGoogleLoadingRef.current = true;
    setAccountGoogleLoading(true);
    setAccountGoogleError('');
    let safetyTimer: number | null = null;
    try {
      const flow = await signInWithGoogle();
      if (flow.redirected) {
        safetyTimer = window.setTimeout(() => {
          accountGoogleLoadingRef.current = false;
          setAccountGoogleLoading(false);
        }, 10_000);
        return;
      }

      const { user: freshUser } = await refreshFirebaseUserAndToken(flow.user);
      const result = await bootstrapServerSession(freshUser);
      if (result.restored) {
        setAccountMenuOpen(false);
        setAccountGoogleError('');
        setLibraryError(null);
        setLibraryRetryNonce((n) => n + 1);
        return;
      }

      if (result.banned) {
        setAccountMenuOpen(false);
        setAuthNotice(
          t(
            langRef.current,
            'هذا الحساب موقوف من قِبل الإدارة.',
            'This account has been suspended by the Admin.'
          )
        );
        return;
      }

      const nextIntent: 'user' | 'admin' = result.requiresAdminPin ? 'admin' : 'user';
      clearApiSessionToken();
      setVerifiedSession(null);
      setAccountMenuOpen(false);
      setAuthInitialMode(nextIntent === 'admin' ? 'admin' : 'returning');
      setPendingGoogleUser({
        user: freshUser,
        intent: nextIntent,
      });
    } catch (err) {
      if (safetyTimer !== null) window.clearTimeout(safetyTimer);
      setAccountGoogleError(mapGoogleAuthError(err, langRef.current));
    } finally {
      accountGoogleLoadingRef.current = false;
      setAccountGoogleLoading(false);
    }
  }, [bootstrapServerSession]);

  const isVerifiedAdmin = verifiedSession?.role === 'admin';
  const displayUsername =
    verifiedSession?.username ||
    user?.displayName ||
    (isVerifiedAdmin ? 'ADMIN' : t(lang, 'حسابي', 'Account'));

  // Poll pending OTP count silently for Admin header badge
  useEffect(() => {
    if (!isVerifiedAdmin || !verifiedSession) return;
    let active = true;

    const refreshOtpBadge = async () => {
      try {
        const res = await apiFetch('/api/admin/overview');
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        if (active && Array.isArray(data?.pendingOtps)) {
          setPendingOtpCount(data.pendingOtps.length);
        }
      } catch {
        // silent background check
      }
    };

    refreshOtpBadge();
    const timer = window.setInterval(refreshOtpBadge, 20000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isVerifiedAdmin, verifiedSession]);

  // Close right-click context menu on outside click, scroll, or Escape
  useEffect(() => {
    if (!contextMenu) return;
    const closeMenu = () => setContextMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('click', closeMenu);
    window.addEventListener('scroll', closeMenu, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('click', closeMenu);
      window.removeEventListener('scroll', closeMenu, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [contextMenu]);

  // Close account dropdown menu on outside click or Escape, and close sign-out confirm on Escape
  useEffect(() => {
    if (!accountMenuOpen && !signOutConfirmOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        accountMenuOpen &&
        accountMenuRef.current &&
        !accountMenuRef.current.contains(e.target as Node)
      ) {
        setAccountMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAccountMenuOpen(false);
        setSignOutConfirmOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [accountMenuOpen, signOutConfirmOpen]);

  // Subscribe to user's Firestore library (ONLY when server + device verified)
  useEffect(() => {
    if (!authReady || !user || !verifiedSession) {
      setLibrary([]);
      setLibraryError(null);
      setLoadingLibrary(false);
      return;
    }
    setLoadingLibrary(true);
    setLibraryError(null);
    const unsub = subscribeUserLibrary(
      user.uid,
      (items) => {
        setLibrary(items);
        setLibraryError(null);
        setLoadingLibrary(false);
      },
      (err) => {
        setLoadingLibrary(false);
        setLibraryError(extractFirestoreErrorDetails(err));
      }
    );
    return () => unsub();
  }, [authReady, user, verifiedSession, libraryRetryNonce]);

  const handleRetryLibrary = useCallback(async () => {
    if (!user) return;
    setIsRetryingLibrary(true);
    try {
      const { user: freshUser } = await refreshFirebaseUserAndToken(user);
      setUser(freshUser);
      if (freshUser.emailVerified || verifiedSession?.role === 'admin') {
        await upsertUserProfile(freshUser, '', '', verifiedSession?.role === 'admin').then(reportProfileSyncFailure);
      }
      setLibraryError(null);
      setLibraryRetryNonce((n) => n + 1);
    } finally {
      setIsRetryingLibrary(false);
    }
  }, [user, verifiedSession]);

  // Auto-refresh token when returning to the tab after verifying email in another tab
  useEffect(() => {
    if (!authReady || !user || !verifiedSession) return;
    if (user.emailVerified && libraryError?.code !== 'permission-denied') return;

    const refreshOnFocus = async () => {
      if (document.visibilityState === 'hidden') return;
      const { user: freshUser } = await refreshFirebaseUserAndToken(user);
      if (freshUser.emailVerified) {
        setUser(freshUser);
        await upsertUserProfile(freshUser, '', '', verifiedSession.role === 'admin').then(reportProfileSyncFailure);
        setLibraryError(null);
        setLibraryRetryNonce((n) => n + 1);
      }
    };

    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('visibilitychange', refreshOnFocus);
    return () => {
      window.removeEventListener('focus', refreshOnFocus);
      document.removeEventListener('visibilitychange', refreshOnFocus);
    };
  }, [authReady, user, verifiedSession, libraryError?.code]);

  // Handle ?importUrl=... sent by NYXO Companion Browser Extension
  useEffect(() => {
    if (!authReady || !user || !verifiedSession) return;
    const params = new URLSearchParams(window.location.search);
    const importUrl = params.get('importUrl');
    const importTitle =
      params.get('importTitle') || t(lang, 'فيديو من المتصفح', 'Video from Browser');
    if (!importUrl) return;

    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('importUrl');
    cleanUrl.searchParams.delete('importTitle');
    window.history.replaceState({}, '', cleanUrl.toString());

    setPendingImport({
      url: importUrl,
      title: importTitle.slice(0, 120),
    });
  }, [authReady, user, verifiedSession, lang]);

  const activeInspectMediaId = watchingTarget?.mediaId || selectedMediaId;

  // Load seasons when opening a library card or watch view
  useEffect(() => {
    if (!user || !verifiedSession || !activeInspectMediaId) {
      setSelectedSeasons([]);
      return;
    }
    let cancelled = false;
    setIsLoadingSeasons(true);
    fetchMediaSeasons(user.uid, activeInspectMediaId)
      .then((seasons) => {
        if (!cancelled) setSelectedSeasons(seasons);
      })
      .catch(() => {
        if (!cancelled) setSelectedSeasons([]);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingSeasons(false);
      });
    return () => {
      cancelled = true;
    };
  }, [user, verifiedSession, activeInspectMediaId]);

  const selectedMedia = useMemo(
    () => library.find((item) => item.id === activeInspectMediaId) || null,
    [library, activeInspectMediaId]
  );

  const showAppExpiredModal =
    sessionStatus === 'expired' && !(selectedMedia && watchingTarget && !isLoadingSeasons);

  // Focus trap & containment inside App-level expired-session modal
  useEffect(() => {
    if (!showAppExpiredModal) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const focusDialog = () => {
      if (appReauthButtonRef.current && !appReauthButtonRef.current.disabled) {
        appReauthButtonRef.current.focus();
      } else {
        appExpiredModalRef.current?.focus();
      }
    };
    const rafId = window.requestAnimationFrame(focusDialog);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key !== 'Tab') return;
      const modalEl = appExpiredModalRef.current;
      if (!modalEl) return;
      const focusables = Array.from(
        modalEl.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null || el === modalEl);
      if (focusables.length === 0) {
        e.preventDefault();
        modalEl.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || !modalEl.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const modalEl = appExpiredModalRef.current;
      if (!modalEl) return;
      const target = e.target as Node | null;
      if (target && !modalEl.contains(target)) {
        e.stopPropagation();
        focusDialog();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      if (prevFocused && prevFocused.isConnected && typeof prevFocused.focus === 'function') {
        prevFocused.focus();
      }
    };
  }, [showAppExpiredModal]);

  useEffect(() => {
    if (showAppExpiredModal && !isReauthenticatingSession) {
      const rafId = window.requestAnimationFrame(() => {
        appReauthButtonRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [showAppExpiredModal, isReauthenticatingSession]);

  const orderedLibrary = useMemo(() => sortByManualOrder(library), [library]);

  const continueWatchingList = useMemo(
    () => orderedLibrary.filter((item) => getEffectiveWatchStatus(item) === 'watching'),
    [orderedLibrary]
  );

  const spotlightMedia = useMemo(() => {
    if (activeSection !== 'library' || filterType !== 'all' || searchQuery.trim()) return null;
    return continueWatchingList[0] || orderedLibrary[0] || null;
  }, [activeSection, filterType, searchQuery, continueWatchingList, orderedLibrary]);

  const typeCounts = useMemo(() => {
    const counts: Record<FilterType, number> = {
      all: orderedLibrary.length,
      movie: 0,
      series: 0,
      anime: 0,
      cartoon: 0,
    };
    for (const item of orderedLibrary) {
      if (item.mediaType in counts) {
        counts[item.mediaType] += 1;
      }
    }
    return counts;
  }, [orderedLibrary]);

  const filteredLibrary = useMemo(() => {
    return orderedLibrary.filter((item) => {
      const matchesType = filterType === 'all' || item.mediaType === filterType;
      const q = searchQuery.trim().toLowerCase();
      const matchesQuery =
        !q ||
        item.title.toLowerCase().includes(q) ||
        (item.originalTitle || '').toLowerCase().includes(q);
      return matchesType && matchesQuery;
    });
  }, [orderedLibrary, filterType, searchQuery]);

  const handleConfirmAddMedia = async (
    discovered: DiscoveredMediaPayload
  ): Promise<{ id: string; order: number }> => {
    if (!user) {
      throw new Error(t(lang, 'يرجى تسجيل الدخول أولاً.', 'Please sign in first.'));
    }
    const { user: freshUser } = await refreshFirebaseUserAndToken(user);
    setUser(freshUser);
    if (freshUser.emailVerified || verifiedSession?.role === 'admin') {
      await upsertUserProfile(freshUser, '', '', verifiedSession?.role === 'admin').then(reportProfileSyncFailure);
    }
    const nextOrder = getNextAppendOrder(library);
    const newId = await saveDiscoveredMediaToLibrary(freshUser.uid, discovered, nextOrder);
    setLibraryError(null);
    setShowAdminPanel(false);
    return { id: newId, order: nextOrder };
  };

  const handleConfirmManualAdd = async (params: {
    title: string;
    year: number;
    mediaType: MediaType;
  }): Promise<{ id: string; order: number }> => {
    if (!user) {
      throw new Error(t(lang, 'يرجى تسجيل الدخول أولاً.', 'Please sign in first.'));
    }
    const { user: freshUser } = await refreshFirebaseUserAndToken(user);
    setUser(freshUser);
    if (freshUser.emailVerified || verifiedSession?.role === 'admin') {
      await upsertUserProfile(freshUser, '', '', verifiedSession?.role === 'admin').then(reportProfileSyncFailure);
    }
    const nextOrder = getNextAppendOrder(library);
    const newId = await addManualMediaToLibrary(freshUser.uid, {
      title: params.title,
      year: params.year,
      mediaType: params.mediaType,
      order: nextOrder,
    });
    setLibraryError(null);
    setShowAdminPanel(false);
    return { id: newId, order: nextOrder };
  };

  const handleBulkImportEntries = async (
    entries: ParsedBulkLine[],
    mediaType: MediaType
  ) => {
    if (!user) {
      throw new Error(t(lang, 'يرجى تسجيل الدخول أولاً.', 'Please sign in first.'));
    }
    const { user: freshUser } = await refreshFirebaseUserAndToken(user);
    setUser(freshUser);
    if (freshUser.emailVerified || verifiedSession?.role === 'admin') {
      await upsertUserProfile(freshUser, '', '', verifiedSession?.role === 'admin').then(reportProfileSyncFailure);
    }
    const startOrder = getNextAppendOrder(library);
    return bulkImportWatchlistTitles(freshUser.uid, entries, startOrder, mediaType);
  };

  const handleToggleDoneOneTap = async (item: LibraryMedia) => {
    if (!user) return;
    const current = getEffectiveWatchStatus(item);
    const nextStatus: WatchStatus =
      current === 'completed'
        ? item.lastPositionSeconds > 5 ||
          item.lastWatchedEpisode > 1 ||
          item.lastWatchedSeason > 1
          ? 'watching'
          : 'unwatched'
        : 'completed';
    await setLibraryWatchStatus(user.uid, item.id, nextStatus);
  };

  const handleSetWatchStatus = async (item: LibraryMedia, status: WatchStatus) => {
    if (!user) return;
    await setLibraryWatchStatus(user.uid, item.id, status);
  };

  const handleMoveWatchlistOrder = async (
    item: LibraryMedia,
    direction: 'up' | 'down',
    currentOrdered: LibraryMedia[]
  ) => {
    if (!user) return;
    const idx = currentOrdered.findIndex((x) => x.id === item.id);
    if (idx < 0) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= currentOrdered.length) return;
    const neighbor = currentOrdered[targetIdx];
    const orderA = typeof item.order === 'number' && item.order > 0 ? item.order : idx + 1;
    let orderB =
      typeof neighbor.order === 'number' && neighbor.order > 0
        ? neighbor.order
        : targetIdx + 1;
    if (orderA === orderB) {
      orderB = targetIdx > idx ? orderA + 1 : Math.max(1, orderA - 1);
    }
    await swapLibraryOrders(
      user.uid,
      { id: item.id, order: orderA },
      { id: neighbor.id, order: orderB }
    );
  };

  const handleEnrichManualMedia = async (item: LibraryMedia): Promise<boolean> => {
    if (!user) return false;
    try {
      const res = await apiFetch('/api/media/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: `${item.title} ${item.year}`,
          preferredType: item.mediaType,
        }),
      });
      if (!res.ok) return false;
      const discovered = (await res.json().catch(() => null)) as DiscoveredMediaPayload | null;
      if (!discovered || !discovered.title) return false;
      await enrichManualMediaInLibrary(user.uid, item.id, discovered);
      const refreshed = await fetchMediaSeasons(user.uid, item.id);
      setSelectedSeasons(refreshed);
      return true;
    } catch {
      return false;
    }
  };

  const handleFetchRemainingSeasons = async (
    media: LibraryMedia,
    loadedSeasons: SeasonData[]
  ) => {
    if (!user) return;
    const existingNums = loadedSeasons.map((s) => s.seasonNumber);
    const existingEps = loadedSeasons.reduce((acc, s) => acc + s.episodes.length, 0);
    const res = await apiFetch('/api/media/fetch-all-seasons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: media.title,
        mediaType: media.mediaType,
        imdbId: media.imdbId || '',
        tmdbId: media.tmdbId || '',
        existingSeasonNumbers: existingNums,
        subtitleLanguage: media.subtitleLanguage,
      }),
    });
    const data = await res.json();
    if (res.ok && Array.isArray(data.seasons) && data.seasons.length > 0) {
      await appendRemainingSeasonsToLibrary(
        user.uid,
        media.id,
        loadedSeasons.length,
        data.seasons,
        existingEps
      );
      const refreshed = await fetchMediaSeasons(user.uid, media.id);
      setSelectedSeasons(refreshed);
    }
  };

  const handleRefreshEpisodes = async (
    media: LibraryMedia,
    loadedSeasons: SeasonData[]
  ): Promise<number> => {
    if (!user || media.mediaType === 'movie') return 0;
    const existingNums = loadedSeasons.map((s) => s.seasonNumber);
    const res = await apiFetch('/api/media/fetch-all-seasons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: media.originalTitle || media.title,
        mediaType: media.mediaType,
        imdbId: media.imdbId || '',
        tmdbId: media.tmdbId || '',
        existingSeasonNumbers: existingNums,
        subtitleLanguage: media.subtitleLanguage,
        includeExisting: true,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data?.seasons) || data.seasons.length === 0) {
      return 0;
    }
    const candidateSeasons = media.hasMoreSeasons
      ? (data.seasons as SeasonData[]).filter((s) => existingNums.includes(s.seasonNumber))
      : (data.seasons as SeasonData[]);
    const result = await syncUpdatedSeasonsToLibrary(
      user.uid,
      media.id,
      loadedSeasons,
      candidateSeasons,
      Boolean(media.hasMoreSeasons)
    );
    if (result.addedEpisodesCount > 0 || result.addedSeasonsCount > 0) {
      const refreshed = await fetchMediaSeasons(user.uid, media.id);
      setSelectedSeasons(refreshed);
    }
    return result.addedEpisodesCount;
  };

  const handleSaveEpisodeSource = async (
    mediaId: string,
    seasonId: string,
    episodes: EpisodeItem[]
  ) => {
    if (!user) return;
    await updateEpisodeSourceInFirestore(user.uid, mediaId, seasonId, episodes);
    setSelectedSeasons((prev) =>
      prev.map((s) => (s.id === seasonId ? { ...s, episodes } : s))
    );
  };

  const handleSaveProgress = async (
    mediaId: string,
    seasonNumber: number,
    episodeNumber: number,
    episodeTitle: string,
    positionSeconds: number,
    durationSeconds: number,
    isFinalEpisode = false
  ) => {
    if (!user) return;
    const currentItem = library.find((item) => item.id === mediaId);
    await updateWatchProgress(
      user.uid,
      mediaId,
      seasonNumber,
      episodeNumber,
      episodeTitle,
      positionSeconds,
      durationSeconds,
      { currentItem, isFinalEpisode }
    );
  };

  const handleDeleteMedia = async (mediaId: string) => {
    if (!user) return;
    await deleteLibraryMedia(user.uid, mediaId);
    if (selectedMediaId === mediaId) setSelectedMediaId(null);
    if (watchingTarget?.mediaId === mediaId) setWatchingTarget(null);
  };

  const handleAttachImportedStream = async (
    mediaId: string,
    seasonId: string,
    seasonNumber: number,
    episodeNumber: number,
    url: string,
    sourceType: SourceType,
    subtitleUrl?: string
  ) => {
    if (!user) return;
    const seasons = await fetchMediaSeasons(user.uid, mediaId);
    const targetSeason =
      seasons.find((s) => s.id === seasonId || s.seasonNumber === seasonNumber) ||
      seasons[0];
    if (!targetSeason) {
      throw new Error(
        t(lang, 'لم يتم العثور على الموسم المطلوب داخل البطاقة.', 'Requested season was not found in this title.')
      );
    }

    let matchedEpTitle = `${t(lang, 'الحلقة', 'Episode')} ${episodeNumber}`;
    let matchedEpDuration = 1440;
    const updatedEpisodes = targetSeason.episodes.map((ep) => {
      if (ep.number !== episodeNumber) return ep;
      matchedEpTitle = ep.title;
      matchedEpDuration = ep.durationSeconds || 1440;
      return {
        ...ep,
        streamUrl: sourceType === 'video' ? url : '',
        embedUrl: sourceType !== 'video' ? url : '',
        sourceType,
        subtitleUrl: subtitleUrl ?? ep.subtitleUrl,
      };
    });

    await updateEpisodeSourceInFirestore(user.uid, mediaId, targetSeason.id, updatedEpisodes);
    await updateWatchProgress(
      user.uid,
      mediaId,
      targetSeason.seasonNumber,
      episodeNumber,
      matchedEpTitle,
      0,
      matchedEpDuration
    );
    setSelectedMediaId(mediaId);
    setSelectedSeasons(
      seasons.map((s) => (s.id === targetSeason.id ? { ...s, episodes: updatedEpisodes } : s))
    );
    setWatchingTarget({
      mediaId,
      seasonNumber: targetSeason.seasonNumber,
      episodeNumber,
    });
    setShowAdminPanel(false);
    setActiveSection('library');
  };

  const handleCreateNewCardFromImport = async (
    url: string,
    title: string,
    subtitleUrl?: string
  ) => {
    if (!user) return;
    const norm = normalizeVideoSource(url);
    const cleanTitle = title.slice(0, 120);
    const isArabicTitle = /[\u0600-\u06FF]/.test(cleanTitle);
    const payload: DiscoveredMediaPayload = {
      title: cleanTitle,
      originalTitle: cleanTitle,
      mediaType: 'movie',
      year: new Date().getFullYear(),
      totalEpisodes: 1,
      totalSeasons: 1,
      requestedSeason: 1,
      hasMoreSeasons: false,
      remainingSeasonsCount: 0,
      subtitleLanguage: isArabicTitle
        ? t(lang, 'النسخة الأصلية (عربي)', 'Original (Arabic)')
        : t(lang, 'النسخة الأصلية', 'Original'),
      isArabicOrigin: isArabicTitle,
      posterUrl: '',
      backdropUrl: '',
      synopsis: t(
        lang,
        'تم التقاط رابط الفيديو عبر إضافة NYXO للمتصفح.',
        'Captured via NYXO browser companion.'
      ),
      rating: 'HD',
      genres: [t(lang, 'بث مباشر', 'Direct Stream')],
      externalId: `ext_${Date.now()}`,
      imdbId: '',
      provider: isArabicTitle
        ? t(lang, 'المحتوى العربي · NYXO', 'Arabic Content · NYXO')
        : 'NYXO Extension',
      seasons: [
        {
          id: 'season_1',
          seasonNumber: 1,
          title: t(lang, 'المشاهدة المباشرة', 'Direct Play'),
          year: new Date().getFullYear(),
          episodeCount: 1,
          subtitleStatus: isArabicTitle
            ? t(lang, 'النسخة الأصلية (عربي)', 'Original (Arabic)')
            : t(lang, 'النسخة الأصلية', 'Original'),
          episodes: [
            {
              number: 1,
              title: cleanTitle,
              durationSeconds: 3600,
              streamUrl: norm.sourceType === 'video' ? norm.url : '',
              embedUrl: norm.sourceType !== 'video' ? norm.url : '',
              subtitleUrl: subtitleUrl || '',
              sourceType: norm.sourceType,
              airDate: String(new Date().getFullYear()),
            },
          ],
        },
      ],
      webSources: [],
    };
    const newId = await saveDiscoveredMediaToLibrary(
      user.uid,
      payload,
      getNextAppendOrder(library)
    );
    setShowAdminPanel(false);
    setActiveSection('library');
    setSelectedMediaId(newId);
    setWatchingTarget({ mediaId: newId, seasonNumber: 1, episodeNumber: 1 });
  };

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[color:var(--nyxo-bg)] text-sm text-[color:var(--nyxo-text-muted)]">
        {t(lang, 'جاري التحميل...', 'Loading...')}
      </div>
    );
  }

  // First-time Welcome Onboarding Page (exclusive meme image + verbatim copy)
  if (!welcomeSeen && !verifiedSession) {
    return (
      <WelcomeScreen
        lang={lang}
        onChangeLang={handleChangeLang}
        onNext={handleCompleteWelcome}
      />
    );
  }

  // 3-Option Gateway (New Signup + OTP / Returning Device Lock / Admin Google + PIN)
  if (!user || !verifiedSession) {
    return (
      <LoginScreen
        lang={lang}
        onChangeLang={handleChangeLang}
        onShowWelcome={handleReopenWelcome}
        initialMode={authInitialMode}
        initialNotice={authNotice}
        pendingGoogleUser={pendingGoogleUser}
        onClearPendingGoogleUser={() => setPendingGoogleUser(null)}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  return (
    <div className="min-h-dvh overflow-x-clip bg-[color:var(--nyxo-bg)] text-[color:var(--nyxo-text)]">
      {/* Clean Top Navigation */}
      <header
        aria-hidden={sessionStatus === 'expired'}
        inert={sessionStatus === 'expired'}
        className={`sticky top-0 z-40 border-b border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)]/90 pt-[env(safe-area-inset-top)] backdrop-blur-xl transition-opacity ${
          sessionStatus === 'expired' ? 'pointer-events-none select-none opacity-35' : ''
        }`}
      >
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2 sm:flex-nowrap sm:gap-8 sm:px-6 sm:py-3">
          {/* Zone 1: Brand Wordmark */}
          <button
            type="button"
            onClick={() => {
              setShowAdminPanel(false);
              setWatchingTarget(null);
              setSelectedMediaId(null);
              setActiveSection('dashboard');
            }}
            className="order-1 flex min-h-[44px] shrink-0 items-center"
            aria-label="NYXO"
          >
            <img
              src="/assets/aistudio/NYXO-removebg-preview_14e39015.png"
              alt="NYXO"
              className="h-7 w-auto object-contain brightness-0 invert sm:h-8"
            />
          </button>

          {/* Zone 2: Navigation Links + Admin Console Tab (Admin Only) */}
          <nav className="order-3 flex w-full min-w-0 items-center gap-4 overflow-x-auto border-t border-[color:var(--nyxo-border)]/70 pt-1 text-xs font-semibold text-[color:var(--nyxo-text-muted)] sm:order-2 sm:w-auto sm:flex-none sm:gap-6 sm:border-t-0 sm:pt-0 sm:text-sm">
            <button
              type="button"
              onClick={() => {
                setShowAdminPanel(false);
                setWatchingTarget(null);
                setSelectedMediaId(null);
                setActiveSection('dashboard');
              }}
              className={`nyxo-ease relative min-h-[44px] py-2 transition duration-200 hover:text-[color:var(--nyxo-text)] whitespace-nowrap shrink-0 sm:min-h-[40px] ${
                !showAdminPanel && activeSection === 'dashboard' && !selectedMedia
                  ? 'text-[color:var(--nyxo-text)]'
                  : ''
              }`}
            >
              <span>{t(lang, 'الرئيسية', 'Dashboard')}</span>
              {!showAdminPanel && activeSection === 'dashboard' && !selectedMedia && (
                <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[color:var(--nyxo-accent)] sm:-bottom-[13px]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setShowAdminPanel(false);
                setWatchingTarget(null);
                setSelectedMediaId(null);
                setActiveSection('watchlist');
              }}
              className={`nyxo-ease relative flex min-h-[44px] items-center gap-1.5 py-2 transition duration-200 hover:text-[color:var(--nyxo-text)] whitespace-nowrap shrink-0 sm:min-h-[40px] ${
                !showAdminPanel && activeSection === 'watchlist' && !selectedMedia
                  ? 'text-[color:var(--nyxo-text)]'
                  : ''
              }`}
            >
              <span>{t(lang, 'قائمة المشاهدة', 'Watchlist')}</span>
              {library.length > 0 && (
                <span className="font-mono-tabular text-[11px] text-[color:var(--nyxo-text-subtle)]">
                  ({library.length})
                </span>
              )}
              {!showAdminPanel && activeSection === 'watchlist' && !selectedMedia && (
                <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[color:var(--nyxo-accent)] sm:-bottom-[13px]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setShowAdminPanel(false);
                setWatchingTarget(null);
                setSelectedMediaId(null);
                setActiveSection('library');
              }}
              className={`nyxo-ease relative min-h-[44px] py-2 transition duration-200 hover:text-[color:var(--nyxo-text)] whitespace-nowrap shrink-0 sm:min-h-[40px] ${
                !showAdminPanel && activeSection === 'library' && !selectedMedia
                  ? 'text-[color:var(--nyxo-text)]'
                  : ''
              }`}
            >
              <span>{t(lang, 'المكتبة', 'Library')}</span>
              {!showAdminPanel && activeSection === 'library' && !selectedMedia && (
                <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[color:var(--nyxo-accent)] sm:-bottom-[13px]" />
              )}
            </button>

            {isVerifiedAdmin && (
              <button
                type="button"
                onClick={() => {
                  setWatchingTarget(null);
                  setSelectedMediaId(null);
                  setShowAdminPanel(true);
                }}
                className={`nyxo-ease relative flex min-h-[44px] items-center gap-1.5 py-2 transition duration-200 hover:text-[color:var(--nyxo-text)] whitespace-nowrap shrink-0 sm:min-h-[40px] ${
                  showAdminPanel ? 'text-[color:var(--nyxo-text)]' : ''
                }`}
              >
                <ShieldCheck className="h-4 w-4" />
                <span>{t(lang, 'لوحة الأدمن', 'Admin Panel')}</span>
                {pendingOtpCount > 0 && (
                  <span className="rounded-md bg-white px-1.5 py-0.5 font-mono-tabular text-[10px] font-extrabold text-black">
                    {pendingOtpCount}
                  </span>
                )}
                {showAdminPanel && (
                  <span className="absolute inset-x-0 bottom-0 h-0.5 bg-[color:var(--nyxo-accent)] sm:-bottom-[13px]" />
                )}
              </button>
            )}
          </nav>

          {/* Zone 3: Language Switcher + Primary CTA + Account Sign Out */}
          <div className="order-2 flex shrink-0 items-center gap-1.5 sm:order-3 sm:gap-2">
            <button
              type="button"
              onClick={() => handleChangeLang(lang === 'ar' ? 'en' : 'ar')}
              title={t(lang, 'تغيير اللغة إلى الإنجليزية', 'Switch to Arabic')}
              className="nyxo-ease inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-2.5 py-2 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition duration-200 hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] whitespace-nowrap sm:min-h-[40px] sm:px-3"
            >
              <Globe className="h-3.5 w-3.5" />
              <span>{lang === 'ar' ? 'EN' : 'عربي'}</span>
            </button>

            <button
              type="button"
              onClick={() => setIsAddModalOpen(true)}
              aria-label={t(lang, 'أضف للمكتبة', 'Add to Library')}
              className="nyxo-ease inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-3 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)] whitespace-nowrap sm:min-h-[40px] sm:px-4"
            >
              <Plus className="h-4 w-4" />
              <span className="hidden sm:inline">{t(lang, 'أضف للمكتبة', 'Add to Library')}</span>
            </button>

            <div className="relative" ref={accountMenuRef}>
              <button
                type="button"
                onClick={() => setAccountMenuOpen((prev) => !prev)}
                aria-haspopup="menu"
                aria-expanded={accountMenuOpen}
                aria-label={`${t(lang, 'حساب', 'Account')}: ${displayUsername}`}
                className="nyxo-ease inline-flex min-h-[44px] shrink-0 items-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3 py-2 text-xs text-[color:var(--nyxo-text-muted)] transition duration-200 hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] whitespace-nowrap sm:min-h-[40px]"
              >
                <UserIcon className="h-3.5 w-3.5" />
                <span className="hidden max-w-[100px] truncate sm:inline">{displayUsername}</span>
                <ChevronDown
                  className={`h-3 w-3 opacity-70 transition-transform duration-150 ${
                    accountMenuOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {accountMenuOpen && (
                <div
                  role="menu"
                  className={`absolute top-full z-50 mt-2 w-64 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-1.5 shadow-2xl ${
                    lang === 'ar' ? 'left-0' : 'right-0'
                  }`}
                >
                  <div className="border-b border-[color:var(--nyxo-border)] px-3 py-2.5">
                    <p className="text-[11px] font-medium text-[color:var(--nyxo-text-subtle)]">
                      {t(lang, 'الحساب', 'Account')}
                    </p>
                    <p className="truncate text-xs font-bold text-[color:var(--nyxo-text)]">
                      {displayUsername}
                    </p>
                  </div>

                  <div className="py-1">
                    <button
                      type="button"
                      role="menuitem"
                      disabled={accountGoogleLoading}
                      aria-busy={accountGoogleLoading}
                      onClick={() => {
                        void handleAccountGoogleSignIn();
                      }}
                      className="flex min-h-[40px] w-full items-center gap-2 rounded-[var(--nyxo-radius-control)] px-3 py-2 text-start text-xs font-medium text-[color:var(--nyxo-text-muted)] transition hover:bg-[color:var(--nyxo-surface-2)] hover:text-[color:var(--nyxo-text)] disabled:cursor-wait disabled:opacity-60"
                    >
                      {accountGoogleLoading ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      ) : (
                        <svg className="h-3.5 w-3.5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                          <path
                            fill="#4285F4"
                            d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                          />
                          <path
                            fill="#34A853"
                            d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                          />
                          <path
                            fill="#FBBC05"
                            d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                          />
                          <path
                            fill="#EA4335"
                            d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                          />
                        </svg>
                      )}
                      <span className="leading-snug">
                        {accountGoogleLoading
                          ? t(lang, 'جاري الاتصال بحساب Google...', 'Signing in with Google...')
                          : t(lang, 'تسجيل الدخول بحساب Google', 'Sign in with Google')}
                      </span>
                    </button>

                    {accountGoogleError && (
                      <div
                        role="alert"
                        className="mx-1 my-1.5 rounded-[var(--nyxo-radius-control)] border border-red-500/40 bg-red-950/50 px-2.5 py-2 text-[11px] leading-snug text-red-200"
                      >
                        {accountGoogleError}
                      </div>
                    )}

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        handleChangeLang(lang === 'ar' ? 'en' : 'ar');
                        setAccountMenuOpen(false);
                      }}
                      className="flex min-h-[40px] w-full items-center justify-between rounded-[var(--nyxo-radius-control)] px-3 py-2 text-xs font-medium text-[color:var(--nyxo-text-muted)] transition hover:bg-[color:var(--nyxo-surface-2)] hover:text-[color:var(--nyxo-text)]"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Globe className="h-3.5 w-3.5" />
                        <span>{t(lang, 'اللغة', 'Language')}</span>
                      </span>
                      <span className="rounded border border-[color:var(--nyxo-border)] px-1.5 py-0.5 text-[10px] font-semibold">
                        {lang === 'ar' ? 'EN' : 'عربي'}
                      </span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAccountMenuOpen(false);
                        setSignOutConfirmOpen(true);
                      }}
                      className="mt-0.5 flex min-h-[40px] w-full items-center gap-2 rounded-[var(--nyxo-radius-control)] px-3 py-2 text-xs font-semibold text-red-300 transition hover:bg-red-500/15 hover:text-red-200"
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      <span>{t(lang, 'تسجيل الخروج', 'Sign out')}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <main
        aria-hidden={showAppExpiredModal}
        inert={showAppExpiredModal}
        className={`mx-auto max-w-7xl px-4 py-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:px-6 sm:py-8 transition-opacity ${
          showAppExpiredModal ? 'pointer-events-none select-none opacity-35' : ''
        }`}
      >
        {accountGoogleError && !accountMenuOpen && (
          <div
            role="alert"
            className="mb-6 flex items-start justify-between gap-3 rounded-[var(--nyxo-radius-control)] border border-red-500/40 bg-red-950/40 px-4 py-3 text-xs leading-relaxed text-red-100"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-300" />
              <span>{accountGoogleError}</span>
            </div>
            <button
              type="button"
              onClick={() => setAccountGoogleError('')}
              aria-label={t(lang, 'إغلاق', 'Dismiss')}
              className="rounded p-1 text-red-200 transition hover:bg-red-500/20 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {showAdminPanel && isVerifiedAdmin ? (
          <AdminPanel
            lang={lang}
            onPendingOtpCountChange={setPendingOtpCount}
            onCloseToLibrary={() => setShowAdminPanel(false)}
          />
        ) : selectedMedia && watchingTarget ? (
          <WatchView
            key={`${selectedMedia.id}_${watchingTarget.seasonNumber}_${watchingTarget.episodeNumber}`}
            media={selectedMedia}
            seasons={selectedSeasons}
            isLoadingSeasons={isLoadingSeasons}
            initialSeasonNumber={watchingTarget.seasonNumber}
            initialEpisodeNumber={watchingTarget.episodeNumber}
            lang={lang}
            userId={user.uid}
            username={displayUsername}
            onReauthenticateSession={handleReauthenticateSession}
            isReauthenticatingSession={isReauthenticatingSession}
            reauthError={reauthError}
            onBackToShow={() => {
              setSelectedMediaId(selectedMedia.id);
              setWatchingTarget(null);
            }}
            onBackToLibrary={() => {
              setWatchingTarget(null);
              setSelectedMediaId(null);
            }}
            onSaveProgress={handleSaveProgress}
            onSaveEpisodeSource={handleSaveEpisodeSource}
          />
        ) : selectedMedia ? (
          <ShowDetailView
            key={selectedMedia.id}
            media={selectedMedia}
            seasons={selectedSeasons}
            isLoadingSeasons={isLoadingSeasons}
            lang={lang}
            onBack={() => setSelectedMediaId(null)}
            onWatchEpisode={(seasonNumber, episodeNumber) => {
              setWatchingTarget({
                mediaId: selectedMedia.id,
                seasonNumber,
                episodeNumber,
              });
            }}
            onFetchRemainingSeasons={handleFetchRemainingSeasons}
            onRefreshEpisodes={handleRefreshEpisodes}
            onDeleteMedia={handleDeleteMedia}
            onToggleDoneOneTap={handleToggleDoneOneTap}
            onEnrichManualMedia={handleEnrichManualMedia}
          />
        ) : activeSection === 'dashboard' ? (
          <DashboardView
            library={library}
            loading={loadingLibrary}
            error={libraryError}
            isRetrying={isRetryingLibrary}
            lang={lang}
            onRetry={handleRetryLibrary}
            onWatchMedia={(item) => {
              setSelectedMediaId(item.id);
              setWatchingTarget({
                mediaId: item.id,
                seasonNumber: item.lastWatchedSeason || 1,
                episodeNumber: item.lastWatchedEpisode || 1,
              });
            }}
            onOpenDetails={(item) => {
              setWatchingTarget(null);
              setSelectedMediaId(item.id);
            }}
            onQuickToggleCompleted={handleToggleDoneOneTap}
            onOpenWatchlist={(filter) => {
              setWatchlistFilter(filter);
              setActiveSection('watchlist');
            }}
            onOpenAddModal={() => setIsAddModalOpen(true)}
            onOpenBulkImport={() => setIsBulkImportOpen(true)}
          />
        ) : activeSection === 'watchlist' ? (
          <WatchlistView
            library={library}
            loading={loadingLibrary}
            lang={lang}
            activeFilter={watchlistFilter}
            onChangeFilter={setWatchlistFilter}
            onWatchMedia={(item) => {
              setSelectedMediaId(item.id);
              setWatchingTarget({
                mediaId: item.id,
                seasonNumber: item.lastWatchedSeason || 1,
                episodeNumber: item.lastWatchedEpisode || 1,
              });
            }}
            onOpenDetails={(item) => {
              setWatchingTarget(null);
              setSelectedMediaId(item.id);
            }}
            onToggleDoneOneTap={handleToggleDoneOneTap}
            onSetStatus={handleSetWatchStatus}
            onMoveOrder={handleMoveWatchlistOrder}
            onOpenAddModal={() => setIsAddModalOpen(true)}
            onOpenBulkImport={() => setIsBulkImportOpen(true)}
          />
        ) : (
          <div className="space-y-8">
            {/* Compact Cinematic Spotlight Banner */}
            {spotlightMedia && !loadingLibrary && !libraryError && (
              <section className="relative overflow-hidden rounded-[22px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)]">
                {(spotlightMedia.backdropUrl || spotlightMedia.posterUrl) && (
                  <div className="pointer-events-none absolute inset-0">
                    <img
                      src={spotlightMedia.backdropUrl || spotlightMedia.posterUrl}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover object-center opacity-40"
                    />
                    <div
                      className={
                        lang === 'ar'
                          ? 'absolute inset-0 bg-gradient-to-l from-[color:var(--nyxo-bg)] via-[color:var(--nyxo-surface)]/80 to-transparent'
                          : 'absolute inset-0 bg-gradient-to-r from-[color:var(--nyxo-bg)] via-[color:var(--nyxo-surface)]/80 to-transparent'
                      }
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-[color:var(--nyxo-surface)] via-transparent to-[color:var(--nyxo-surface)]/30" />
                  </div>
                )}

                <div className="relative z-10 flex flex-col justify-between gap-6 p-6 sm:flex-row sm:items-end sm:p-9 lg:min-h-[260px]">
                  <div className="max-w-2xl space-y-3">
                    <p className="text-xs font-semibold tracking-wide text-[color:var(--nyxo-text-muted)]">
                      {spotlightMedia.lastPositionSeconds > 5
                        ? t(lang, 'متابعة المشاهدة', 'Continue Watching')
                        : t(lang, 'أضيف مؤخراً إلى مكتبتك', 'Recently Added to Your Library')}
                    </p>
                    <h2 className="text-2xl font-extrabold tracking-tight text-[color:var(--nyxo-text)] sm:text-4xl text-balance">
                      {spotlightMedia.title}
                    </h2>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[color:var(--nyxo-text-muted)]">
                      {spotlightMedia.rating && (
                        <>
                          <span className="inline-flex items-center gap-1 font-mono-tabular font-bold text-[color:var(--nyxo-text)]">
                            <Star className="h-3.5 w-3.5 fill-white text-white" />
                            <span>{spotlightMedia.rating}</span>
                          </span>
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      <span>{mediaTypeLabelTranslated(spotlightMedia.mediaType, lang)}</span>
                      {spotlightMedia.year > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-tabular">{spotlightMedia.year}</span>
                        </>
                      )}
                      {spotlightMedia.lastPositionSeconds > 5 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-tabular text-[color:var(--nyxo-text)]">
                            {spotlightMedia.mediaType !== 'movie'
                              ? lang === 'ar'
                                ? `م${spotlightMedia.lastWatchedSeason || 1} ح${spotlightMedia.lastWatchedEpisode || 1} · `
                                : `S${spotlightMedia.lastWatchedSeason || 1} E${spotlightMedia.lastWatchedEpisode || 1} · `
                              : ''}
                            {formatPlaybackTime(spotlightMedia.lastPositionSeconds)}
                          </span>
                        </>
                      )}
                    </div>
                    {spotlightMedia.synopsis && (
                      <p className="line-clamp-2 max-w-xl text-xs leading-relaxed text-[color:var(--nyxo-text-muted)] sm:text-sm">
                        {spotlightMedia.synopsis}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedMediaId(spotlightMedia.id);
                        setWatchingTarget({
                          mediaId: spotlightMedia.id,
                          seasonNumber: spotlightMedia.lastWatchedSeason || 1,
                          episodeNumber: spotlightMedia.lastWatchedEpisode || 1,
                        });
                      }}
                      className="nyxo-ease inline-flex min-h-[44px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-6 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] shadow-lg transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)] whitespace-nowrap"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" />
                      <span>
                        {spotlightMedia.lastPositionSeconds > 5
                          ? t(lang, 'متابعة المشاهدة', 'Continue Watching')
                          : t(lang, 'مشاهدة الآن', 'Watch Now')}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setWatchingTarget(null);
                        setSelectedMediaId(spotlightMedia.id);
                      }}
                      className="nyxo-ease inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)]/80 px-5 py-2.5 text-xs font-semibold text-[color:var(--nyxo-text)] backdrop-blur-md transition duration-200 hover:bg-[color:var(--nyxo-surface-hover)] whitespace-nowrap"
                    >
                      <Info className="h-3.5 w-3.5" />
                      <span>{t(lang, 'التفاصيل', 'Details')}</span>
                    </button>
                  </div>
                </div>
              </section>
            )}

            {/* Library Heading + Clean Filters & Search */}
            <section className="space-y-4 border-b border-[color:var(--nyxo-border)] pb-5">
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <div className="flex items-baseline gap-3">
                  <h1 className="text-xl font-extrabold tracking-tight text-[color:var(--nyxo-text)] sm:text-2xl">
                    {t(lang, 'مكتبتي', 'My Library')}
                  </h1>
                  <span className="font-mono-tabular text-xs text-[color:var(--nyxo-text-subtle)]">
                    {filteredLibrary.length} {t(lang, 'عمل', filteredLibrary.length === 1 ? 'title' : 'titles')}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: 'all', label: t(lang, 'الكل', 'All') },
                      { id: 'movie', label: t(lang, 'أفلام', 'Movies') },
                      { id: 'series', label: t(lang, 'مسلسلات', 'Series') },
                      { id: 'anime', label: t(lang, 'أنمي', 'Anime') },
                      { id: 'cartoon', label: t(lang, 'كرتون', 'Cartoons') },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setFilterType(tab.id)}
                      className={`nyxo-ease inline-flex min-h-[36px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] px-3.5 py-1.5 text-xs font-semibold transition duration-150 whitespace-nowrap ${
                        filterType === tab.id
                          ? 'bg-[color:var(--nyxo-text)] text-[color:var(--nyxo-bg)]'
                          : 'bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:bg-[color:var(--nyxo-surface-2)] hover:text-[color:var(--nyxo-text)]'
                      }`}
                    >
                      <span>{tab.label}</span>
                      <span
                        className={`font-mono-tabular text-[11px] ${
                          filterType === tab.id
                            ? 'text-neutral-600'
                            : 'text-[color:var(--nyxo-text-subtle)]'
                        }`}
                      >
                        {typeCounts[tab.id]}
                      </span>
                    </button>
                  ))}
                </div>

                <div className="relative w-full sm:w-80">
                  <Search
                    className={`pointer-events-none absolute top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--nyxo-text-subtle)] ${
                      lang === 'ar' ? 'right-3.5' : 'left-3.5'
                    }`}
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t(lang, 'ابحث داخل مكتبتك...', 'Search your library...')}
                    className={`min-h-[40px] w-full rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] py-2 text-xs text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none ${
                      lang === 'ar' ? 'pr-10 pl-9' : 'pl-10 pr-9'
                    }`}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label={t(lang, 'مسح البحث', 'Clear search')}
                      className={`absolute top-1/2 -translate-y-1/2 rounded p-1 text-[color:var(--nyxo-text-subtle)] transition hover:text-[color:var(--nyxo-text)] ${
                        lang === 'ar' ? 'left-3' : 'right-3'
                      }`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            </section>

            {/* Frameless Cinematic Poster Grid (Exact Original Card Styling) */}
            {loadingLibrary ? (
              <div className="grid grid-cols-2 gap-x-5 gap-y-7 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="space-y-3">
                    <div className="aspect-[2/3] animate-pulse rounded-[var(--nyxo-radius-card)] bg-[color:var(--nyxo-surface)]" />
                    <div className="h-3.5 w-3/4 animate-pulse rounded bg-[color:var(--nyxo-surface)]" />
                  </div>
                ))}
              </div>
            ) : libraryError ? (
              <div
                role="alert"
                className="flex flex-col items-center justify-center gap-4 rounded-[22px] border border-red-500/35 bg-[color:var(--nyxo-surface)] px-6 py-16 text-center"
              >
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-red-500/35 bg-red-950/35 text-red-200">
                  <AlertCircle className="h-6 w-6" />
                </div>
                <div className="max-w-md space-y-2">
                  <h2 className="text-lg font-bold text-[color:var(--nyxo-text)]">
                    {t(lang, 'تعذر تحميل المكتبة', 'Could not load library')}
                  </h2>
                  <p className="text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
                    {libraryError.code === 'permission-denied' && !user?.emailVerified
                      ? t(
                          lang,
                          'يرجى تأكيد بريدك الإلكتروني عبر الرابط المرسل إليك ثم الضغط على إعادة المحاولة.',
                          'Please verify your email via the link sent to your inbox, then click Retry.'
                        )
                      : libraryError.code === 'permission-denied'
                      ? t(
                          lang,
                          'تم رفض صلاحية الوصول إلى المكتبة. اضغط إعادة المحاولة لتحديث الجلسة.',
                          'Access to your library was denied. Click Retry to refresh your session.'
                        )
                      : libraryError.message ||
                        t(
                          lang,
                          'حدث خطأ أثناء تحميل البيانات. حاول مرة أخرى.',
                          'An error occurred while loading your data. Please try again.'
                        )}
                  </p>
                  <p className="font-mono-tabular text-[11px] text-red-200/90" dir="ltr">
                    {t(lang, 'رمز الخطأ:', 'Error code:')} {libraryError.code}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleRetryLibrary}
                  disabled={isRetryingLibrary}
                  className="nyxo-ease inline-flex min-h-[42px] items-center gap-2 rounded-full bg-[color:var(--nyxo-accent)] px-6 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-60"
                >
                  <RefreshCw className={`h-4 w-4 ${isRetryingLibrary ? 'animate-spin' : ''}`} />
                  <span>{t(lang, 'إعادة المحاولة', 'Retry')}</span>
                </button>
              </div>
            ) : filteredLibrary.length === 0 ? (() => {
              const hasActiveFilterOrSearch =
                filterType !== 'all' || searchQuery.trim().length > 0;
              return (
                <div className="flex flex-col items-center justify-center gap-4 rounded-[22px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-6 py-20 text-center">
                  <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-text)]">
                    <Film className="h-6 w-6" />
                  </div>
                  <div className="max-w-md space-y-1.5">
                    <h2 className="text-lg font-bold text-[color:var(--nyxo-text)]">
                      {hasActiveFilterOrSearch
                        ? t(lang, 'لا توجد نتائج', 'No results')
                        : t(lang, 'مكتبتك فارغة حالياً', 'Your library is empty')}
                    </h2>
                    <p className="text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
                      {hasActiveFilterOrSearch
                        ? t(
                            lang,
                            'جرّب تغيير التصنيف أو البحث باسم آخر.',
                            'Try switching filters or searching another title.'
                          )
                        : t(
                            lang,
                            'اضغط على زر "أضف للمكتبة" لإضافة عمل جديد أو استيراد قائمتك.',
                            'Click "Add to Library" to add a title or import your watchlist.'
                          )}
                    </p>
                  </div>
                  {!hasActiveFilterOrSearch && (
                    <button
                      type="button"
                      onClick={() => setIsAddModalOpen(true)}
                      className="nyxo-ease inline-flex min-h-[42px] items-center gap-2 rounded-full bg-[color:var(--nyxo-accent)] px-6 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)]"
                    >
                      <Plus className="h-4 w-4" />
                      <span>{t(lang, 'أضف للمكتبة', 'Add to Library')}</span>
                    </button>
                  )}
                </div>
              );
            })() : (
              <div className="grid grid-cols-2 gap-x-3.5 gap-y-6 sm:grid-cols-3 sm:gap-x-5 sm:gap-y-8 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                {filteredLibrary.map((item) => {
                  const pct =
                    item.lastDurationSeconds > 0
                      ? Math.min(
                          100,
                          Math.round((item.lastPositionSeconds / item.lastDurationSeconds) * 100)
                        )
                      : 0;

                  return (
                    <div
                      key={item.id}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        const x = Math.min(e.clientX, window.innerWidth - 220);
                        const y = Math.min(e.clientY, window.innerHeight - 130);
                        setContextMenu({ x, y, item });
                      }}
                      className="group relative flex flex-col"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setWatchingTarget(null);
                          setSelectedMediaId(item.id);
                        }}
                        className="flex flex-1 flex-col text-start focus-visible:outline-none"
                      >
                        {/* Frameless Elevated Poster Artwork */}
                        <div className="nyxo-ease relative aspect-[2/3] w-full overflow-hidden rounded-[var(--nyxo-radius-card)] bg-[color:var(--nyxo-surface)] ring-1 ring-white/10 shadow-[0_14px_32px_rgba(0,0,0,0.5)] transition duration-200 group-hover:-translate-y-1 group-hover:ring-white/40 group-hover:shadow-[0_20px_42px_rgba(0,0,0,0.7)]">
                          <MediaPoster
                            src={item.posterUrl}
                            alt={item.title}
                            mediaType={item.mediaType}
                            lang={lang}
                            className="nyxo-ease h-full w-full object-cover transition duration-300 group-hover:scale-[1.04]"
                          />
                          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/65 via-transparent to-transparent opacity-60 transition duration-200 group-hover:opacity-85" />

                          {/* Centered Hover Play Circle */}
                          <div className="nyxo-ease pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition duration-200 group-hover:opacity-100">
                            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-white/95 text-black shadow-xl backdrop-blur-sm">
                              <Play className="h-4 w-4 fill-current" />
                            </span>
                          </div>

                          {pct > 0 && (
                            <div className="absolute inset-x-3 bottom-2.5 h-1 overflow-hidden rounded-full bg-white/25">
                              <div
                                className="h-full rounded-full bg-white"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          )}
                        </div>

                        {/* Unboxed Floating Typography Below Artwork */}
                        <div className="space-y-1 pt-2.5 sm:pt-3">
                          <h3 className="line-clamp-2 min-h-[2.5rem] break-words text-sm font-bold leading-snug text-[color:var(--nyxo-text)] transition group-hover:text-white">
                            {item.title}
                          </h3>
                          <p className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-[color:var(--nyxo-text-muted)]">
                            {item.rating && (
                              <>
                                <span className="inline-flex items-center gap-0.5 font-mono-tabular font-semibold text-[color:var(--nyxo-text)]">
                                  <Star className="h-2.5 w-2.5 fill-white text-white" />
                                  <span>{item.rating}</span>
                                </span>
                                <span aria-hidden="true">·</span>
                              </>
                            )}
                            <span>{mediaTypeLabelTranslated(item.mediaType, lang)}</span>
                            {item.year > 0 && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular">{item.year}</span>
                              </>
                            )}
                            {item.mediaType !== 'movie' && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono-tabular">
                                  {item.totalEpisodes} {t(lang, 'حلقة', item.totalEpisodes === 1 ? 'ep' : 'eps')}
                                </span>
                              </>
                            )}
                          </p>

                          {item.lastPositionSeconds > 5 && (
                            <p className="font-mono-tabular text-[11px] font-medium text-[color:var(--nyxo-text)]">
                              {item.mediaType !== 'movie'
                                ? lang === 'ar'
                                  ? `م${item.lastWatchedSeason} ح${item.lastWatchedEpisode} · `
                                  : `S${item.lastWatchedSeason} E${item.lastWatchedEpisode} · `
                                : ''}
                              {formatPlaybackTime(item.lastPositionSeconds)}
                            </p>
                          )}
                        </div>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </main>

      {/* Right-Click Context Menu on Library Cards */}
      {contextMenu && (
        <div
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          onClick={(e) => e.stopPropagation()}
          className="fixed z-50 w-52 overflow-hidden rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)]/95 p-1.5 shadow-2xl backdrop-blur-md"
        >
          <div className="truncate border-b border-[color:var(--nyxo-border)] px-3 py-1.5 text-[11px] font-semibold text-[color:var(--nyxo-text-muted)]">
            {contextMenu.item.title}
          </div>
          <button
            type="button"
            onClick={() => {
              const id = contextMenu.item.id;
              setContextMenu(null);
              setSelectedMediaId(id);
            }}
            className="mt-1 flex w-full items-center gap-2.5 rounded-[8px] px-3 py-2 text-start text-xs font-medium text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-hover)]"
          >
            <Play className="h-3.5 w-3.5 fill-current text-[color:var(--nyxo-accent)]" />
            <span>{t(lang, 'فتح ومشاهدة', 'Open & Watch')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const targetItem = contextMenu.item;
              setContextMenu(null);
              setDeleteConfirmItem(targetItem);
            }}
            className="flex w-full items-center gap-2.5 rounded-[8px] px-3 py-2 text-start text-xs font-medium text-red-300 transition hover:bg-red-500/15 hover:text-red-200"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{t(lang, 'حذف من المكتبة', 'Remove from Library')}</span>
          </button>
        </div>
      )}

      <AddContentModal
        isOpen={isAddModalOpen}
        lang={lang}
        userId={user.uid}
        username={displayUsername}
        onClose={() => setIsAddModalOpen(false)}
        onConfirmAdd={handleConfirmAddMedia}
        onConfirmManualAdd={handleConfirmManualAdd}
        onGoToWatchlist={() => {
          setShowAdminPanel(false);
          setWatchingTarget(null);
          setSelectedMediaId(null);
          setWatchlistFilter('all');
          setActiveSection('watchlist');
        }}
        onOpenBulkImport={() => setIsBulkImportOpen(true)}
      />

      <BulkImportModal
        isOpen={isBulkImportOpen}
        lang={lang}
        onClose={() => setIsBulkImportOpen(false)}
        onImportEntries={handleBulkImportEntries}
        onGoToWatchlist={() => {
          setShowAdminPanel(false);
          setWatchingTarget(null);
          setSelectedMediaId(null);
          setWatchlistFilter('all');
          setActiveSection('watchlist');
        }}
      />

      <ImportBridgeModal
        importData={pendingImport}
        lang={lang}
        userId={user.uid}
        library={library}
        onClose={() => setPendingImport(null)}
        onAttachToEpisode={handleAttachImportedStream}
        onCreateNewCard={handleCreateNewCardFromImport}
      />

      {deleteConfirmItem && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-media-dialog-title"
          onClick={() => setDeleteConfirmItem(null)}
        >
          <div
            className="w-full max-w-sm rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-5 shadow-2xl sm:p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3
              id="delete-media-dialog-title"
              className="text-base font-bold text-[color:var(--nyxo-text)]"
            >
              {t(lang, 'حذف من المكتبة؟', 'Remove from Library?')}
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
              {t(
                lang,
                `هل تريد حذف «${deleteConfirmItem.title}» من مكتبتك؟`,
                `Remove "${deleteConfirmItem.title}" from your library?`
              )}
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteConfirmItem(null)}
                className="min-h-[44px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface-2)] px-4 py-2 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] sm:min-h-[38px]"
              >
                {t(lang, 'إلغاء', 'Cancel')}
              </button>
              <button
                type="button"
                onClick={() => {
                  const targetId = deleteConfirmItem.id;
                  setDeleteConfirmItem(null);
                  void handleDeleteMedia(targetId);
                }}
                className="min-h-[44px] rounded-[var(--nyxo-radius-control)] bg-red-500 px-4 py-2 text-xs font-bold text-white transition hover:bg-red-400 sm:min-h-[38px]"
              >
                {t(lang, 'تأكيد الحذف', 'Confirm Remove')}
              </button>
            </div>
          </div>
        </div>
      )}

      {signOutConfirmOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="signout-dialog-title"
          onClick={() => setSignOutConfirmOpen(false)}
        >
          <div
            className="w-full max-w-sm rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-5 shadow-2xl sm:p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <h3
              id="signout-dialog-title"
              className="text-base font-bold text-[color:var(--nyxo-text)]"
            >
              {t(lang, 'تسجيل الخروج من NYXO؟', 'Sign out of NYXO?')}
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
              {t(
                lang,
                `سيتم إنهاء الجلسة الحالية للحساب (${displayUsername}).`,
                `This will end the current session for ${displayUsername}.`
              )}
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSignOutConfirmOpen(false)}
                className="min-h-[44px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface-2)] px-4 py-2 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] sm:min-h-[38px]"
              >
                {t(lang, 'إلغاء', 'Cancel')}
              </button>
              <button
                type="button"
                onClick={() => {
                  void handleSignOut();
                }}
                className="min-h-[44px] rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] sm:min-h-[38px]"
              >
                {t(lang, 'تسجيل الخروج', 'Sign out')}
              </button>
            </div>
          </div>
        </div>
      )}

      {showAppExpiredModal && (
        <div
          ref={appExpiredModalRef}
          tabIndex={-1}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] backdrop-blur-sm focus:outline-none"
          role="dialog"
          aria-modal="true"
          aria-labelledby="session-expired-dialog-title"
        >
          <div className="w-full max-w-sm rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-5 text-center shadow-2xl sm:p-6">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-red-500/35 bg-red-950/35 text-red-200">
              <AlertCircle className="h-6 w-6" />
            </div>
            <h3
              id="session-expired-dialog-title"
              className="text-base font-bold text-[color:var(--nyxo-text)]"
            >
              {t(lang, 'انتهت صلاحية الجلسة', 'Your session ended')}
            </h3>
            <p className="mt-2 text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
              {t(
                lang,
                'انتهت جلستك الحالية. سجّل الدخول مجدداً للمتابعة.',
                'Your current session expired. Sign in again to continue.'
              )}
            </p>
            {reauthError && (
              <p className="mt-2 text-xs text-red-300">{reauthError}</p>
            )}
            <div className="mt-5 flex justify-center">
              <button
                ref={appReauthButtonRef}
                type="button"
                disabled={isReauthenticatingSession}
                onClick={() => {
                  void handleReauthenticateSession();
                }}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-6 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-60 sm:w-auto sm:min-h-[40px]"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isReauthenticatingSession ? 'animate-spin' : ''}`} />
                <span>
                  {isReauthenticatingSession
                    ? t(lang, 'جاري تجديد الجلسة...', 'Signing in...')
                    : t(lang, 'تسجيل الدخول مجدداً', 'Sign in again')}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
