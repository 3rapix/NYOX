import { initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { apiFetch } from './apiClient';
import { t, toFriendlyErrorMessage, type AppLang } from './i18n';
import type {
  DiscoveredMediaPayload,
  LibraryMedia,
  MediaType,
  SeasonData,
  WatchStatus,
} from '../types/media';
import {
  computeAutoWatchStatus,
  getEffectiveWatchStatus,
  type FailedBulkLine,
  type ParsedBulkLine,
} from './watchlist';
import {
  buildAlignmentStorageKey,
  buildFirestoreAlignmentDocId,
  sanitizeStoredAlignment,
  type SubtitleAlignment,
} from './subtitleAlignment';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function extractFirestoreErrorDetails(error: unknown): {
  code: string;
  message: string;
} {
  const rawCode =
    error && typeof error === 'object' && 'code' in error && typeof (error as any).code === 'string'
      ? String((error as any).code).trim()
      : '';
  const rawMessage = error instanceof Error ? error.message : String(error || '');

  let parsedMsg = rawMessage;
  if (rawMessage.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawMessage) as Partial<FirestoreErrorInfo>;
      if (typeof parsed?.error === 'string' && parsed.error) {
        parsedMsg = parsed.error;
      }
    } catch {
      // keep rawMessage
    }
  }

  let code = rawCode;
  if (!code) {
    if (/Missing or insufficient permissions|PERMISSION_DENIED/i.test(parsedMsg)) {
      code = 'permission-denied';
    } else if (/unauthenticated|UNAUTHENTICATED/i.test(parsedMsg)) {
      code = 'unauthenticated';
    } else if (/unavailable|offline|network/i.test(parsedMsg)) {
      code = 'unavailable';
    } else {
      code = 'unknown';
    }
  }

  return {
    code,
    message: parsedMsg || 'Firestore error',
  };
}

export async function refreshFirebaseUserAndToken(
  fbUser: User
): Promise<{ user: User; idToken: string }> {
  await fbUser.reload().catch(() => {});
  const current =
    auth.currentUser && auth.currentUser.uid === fbUser.uid ? auth.currentUser : fbUser;
  const idToken = await current.getIdToken(true).catch(() => current.getIdToken());
  return { user: current, idToken };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const details = extractFirestoreErrorDetails(error);
  const errInfo: FirestoreErrorInfo = {
    error: details.message,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  const wrapped = new Error(JSON.stringify(errInfo)) as Error & { code?: string };
  wrapped.code = details.code;
  throw wrapped;
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
testConnection();

export interface UserProfileRecord {
  uid: string;
  username: string;
  displayName: string;
  email: string;
  photoURL?: string;
  role: 'user' | 'admin';
  status: 'pending' | 'approved' | 'banned';
  trustedDeviceCount: number;
  trustedDeviceIds: string[];
  trustedDeviceLabels: string[];
  lastDeviceId?: string;
  lastDeviceLabel?: string;
  currentWatchingTitle?: string;
  currentWatchingMeta?: string;
  currentWatchingAt?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ActivityLogRecord {
  id: string;
  uid: string;
  username: string;
  eventType:
    | 'search_miss'
    | 'source_error'
    | 'playback_error'
    | 'watching'
    | 'new_device_attempt'
    | 'signup_otp';
  summary: string;
  detail?: string;
  deviceId?: string;
  deviceLabel?: string;
  createdAt?: unknown;
}

export async function registerUserWithEmail(
  username: string,
  email: string,
  password: string,
  deviceId: string,
  deviceLabel: string
): Promise<User> {
  const cleanUser = username.trim().replace(/\s+/g, ' ').slice(0, 40);
  const cleanEmail = email.trim().toLowerCase();
  const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  await updateProfile(cred.user, { displayName: cleanUser }).catch(() => {});
  await sendEmailVerification(cred.user).catch(() => {});

  const ref = doc(db, 'users', cred.user.uid);
  try {
    await setDoc(ref, {
      uid: cred.user.uid,
      username: cleanUser.slice(0, 64),
      displayName: cleanUser.slice(0, 120),
      email: cleanEmail.slice(0, 200),
      photoURL: '',
      role: 'user',
      status: 'pending',
      trustedDeviceCount: 0,
      trustedDeviceIds: [],
      trustedDeviceLabels: [],
      lastDeviceId: deviceId.slice(0, 128),
      lastDeviceLabel: deviceLabel.slice(0, 160),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    const details = extractFirestoreErrorDetails(error);
    console.error(
      'Sign-up profile write failed: ',
      JSON.stringify({
        error: details.message,
        operationType: OperationType.WRITE,
        path: `users/${cred.user.uid}`,
      })
    );
  }
  return cred.user;
}

export async function loginUserWithEmail(
  email: string,
  password: string,
  deviceId: string,
  deviceLabel: string
): Promise<User> {
  const cleanEmail = email.trim().toLowerCase();
  const cred = await signInWithEmailAndPassword(auth, cleanEmail, password);
  try {
    const ref = doc(db, 'users', cred.user.uid);
    const snap = await getDoc(ref);
    const fallbackName = (
      cred.user.displayName ||
      cleanEmail.split('@')[0] ||
      'user'
    ).slice(0, 64);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: cred.user.uid,
        username: fallbackName,
        displayName: fallbackName.slice(0, 120),
        email: cleanEmail.slice(0, 200),
        photoURL: '',
        role: 'user',
        status: 'pending',
        trustedDeviceCount: 0,
        trustedDeviceIds: [],
        trustedDeviceLabels: [],
        lastDeviceId: deviceId.slice(0, 128),
        lastDeviceLabel: deviceLabel.slice(0, 160),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (snap.data()?.status !== 'banned') {
      await updateDoc(ref, {
        lastDeviceId: deviceId.slice(0, 128),
        lastDeviceLabel: deviceLabel.slice(0, 160),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    const details = extractFirestoreErrorDetails(error);
    console.error(
      'Sign-in profile sync failed: ',
      JSON.stringify({
        error: details.message,
        operationType: OperationType.WRITE,
        path: `users/${cred.user.uid}`,
      })
    );
  }
  return cred.user;
}

export async function resetUserPassword(email: string): Promise<void> {
  const cleanEmail = email.trim().toLowerCase();
  await sendPasswordResetEmail(auth, cleanEmail);
}

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

const GOOGLE_REDIRECT_INTENT_KEY = 'nyxo_google_redirect_intent';

export type GoogleRedirectOutcome =
  | { status: 'none' }
  | { status: 'success'; user: User; intent: 'user' | 'admin' }
  | { status: 'error'; error: unknown; intent: 'user' | 'admin' };

let cachedRedirectPromise: Promise<GoogleRedirectOutcome> | null = null;

export function consumeGoogleRedirectResult(): Promise<GoogleRedirectOutcome> {
  if (cachedRedirectPromise) return cachedRedirectPromise;
  let savedIntent: 'user' | 'admin' = 'user';
  try {
    if (window.sessionStorage.getItem(GOOGLE_REDIRECT_INTENT_KEY) === 'admin') {
      savedIntent = 'admin';
    }
  } catch {
    // ignore sessionStorage read issues
  }
  cachedRedirectPromise = getRedirectResult(auth)
    .then((res) => {
      try {
        window.sessionStorage.removeItem(GOOGLE_REDIRECT_INTENT_KEY);
      } catch {
        // ignore
      }
      if (res && res.user) {
        return { status: 'success' as const, user: res.user, intent: savedIntent };
      }
      return { status: 'none' as const };
    })
    .catch((err) => {
      try {
        window.sessionStorage.removeItem(GOOGLE_REDIRECT_INTENT_KEY);
      } catch {
        // ignore
      }
      return { status: 'error' as const, error: err, intent: savedIntent };
    });
  return cachedRedirectPromise;
}

function shouldFallbackToRedirect(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const msg = err instanceof Error ? err.message : String(err || '');
  if (
    code === 'auth/popup-blocked' ||
    code === 'auth/operation-not-supported-in-this-environment' ||
    code === 'auth/web-storage-unsupported'
  ) {
    return true;
  }
  return /popup[-_\s]?blocked|unable to open.*window|blocked a frame|window\.open/i.test(msg);
}

export function createCodedAuthError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export function mapGoogleAuthError(err: unknown, lang: AppLang): string {
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const msg = err instanceof Error ? err.message : String(err || '');

  if (code === 'auth/popup-blocked') {
    return t(
      lang,
      'منع المتصفح فتح نافذة Google المنبثقة. اسمح بالنوافذ المنبثقة وحاول مجدداً.',
      'The browser blocked the Google sign-in popup. Allow popups and try again.'
    );
  }
  if (code === 'auth/popup-closed-by-user') {
    return t(
      lang,
      'تم إغلاق نافذة Google قبل إتمام تسجيل الدخول. حاول مرة أخرى.',
      'The Google sign-in popup was closed before completing sign-in. Try again.'
    );
  }
  if (code === 'auth/cancelled-popup-request') {
    return t(
      lang,
      'تم إلغاء طلب تسجيل الدخول بحساب Google. حاول مجدداً.',
      'The Google sign-in request was cancelled. Please try again.'
    );
  }
  if (code === 'auth/unauthorized-domain') {
    return t(
      lang,
      'هذا النطاق غير مصرّح له بتسجيل الدخول عبر Google في إعدادات Firebase.',
      'This domain is not authorized for Google sign-in.'
    );
  }
  if (code === 'auth/network-request-failed') {
    return t(
      lang,
      'تعذر الاتصال بخدمة Google بسبب خطأ في الشبكة. تحقق من اتصالك وحاول مجدداً.',
      'Network error while connecting to Google. Check your connection and try again.'
    );
  }
  if (code === 'auth/account-exists-with-different-credential') {
    return t(
      lang,
      'هذا البريد مسجل بالفعل بطريقة دخول أخرى. استخدم طريقة الدخول الأصلية.',
      'An account already exists with this email using a different sign-in method.'
    );
  }
  if (code === 'auth/operation-not-allowed') {
    return t(
      lang,
      'تسجيل الدخول بحساب Google غير مفعّل حالياً.',
      'Google sign-in is not currently enabled.'
    );
  }
  if (code === 'auth/user-disabled' || code === 'nyxo/account-banned') {
    return t(
      lang,
      'هذا الحساب موقوف وغير مسموح له بالدخول.',
      'This account has been suspended and is not allowed to sign in.'
    );
  }
  if (code === 'nyxo/admin-not-allowed' || /غير مخوّل للإدارة|غير مصرح! بوابة الإدارة/i.test(msg)) {
    return t(
      lang,
      'هذا الحساب غير مسموح له بالدخول إلى بوابة الإدارة.',
      'This account is not allowed to access the Admin portal.'
    );
  }
  if (code === 'nyxo/account-not-allowed') {
    return t(
      lang,
      'هذا الحساب غير مسموح له بالدخول.',
      'This account is not allowed to sign in.'
    );
  }
  if (code === 'auth/too-many-requests') {
    return t(
      lang,
      'محاولات كثيرة جداً. انتظر قليلاً ثم حاول مجدداً.',
      'Too many attempts. Wait a moment and try again.'
    );
  }
  return toFriendlyErrorMessage(
    err,
    lang,
    'تعذر إتمام تسجيل الدخول بحساب Google. حاول مجدداً.',
    'Google sign-in failed. Please try again.'
  );
}

export type GoogleSignInFlowResult =
  | { redirected: true }
  | { redirected: false; user: User };

export async function signInWithGooglePopupOrRedirect(
  intent: 'user' | 'admin' = 'user'
): Promise<GoogleSignInFlowResult> {
  try {
    const result = await signInWithPopup(auth, googleProvider);
    return { redirected: false, user: result.user };
  } catch (err) {
    if (shouldFallbackToRedirect(err)) {
      try {
        window.sessionStorage.setItem(GOOGLE_REDIRECT_INTENT_KEY, intent);
      } catch {
        // ignore storage errors
      }
      await signInWithRedirect(auth, googleProvider);
      return { redirected: true };
    }
    throw err;
  }
}

export async function verifyAdminGoogleAccess(user: User): Promise<{
  user: User;
  pinConfigured: boolean;
}> {
  if (!user.emailVerified) {
    await signOut(auth).catch(() => {});
    throw createCodedAuthError(
      'nyxo/admin-not-allowed',
      'This account is not allowed to access the Admin portal.'
    );
  }
  const idToken = await user.getIdToken(true).catch(() => user.getIdToken());
  const res = await apiFetch('/api/admin/pin-status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    await signOut(auth).catch(() => {});
    throw createCodedAuthError(
      res.status === 403 ? 'nyxo/admin-not-allowed' : 'nyxo/server-error',
      typeof data?.error === 'string' && data.error
        ? data.error
        : 'This account is not allowed to access the Admin portal.'
    );
  }
  await upsertUserProfile(user, '', '', true);
  return { user, pinConfigured: Boolean(data?.configured) };
}

export async function signInAdminWithGoogle(): Promise<
  | { redirected: true }
  | { redirected: false; user: User; pinConfigured: boolean }
> {
  const flow = await signInWithGooglePopupOrRedirect('admin');
  if (flow.redirected) {
    return { redirected: true };
  }
  const verified = await verifyAdminGoogleAccess(flow.user);
  return { redirected: false, user: verified.user, pinConfigured: verified.pinConfigured };
}

export async function signInWithGoogle(): Promise<GoogleSignInFlowResult> {
  return signInWithGooglePopupOrRedirect('user');
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  return cleaned || `item_${Date.now()}`;
}

const ALLOWED_PROFILE_KEYS = new Set([
  'uid',
  'username',
  'displayName',
  'email',
  'photoURL',
  'role',
  'status',
  'trustedDeviceCount',
  'trustedDeviceIds',
  'trustedDeviceLabels',
  'lastDeviceId',
  'lastDeviceLabel',
  'currentWatchingTitle',
  'currentWatchingMeta',
  'currentWatchingAt',
  'createdAt',
  'updatedAt',
]);

export interface ProfileSyncResult {
  ok: boolean;
  code?: string;
  error?: string;
}

export async function upsertUserProfile(
  user: User,
  deviceId = '',
  deviceLabel = '',
  verifiedAdmin = false
): Promise<ProfileSyncResult> {
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  try {
    const snap = await getDoc(ref);
    const existingData = snap.exists() ? snap.data() || {} : null;
    const isAdm = Boolean(verifiedAdmin || existingData?.role === 'admin');
    const displayName = (user.displayName || user.email?.split('@')[0] || 'User').slice(0, 120);
    const photoURL = (user.photoURL || '').slice(0, 1000);
    const canonicalEmail = (user.email || 'user@users.nyxo.local').slice(0, 200);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        username: isAdm ? 'admin' : displayName.slice(0, 64),
        displayName,
        email: canonicalEmail,
        photoURL,
        role: isAdm ? 'admin' : 'user',
        status: isAdm ? 'approved' : 'pending',
        trustedDeviceCount: 0,
        trustedDeviceIds: [],
        trustedDeviceLabels: [],
        ...(deviceId ? { lastDeviceId: deviceId.slice(0, 128) } : {}),
        ...(deviceLabel ? { lastDeviceLabel: deviceLabel.slice(0, 160) } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const prev = snap.data() || {};
      const hasValidCreatedAt = Boolean(
        prev.createdAt &&
          typeof prev.createdAt === 'object' &&
          typeof (prev.createdAt as { toMillis?: unknown }).toMillis === 'function'
      );
      const hasExtraKeys = Object.keys(prev).some((k) => !ALLOWED_PROFILE_KEYS.has(k));
      const needsMigration =
        hasExtraKeys ||
        prev.uid !== user.uid ||
        typeof prev.username !== 'string' ||
        !prev.username ||
        typeof prev.displayName !== 'string' ||
        !prev.displayName ||
        typeof prev.email !== 'string' ||
        prev.email.length < 3 ||
        typeof prev.role !== 'string' ||
        typeof prev.status !== 'string' ||
        typeof prev.trustedDeviceCount !== 'number' ||
        !Array.isArray(prev.trustedDeviceIds) ||
        !Array.isArray(prev.trustedDeviceLabels) ||
        !hasValidCreatedAt ||
        (isAdm &&
          (prev.role !== 'admin' ||
            prev.status !== 'approved' ||
            prev.email !== canonicalEmail));

      if (needsMigration) {
        const cleanIds = Array.isArray(prev.trustedDeviceIds)
          ? prev.trustedDeviceIds
              .slice(0, 20)
              .map((s: unknown) => String(s).slice(0, 128))
              .filter(Boolean)
          : [];
        const cleanLabels = Array.isArray(prev.trustedDeviceLabels)
          ? prev.trustedDeviceLabels.slice(0, 20).map((s: unknown) => String(s).slice(0, 160))
          : [];
        const migratedStatus = isAdm
          ? 'approved'
          : prev.status === 'banned'
          ? 'banned'
          : prev.status === 'approved'
          ? 'approved'
          : 'pending';

        await setDoc(ref, {
          uid: user.uid,
          username: isAdm
            ? 'admin'
            : (typeof prev.username === 'string' && prev.username.trim()
                ? prev.username
                : displayName
              ).slice(0, 64),
          displayName,
          email: isAdm
            ? canonicalEmail
            : typeof prev.email === 'string' && prev.email.length >= 3
            ? prev.email.slice(0, 200)
            : canonicalEmail,
          photoURL,
          role: isAdm ? 'admin' : 'user',
          status: migratedStatus,
          trustedDeviceCount: isAdm || prev.status === 'approved' ? cleanIds.length : 0,
          trustedDeviceIds: isAdm || prev.status === 'approved' ? cleanIds : [],
          trustedDeviceLabels: isAdm || prev.status === 'approved' ? cleanLabels : [],
          ...(deviceId
            ? { lastDeviceId: deviceId.slice(0, 128) }
            : typeof prev.lastDeviceId === 'string' && prev.lastDeviceId
            ? { lastDeviceId: prev.lastDeviceId.slice(0, 128) }
            : {}),
          ...(deviceLabel
            ? { lastDeviceLabel: deviceLabel.slice(0, 160) }
            : typeof prev.lastDeviceLabel === 'string' && prev.lastDeviceLabel
            ? { lastDeviceLabel: prev.lastDeviceLabel.slice(0, 160) }
            : {}),
          createdAt: hasValidCreatedAt ? prev.createdAt : serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else if (prev.status !== 'banned') {
        await updateDoc(ref, {
          displayName,
          photoURL,
          ...(deviceId ? { lastDeviceId: deviceId.slice(0, 128) } : {}),
          ...(deviceLabel ? { lastDeviceLabel: deviceLabel.slice(0, 160) } : {}),
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (error) {
    const details = extractFirestoreErrorDetails(error);
    console.error(
      'Profile sync failed: ',
      JSON.stringify({
        error: details.message,
        operationType: OperationType.WRITE,
        path,
      })
    );
    return { ok: false, code: details.code, error: details.message };
  }
  return { ok: true };
}

export async function saveAdminPinFirestore(
  adminUid: string,
  pinHash: string,
  pinSalt: string
): Promise<void> {
  const path = 'admin/security';
  const ref = doc(db, 'admin', 'security');
  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        id: 'security',
        pinHash,
        pinSalt,
        updatedBy: adminUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        pinHash,
        pinSalt,
        updatedBy: adminUid,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function fetchAllUsersAdmin(): Promise<UserProfileRecord[]> {
  const path = 'users';
  try {
    const snap = await getDocs(collection(db, 'users'));
    return snap.docs
      .map((d) => d.data() as UserProfileRecord)
      .sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function adminSyncUserApproval(
  targetUid: string,
  status: 'pending' | 'approved' | 'banned',
  trustedDeviceIds: string[],
  trustedDeviceLabels: string[]
): Promise<void> {
  const path = `users/${targetUid}`;
  try {
    const userRef = doc(db, 'users', targetUid);
    const snap = await getDoc(userRef);
    if (!snap.exists()) return;
    const cleanIds = trustedDeviceIds.slice(0, 20).map((s) => String(s).slice(0, 128));
    const cleanLabels = trustedDeviceLabels.slice(0, 20).map((s) => String(s).slice(0, 160));
    await updateDoc(userRef, {
      status,
      trustedDeviceCount: cleanIds.length,
      trustedDeviceIds: cleanIds,
      trustedDeviceLabels: cleanLabels,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function adminDeleteUserFirestore(targetUid: string): Promise<void> {
  const cleanUid = sanitizeId(targetUid);
  if (!cleanUid || cleanUid === auth.currentUser?.uid) {
    throw new Error('Cannot delete current admin account');
  }
  const path = `users/${cleanUid}`;
  try {
    const refsToDelete: Array<ReturnType<typeof doc>> = [];
    const libSnap = await getDocs(collection(db, 'users', cleanUid, 'library'));
    for (const mediaDoc of libSnap.docs) {
      const seasonsSnap = await getDocs(
        collection(db, 'users', cleanUid, 'library', mediaDoc.id, 'seasons')
      );
      for (const sDoc of seasonsSnap.docs) {
        refsToDelete.push(sDoc.ref);
      }
      refsToDelete.push(mediaDoc.ref);
    }

    const alignSnap = await getDocs(collection(db, 'users', cleanUid, 'subtitleAlignments'));
    for (const alignDoc of alignSnap.docs) {
      refsToDelete.push(alignDoc.ref);
    }

    const pendingSnap = await getDocs(
      query(collection(db, 'pending_otps'), where('uid', '==', cleanUid))
    );
    for (const otpDoc of pendingSnap.docs) {
      refsToDelete.push(otpDoc.ref);
    }

    refsToDelete.push(doc(db, 'users', cleanUid));

    const CHUNK_SIZE = 400;
    for (let i = 0; i < refsToDelete.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      for (const ref of refsToDelete.slice(i, i + CHUNK_SIZE)) {
        batch.delete(ref);
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function fetchUserLibraryAdmin(targetUid: string): Promise<LibraryMedia[]> {
  const path = `users/${targetUid}/library`;
  try {
    const snap = await getDocs(collection(db, 'users', targetUid, 'library'));
    return snap.docs
      .map((d) => d.data() as LibraryMedia)
      .sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function updateCurrentWatching(
  userId: string,
  title: string,
  meta: string
): Promise<void> {
  try {
    await updateDoc(doc(db, 'users', userId), {
      currentWatchingTitle: title.slice(0, 200),
      currentWatchingMeta: meta.slice(0, 200),
      currentWatchingAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch {
    // non-fatal silent telemetry
  }
}

export async function logSilentActivity(params: {
  uid: string;
  username: string;
  eventType: ActivityLogRecord['eventType'];
  summary: string;
  detail?: string;
  deviceId?: string;
  deviceLabel?: string;
}): Promise<void> {
  try {
    const logId = sanitizeId(
      `log_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    );
    await setDoc(doc(db, 'activity_logs', logId), {
      id: logId,
      uid: params.uid,
      username: (params.username || 'user').slice(0, 64),
      eventType: params.eventType,
      summary: (params.summary || 'Activity').slice(0, 300),
      ...(params.detail ? { detail: params.detail.slice(0, 800) } : {}),
      ...(params.deviceId ? { deviceId: params.deviceId.slice(0, 128) } : {}),
      ...(params.deviceLabel ? { deviceLabel: params.deviceLabel.slice(0, 160) } : {}),
      createdAt: serverTimestamp(),
    });
  } catch {
    // strictly silent so user is unaware and never disrupted
  }
}

export interface PendingOtpRecord {
  id: string;
  uid: string;
  username: string;
  requestType: 'signup' | 'new_device';
  deviceId: string;
  deviceLabel: string;
  ip?: string;
  code: string;
  expiresAtMs: number;
  createdAt?: unknown;
}

export async function fetchPendingOtpsAdmin(): Promise<PendingOtpRecord[]> {
  try {
    const q = query(collection(db, 'pending_otps'), orderBy('createdAt', 'desc'), limit(40));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as PendingOtpRecord);
  } catch {
    return [];
  }
}

export async function deletePendingOtpAdmin(otpId: string): Promise<void> {
  if (!otpId) return;
  try {
    await deleteDoc(doc(db, 'pending_otps', sanitizeId(otpId)));
  } catch {
    // non-fatal cleanup
  }
}

export function subscribeActivityLogsAdmin(
  onUpdate: (logs: ActivityLogRecord[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = 'activity_logs';
  const q = query(collection(db, 'activity_logs'), orderBy('createdAt', 'desc'), limit(80));
  return onSnapshot(
    q,
    (snapshot) => {
      onUpdate(snapshot.docs.map((d) => d.data() as ActivityLogRecord));
    },
    (error) => {
      if (onError) onError(error as Error);
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

function toMillis(ts: unknown): number {
  if (ts && typeof ts === 'object' && 'toMillis' in ts && typeof (ts as any).toMillis === 'function') {
    return (ts as any).toMillis();
  }
  return 0;
}

export function subscribeUserLibrary(
  userId: string,
  onUpdate: (items: LibraryMedia[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const path = `users/${userId}/library`;
  const q = query(collection(db, 'users', userId, 'library'), where('ownerId', '==', userId));
  return onSnapshot(
    q,
    (snapshot) => {
      const items: LibraryMedia[] = snapshot.docs
        .map((d) => d.data() as LibraryMedia)
        .sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt));
      onUpdate(items);
    },
    (error) => {
      if (onError) {
        const details = extractFirestoreErrorDetails(error);
        console.error(
          'Firestore Error: ',
          JSON.stringify({
            error: details.message,
            code: details.code,
            operationType: OperationType.LIST,
            path,
          })
        );
        onError(error as Error);
        return;
      }
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
}

export async function fetchMediaSeasons(userId: string, mediaId: string): Promise<SeasonData[]> {
  const path = `users/${userId}/library/${mediaId}/seasons`;
  try {
    const q = query(
      collection(db, 'users', userId, 'library', mediaId, 'seasons'),
      where('ownerId', '==', userId)
    );
    const snap = await getDocs(q);
    return snap.docs
      .map((d) => d.data() as SeasonData)
      .sort((a, b) => a.seasonNumber - b.seasonNumber);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveDiscoveredMediaToLibrary(
  userId: string,
  discovered: DiscoveredMediaPayload,
  order = 1
): Promise<string> {
  const uniqueSuffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const slug = sanitizeId(
    `${discovered.mediaType}_${discovered.title}_${discovered.year}_${uniqueSuffix}`
  );
  const mediaPath = `users/${userId}/library/${slug}`;

  try {
    const batch = writeBatch(db);
    const mediaRef = doc(db, 'users', userId, 'library', slug);

    const firstSeason = discovered.seasons[0];
    const firstEp = firstSeason?.episodes[0];
    const cleanGenres = (discovered.genres || [])
      .map((g) => String(g).trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 12);

    const totalKnownDuration = discovered.seasons.reduce(
      (sum, s) =>
        sum +
        s.episodes.reduce(
          (epSum, ep) => epSum + (Number.isFinite(ep.durationSeconds) && ep.durationSeconds > 0 ? Math.round(ep.durationSeconds) : 0),
          0
        ),
      0
    );

    const mediaPayload = {
      id: slug,
      ownerId: userId,
      title: (discovered.title || 'بدون عنوان').slice(0, 200),
      originalTitle: (discovered.originalTitle || discovered.title || 'Untitled').slice(0, 200),
      mediaType: discovered.mediaType,
      year: Math.min(2100, Math.max(1880, Math.round(discovered.year || 2020))),
      totalEpisodes: Math.max(1, Math.min(10000, Math.round(discovered.totalEpisodes || 1))),
      totalSeasons: Math.max(1, Math.min(200, Math.round(discovered.totalSeasons || 1))),
      loadedSeasonsCount: Math.max(1, Math.min(200, discovered.seasons.length)),
      subtitleLanguage: (discovered.subtitleLanguage || 'مترجم للعربية').slice(0, 80),
      posterUrl: (discovered.posterUrl || '').slice(0, 1200),
      backdropUrl: (discovered.backdropUrl || '').slice(0, 1200),
      logoUrl: (discovered.logoUrl || '').slice(0, 1200),
      synopsis: (discovered.synopsis || '').slice(0, 3000),
      rating: (discovered.rating || 'HD').slice(0, 24),
      genres: cleanGenres,
      externalId: (discovered.externalId || slug).slice(0, 120),
      imdbId: (discovered.imdbId || '').slice(0, 40),
      tmdbId: (discovered.tmdbId || '').slice(0, 40),
      provider: (discovered.provider || 'NYXO').slice(0, 60),
      hasMoreSeasons: Boolean(discovered.hasMoreSeasons),
      lastWatchedSeason: Math.min(200, Math.max(0, Math.round(firstSeason?.seasonNumber ?? 1))),
      lastWatchedEpisode: Math.min(10000, Math.max(0, Math.round(firstEp?.number ?? 1))),
      lastWatchedEpisodeTitle: (firstEp?.title || '').slice(0, 240),
      lastPositionSeconds: 0,
      lastDurationSeconds: Math.max(0, Number.isFinite(Number(firstEp?.durationSeconds)) ? Number(firstEp?.durationSeconds) : 0),
      watchStatus: 'unwatched' as WatchStatus,
      order: Math.min(1000000, Math.max(0, Math.round(order))),
      ...(totalKnownDuration > 0
        ? { runtimeSeconds: Math.min(5000000, totalKnownDuration) }
        : {}),
      addedAt: serverTimestamp(),
      finishedAt: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };

    batch.set(mediaRef, mediaPayload);

    for (const season of discovered.seasons) {
      const seasonId = sanitizeId(`season_${season.seasonNumber}`);
      const seasonRef = doc(db, 'users', userId, 'library', slug, 'seasons', seasonId);
      const boundedEpisodes = season.episodes.slice(0, 500).map((ep) => ({
        number: Math.round(ep.number),
        title: String(ep.title || `الحلقة ${ep.number}`).slice(0, 200),
        durationSeconds: Math.max(0, Math.round(ep.durationSeconds || 1440)),
        streamUrl: String(ep.streamUrl || '').slice(0, 1200),
        embedUrl: String(ep.embedUrl || '').slice(0, 1200),
        subtitleUrl: String(ep.subtitleUrl || '').slice(0, 1200),
        sourceType: ep.sourceType || 'embed',
        airDate: String(ep.airDate || '').slice(0, 40),
        thumbnail: String(ep.thumbnail || '').slice(0, 1200),
        ...(typeof ep.streamSeason === 'number' ? { streamSeason: Math.round(ep.streamSeason) } : {}),
        ...(typeof ep.streamEpisode === 'number' ? { streamEpisode: Math.round(ep.streamEpisode) } : {}),
        ...(ep.imdbId ? { imdbId: String(ep.imdbId).slice(0, 40) } : {}),
        ...(ep.tmdbId ? { tmdbId: String(ep.tmdbId).slice(0, 40) } : {}),
        ...(typeof ep.isFiller === 'boolean' ? { isFiller: ep.isFiller } : {}),
      }));

      const clampedSeasonNumber = Math.min(200, Math.max(0, Math.round(season.seasonNumber || 1)));
      batch.set(seasonRef, {
        id: seasonId,
        ownerId: userId,
        mediaId: slug,
        seasonNumber: clampedSeasonNumber,
        title: String(season.title || `الموسم ${clampedSeasonNumber}`).slice(0, 200),
        year: Math.min(2100, Math.max(1880, Math.round(season.year || discovered.year || 2020))),
        episodeCount: boundedEpisodes.length,
        subtitleStatus: String(season.subtitleStatus || discovered.subtitleLanguage).slice(0, 80),
        episodes: boundedEpisodes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();
    return slug;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, mediaPath);
  }
}

export async function addManualMediaToLibrary(
  userId: string,
  params: {
    title: string;
    year: number;
    mediaType?: MediaType;
    order: number;
  }
): Promise<string> {
  const cleanTitle = params.title.trim().slice(0, 200) || 'بدون عنوان';
  const cleanYear = Math.min(2100, Math.max(1880, Math.round(params.year || new Date().getFullYear())));
  const mediaType: MediaType = params.mediaType || 'movie';
  const uniqueSuffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const slug = sanitizeId(`manual_${mediaType}_${cleanTitle}_${cleanYear}_${uniqueSuffix}`);
  const mediaPath = `users/${userId}/library/${slug}`;

  try {
    await setDoc(doc(db, 'users', userId, 'library', slug), {
      id: slug,
      ownerId: userId,
      title: cleanTitle,
      originalTitle: cleanTitle,
      mediaType,
      year: cleanYear,
      totalEpisodes: 1,
      totalSeasons: 1,
      loadedSeasonsCount: 0,
      subtitleLanguage: 'مترجم للعربية',
      posterUrl: '',
      backdropUrl: '',
      logoUrl: '',
      synopsis: '',
      rating: '',
      genres: [],
      externalId: slug,
      imdbId: '',
      tmdbId: '',
      provider: 'manual',
      hasMoreSeasons: false,
      lastWatchedSeason: 1,
      lastWatchedEpisode: 1,
      lastWatchedEpisodeTitle: cleanTitle.slice(0, 240),
      lastPositionSeconds: 0,
      lastDurationSeconds: 0,
      watchStatus: 'unwatched' as WatchStatus,
      order: Math.min(1000000, Math.max(0, Math.round(params.order))),
      addedAt: serverTimestamp(),
      finishedAt: null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return slug;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, mediaPath);
  }
}

export async function bulkImportWatchlistTitles(
  userId: string,
  entries: ParsedBulkLine[],
  startOrder: number,
  mediaType: MediaType = 'movie'
): Promise<{ addedCount: number; failedLines: FailedBulkLine[] }> {
  const batchSuffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const CHUNK_SIZE = 400;
  let addedCount = 0;
  const failedLines: FailedBulkLine[] = [];

  for (let offset = 0; offset < entries.length; offset += CHUNK_SIZE) {
    const chunk = entries.slice(offset, offset + CHUNK_SIZE);
    const batch = writeBatch(db);

    chunk.forEach((entry, idx) => {
      const globalIndex = offset + idx;
      const orderVal = Math.min(1000000, Math.max(0, Math.round(startOrder + globalIndex)));
      const slug = sanitizeId(
        `wl_${globalIndex + 1}_${entry.title}_${entry.year}_${batchSuffix}`
      );
      const ref = doc(db, 'users', userId, 'library', slug);
      batch.set(ref, {
        id: slug,
        ownerId: userId,
        title: entry.title.slice(0, 200),
        originalTitle: entry.title.slice(0, 200),
        mediaType,
        year: Math.min(2100, Math.max(1880, Math.round(entry.year))),
        totalEpisodes: 1,
        totalSeasons: 1,
        loadedSeasonsCount: 0,
        subtitleLanguage: 'مترجم للعربية',
        posterUrl: '',
        backdropUrl: '',
        logoUrl: '',
        synopsis: '',
        rating: '',
        genres: [],
        externalId: slug,
        imdbId: '',
        tmdbId: '',
        provider: 'bulk_import',
        hasMoreSeasons: false,
        lastWatchedSeason: 1,
        lastWatchedEpisode: 1,
        lastWatchedEpisodeTitle: entry.title.slice(0, 240),
        lastPositionSeconds: 0,
        lastDurationSeconds: 0,
        watchStatus: 'unwatched' as WatchStatus,
        order: orderVal,
        addedAt: serverTimestamp(),
        finishedAt: null,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });

    try {
      await batch.commit();
      addedCount += chunk.length;
    } catch {
      for (const entry of chunk) {
        failedLines.push({
          lineNumber: entry.lineNumber,
          rawLine: entry.rawLine,
          reason: 'write_failed',
        });
      }
    }
  }

  return { addedCount, failedLines };
}

export async function setLibraryWatchStatus(
  userId: string,
  mediaId: string,
  watchStatus: WatchStatus
): Promise<void> {
  const path = `users/${userId}/library/${mediaId}`;
  try {
    await updateDoc(doc(db, 'users', userId, 'library', mediaId), {
      watchStatus,
      finishedAt: watchStatus === 'completed' ? serverTimestamp() : null,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function swapLibraryOrders(
  userId: string,
  first: { id: string; order: number },
  second: { id: string; order: number }
): Promise<void> {
  const path = `users/${userId}/library/${first.id}`;
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, 'users', userId, 'library', first.id), {
      order: Math.min(1000000, Math.max(0, Math.round(second.order))),
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(db, 'users', userId, 'library', second.id), {
      order: Math.min(1000000, Math.max(0, Math.round(first.order))),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function enrichManualMediaInLibrary(
  userId: string,
  mediaId: string,
  discovered: DiscoveredMediaPayload
): Promise<void> {
  const path = `users/${userId}/library/${mediaId}`;
  try {
    const batch = writeBatch(db);
    const mediaRef = doc(db, 'users', userId, 'library', mediaId);
    const firstSeason = discovered.seasons[0];
    const firstEp = firstSeason?.episodes[0];
    const cleanGenres = (discovered.genres || [])
      .map((g) => String(g).trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 12);
    const totalKnownDuration = discovered.seasons.reduce(
      (sum, s) =>
        sum +
        s.episodes.reduce(
          (epSum, ep) => epSum + (Number.isFinite(ep.durationSeconds) && ep.durationSeconds > 0 ? Math.round(ep.durationSeconds) : 0),
          0
        ),
      0
    );

    batch.update(mediaRef, {
      title: (discovered.title || 'بدون عنوان').slice(0, 200),
      originalTitle: (discovered.originalTitle || discovered.title || 'Untitled').slice(0, 200),
      mediaType: discovered.mediaType,
      year: Math.min(2100, Math.max(1880, Math.round(discovered.year || 2020))),
      totalEpisodes: Math.max(1, Math.min(10000, Math.round(discovered.totalEpisodes || 1))),
      totalSeasons: Math.max(1, Math.min(200, Math.round(discovered.totalSeasons || 1))),
      loadedSeasonsCount: Math.max(1, Math.min(200, discovered.seasons.length)),
      subtitleLanguage: (discovered.subtitleLanguage || 'مترجم للعربية').slice(0, 80),
      posterUrl: (discovered.posterUrl || '').slice(0, 1200),
      backdropUrl: (discovered.backdropUrl || '').slice(0, 1200),
      logoUrl: (discovered.logoUrl || '').slice(0, 1200),
      synopsis: (discovered.synopsis || '').slice(0, 3000),
      rating: (discovered.rating || 'HD').slice(0, 24),
      genres: cleanGenres,
      externalId: (discovered.externalId || mediaId).slice(0, 120),
      imdbId: (discovered.imdbId || '').slice(0, 40),
      tmdbId: (discovered.tmdbId || '').slice(0, 40),
      provider: (discovered.provider || 'NYXO').slice(0, 60),
      hasMoreSeasons: Boolean(discovered.hasMoreSeasons),
      lastDurationSeconds: Math.max(0, Number.isFinite(Number(firstEp?.durationSeconds)) ? Number(firstEp?.durationSeconds) : 0),
      ...(totalKnownDuration > 0
        ? { runtimeSeconds: Math.min(5000000, totalKnownDuration) }
        : {}),
      updatedAt: serverTimestamp(),
    });

    for (const season of discovered.seasons) {
      const seasonId = sanitizeId(`season_${season.seasonNumber}`);
      const seasonRef = doc(db, 'users', userId, 'library', mediaId, 'seasons', seasonId);
      const boundedEpisodes = season.episodes.slice(0, 500).map((ep) => ({
        number: Math.round(ep.number),
        title: String(ep.title || `الحلقة ${ep.number}`).slice(0, 200),
        durationSeconds: Math.max(0, Math.round(ep.durationSeconds || 1440)),
        streamUrl: String(ep.streamUrl || '').slice(0, 1200),
        embedUrl: String(ep.embedUrl || '').slice(0, 1200),
        subtitleUrl: String(ep.subtitleUrl || '').slice(0, 1200),
        sourceType: ep.sourceType || 'embed',
        airDate: String(ep.airDate || '').slice(0, 40),
        thumbnail: String(ep.thumbnail || '').slice(0, 1200),
        ...(typeof ep.streamSeason === 'number' ? { streamSeason: Math.round(ep.streamSeason) } : {}),
        ...(typeof ep.streamEpisode === 'number' ? { streamEpisode: Math.round(ep.streamEpisode) } : {}),
        ...(ep.imdbId ? { imdbId: String(ep.imdbId).slice(0, 40) } : {}),
        ...(ep.tmdbId ? { tmdbId: String(ep.tmdbId).slice(0, 40) } : {}),
        ...(typeof ep.isFiller === 'boolean' ? { isFiller: ep.isFiller } : {}),
      }));
      const clampedSeasonNumber = Math.min(200, Math.max(0, Math.round(season.seasonNumber || 1)));
      batch.set(seasonRef, {
        id: seasonId,
        ownerId: userId,
        mediaId,
        seasonNumber: clampedSeasonNumber,
        title: String(season.title || `الموسم ${clampedSeasonNumber}`).slice(0, 200),
        year: Math.min(2100, Math.max(1880, Math.round(season.year || discovered.year || 2020))),
        episodeCount: boundedEpisodes.length,
        subtitleStatus: String(season.subtitleStatus || discovered.subtitleLanguage).slice(0, 80),
        episodes: boundedEpisodes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function appendRemainingSeasonsToLibrary(
  userId: string,
  mediaId: string,
  existingLoadedCount: number,
  newSeasons: SeasonData[],
  existingEpisodeCount = 0
): Promise<void> {
  const mediaPath = `users/${userId}/library/${mediaId}`;
  try {
    const batch = writeBatch(db);
    let addedEpisodes = 0;

    for (const season of newSeasons) {
      const seasonId = sanitizeId(`season_${season.seasonNumber}`);
      const seasonRef = doc(db, 'users', userId, 'library', mediaId, 'seasons', seasonId);
      const boundedEpisodes = season.episodes.slice(0, 500).map((ep) => ({
        number: Math.round(ep.number),
        title: String(ep.title || `الحلقة ${ep.number}`).slice(0, 200),
        durationSeconds: Math.max(0, Math.round(ep.durationSeconds || 1440)),
        streamUrl: String(ep.streamUrl || '').slice(0, 1200),
        embedUrl: String(ep.embedUrl || '').slice(0, 1200),
        subtitleUrl: String(ep.subtitleUrl || '').slice(0, 1200),
        sourceType: ep.sourceType || 'embed',
        airDate: String(ep.airDate || '').slice(0, 40),
        thumbnail: String(ep.thumbnail || '').slice(0, 1200),
        ...(typeof ep.streamSeason === 'number' ? { streamSeason: Math.round(ep.streamSeason) } : {}),
        ...(typeof ep.streamEpisode === 'number' ? { streamEpisode: Math.round(ep.streamEpisode) } : {}),
        ...(ep.imdbId ? { imdbId: String(ep.imdbId).slice(0, 40) } : {}),
        ...(ep.tmdbId ? { tmdbId: String(ep.tmdbId).slice(0, 40) } : {}),
        ...(typeof ep.isFiller === 'boolean' ? { isFiller: ep.isFiller } : {}),
      }));
      addedEpisodes += boundedEpisodes.length;

      const clampedSeasonNumber = Math.min(200, Math.max(0, Math.round(season.seasonNumber || 1)));
      batch.set(seasonRef, {
        id: seasonId,
        ownerId: userId,
        mediaId,
        seasonNumber: clampedSeasonNumber,
        title: String(season.title || `الموسم ${clampedSeasonNumber}`).slice(0, 200),
        year: Math.min(2100, Math.max(1880, Math.round(season.year || 2020))),
        episodeCount: boundedEpisodes.length,
        subtitleStatus: String(season.subtitleStatus || 'مترجم للعربية').slice(0, 80),
        episodes: boundedEpisodes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    const totalLoaded = Math.min(200, Math.max(0, existingLoadedCount + newSeasons.length));
    const mediaRef = doc(db, 'users', userId, 'library', mediaId);
    batch.update(mediaRef, {
      loadedSeasonsCount: totalLoaded,
      totalSeasons: totalLoaded,
      totalEpisodes: Math.min(10000, Math.max(1, existingEpisodeCount + addedEpisodes)),
      hasMoreSeasons: false,
      updatedAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, mediaPath);
  }
}

export async function syncUpdatedSeasonsToLibrary(
  userId: string,
  mediaId: string,
  currentSeasons: SeasonData[],
  freshSeasons: SeasonData[],
  hasMoreSeasonsFlag = false
): Promise<{ addedEpisodesCount: number; addedSeasonsCount: number }> {
  const mediaPath = `users/${userId}/library/${mediaId}`;
  try {
    const currentMap = new Map<number, SeasonData>();
    for (const s of currentSeasons) {
      currentMap.set(s.seasonNumber, s);
    }

    const batch = writeBatch(db);
    let addedEpisodesCount = 0;
    let addedSeasonsCount = 0;
    const mergedAll = new Map<number, SeasonData>(currentMap);

    const normalizeEpisode = (ep: SeasonData['episodes'][number]) => ({
      number: Math.round(ep.number),
      title: String(ep.title || `الحلقة ${ep.number}`).slice(0, 200),
      durationSeconds: Math.max(0, Math.round(ep.durationSeconds || 1440)),
      streamUrl: String(ep.streamUrl || '').slice(0, 1200),
      embedUrl: String(ep.embedUrl || '').slice(0, 1200),
      subtitleUrl: String(ep.subtitleUrl || '').slice(0, 1200),
      sourceType: ep.sourceType || 'embed',
      airDate: String(ep.airDate || '').slice(0, 40),
      thumbnail: String(ep.thumbnail || '').slice(0, 1200),
      ...(typeof ep.streamSeason === 'number' ? { streamSeason: Math.round(ep.streamSeason) } : {}),
      ...(typeof ep.streamEpisode === 'number' ? { streamEpisode: Math.round(ep.streamEpisode) } : {}),
      ...(ep.imdbId ? { imdbId: String(ep.imdbId).slice(0, 40) } : {}),
      ...(ep.tmdbId ? { tmdbId: String(ep.tmdbId).slice(0, 40) } : {}),
      ...(typeof ep.isFiller === 'boolean' ? { isFiller: ep.isFiller } : {}),
    });

    for (const fresh of freshSeasons) {
      if (fresh.seasonNumber >= 100) continue;
      const existing = currentMap.get(fresh.seasonNumber);
      const seasonId = existing?.id || sanitizeId(`season_${fresh.seasonNumber}`);
      const seasonRef = doc(db, 'users', userId, 'library', mediaId, 'seasons', seasonId);

      if (!existing) {
        const boundedEpisodes = fresh.episodes.slice(0, 500).map(normalizeEpisode);
        if (boundedEpisodes.length === 0) continue;
        const clampedSeasonNumber = Math.min(200, Math.max(0, Math.round(fresh.seasonNumber || 1)));
        batch.set(seasonRef, {
          id: seasonId,
          ownerId: userId,
          mediaId,
          seasonNumber: clampedSeasonNumber,
          title: String(fresh.title || `الموسم ${clampedSeasonNumber}`).slice(0, 200),
          year: Math.min(2100, Math.max(1880, Math.round(fresh.year || 2020))),
          episodeCount: boundedEpisodes.length,
          subtitleStatus: String(fresh.subtitleStatus || 'مترجم للعربية').slice(0, 80),
          episodes: boundedEpisodes,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        mergedAll.set(fresh.seasonNumber, { ...fresh, id: seasonId, episodes: boundedEpisodes });
        addedSeasonsCount += 1;
        addedEpisodesCount += boundedEpisodes.length;
        continue;
      }

      const existingMap = new Map(existing.episodes.map((e) => [e.number, e]));
      let addedToThisSeason = 0;
      for (const fEp of fresh.episodes) {
        if (!existingMap.has(fEp.number)) {
          existingMap.set(fEp.number, fEp);
          addedToThisSeason += 1;
        }
      }
      if (addedToThisSeason > 0) {
        const mergedEpisodes = Array.from(existingMap.values())
          .sort((a, b) => a.number - b.number)
          .slice(0, 500)
          .map(normalizeEpisode);
        batch.update(seasonRef, {
          episodes: mergedEpisodes,
          episodeCount: mergedEpisodes.length,
          subtitleStatus: String(existing.subtitleStatus || fresh.subtitleStatus || 'مترجم للعربية').slice(0, 80),
          updatedAt: serverTimestamp(),
        });
        mergedAll.set(fresh.seasonNumber, { ...existing, episodes: mergedEpisodes });
        addedEpisodesCount += addedToThisSeason;
      }
    }

    if (addedEpisodesCount === 0 && addedSeasonsCount === 0) {
      return { addedEpisodesCount: 0, addedSeasonsCount: 0 };
    }

    const totalLoaded = Math.min(200, Math.max(1, mergedAll.size));
    const totalEpisodes = Math.min(
      10000,
      Math.max(
        1,
        Array.from(mergedAll.values()).reduce((sum, s) => sum + s.episodes.length, 0)
      )
    );
    const mediaRef = doc(db, 'users', userId, 'library', mediaId);
    batch.update(mediaRef, {
      loadedSeasonsCount: totalLoaded,
      totalSeasons: totalLoaded,
      totalEpisodes,
      hasMoreSeasons: Boolean(hasMoreSeasonsFlag),
      updatedAt: serverTimestamp(),
    });

    await batch.commit();
    return { addedEpisodesCount, addedSeasonsCount };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, mediaPath);
  }
}

export async function updateEpisodeSourceInFirestore(
  userId: string,
  mediaId: string,
  seasonId: string,
  updatedEpisodes: SeasonData['episodes']
): Promise<void> {
  const path = `users/${userId}/library/${mediaId}/seasons/${seasonId}`;
  try {
    const seasonRef = doc(db, 'users', userId, 'library', mediaId, 'seasons', seasonId);
    const normalizedEpisodes = updatedEpisodes.slice(0, 500).map((ep) => ({
      number: Math.round(ep.number),
      title: String(ep.title || `الحلقة ${ep.number}`).slice(0, 200),
      durationSeconds: Math.max(0, Math.round(ep.durationSeconds || 1440)),
      streamUrl: String(ep.streamUrl || '').slice(0, 1200),
      embedUrl: String(ep.embedUrl || '').slice(0, 1200),
      subtitleUrl: String(ep.subtitleUrl || '').slice(0, 1200),
      sourceType: ep.sourceType || 'embed',
      airDate: String(ep.airDate || '').slice(0, 40),
      thumbnail: String(ep.thumbnail || '').slice(0, 1200),
      ...(typeof ep.streamSeason === 'number' ? { streamSeason: Math.round(ep.streamSeason) } : {}),
      ...(typeof ep.streamEpisode === 'number' ? { streamEpisode: Math.round(ep.streamEpisode) } : {}),
      ...(ep.imdbId ? { imdbId: String(ep.imdbId).slice(0, 40) } : {}),
      ...(ep.tmdbId ? { tmdbId: String(ep.tmdbId).slice(0, 40) } : {}),
      ...(typeof ep.isFiller === 'boolean' ? { isFiller: ep.isFiller } : {}),
    }));
    const existingSnap = await getDoc(seasonRef);
    if (!existingSnap.exists()) {
      const seasonNumber = Number(seasonId.replace(/\D+/g, '')) || 1;
      await setDoc(seasonRef, {
        id: seasonId,
        ownerId: userId,
        mediaId,
        seasonNumber: Math.min(200, Math.max(0, seasonNumber)),
        title: `الموسم ${seasonNumber}`,
        episodeCount: Math.min(500, normalizedEpisodes.length),
        subtitleStatus: 'مترجم للعربية',
        episodes: normalizedEpisodes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return;
    }
    await updateDoc(seasonRef, {
      episodes: normalizedEpisodes,
      episodeCount: Math.min(500, normalizedEpisodes.length),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateWatchProgress(
  userId: string,
  mediaId: string,
  seasonNumber: number,
  episodeNumber: number,
  episodeTitle: string,
  positionSeconds: number,
  durationSeconds: number,
  options?: {
    currentItem?: LibraryMedia;
    isFinalEpisode?: boolean;
  }
): Promise<void> {
  const path = `users/${userId}/library/${mediaId}`;
  try {
    const cleanPos = Math.max(
      0,
      Math.round(Number.isFinite(positionSeconds) ? positionSeconds : 0)
    );
    const cleanDur = Math.max(
      0,
      Math.round(Number.isFinite(durationSeconds) ? durationSeconds : 0)
    );
    const currentItem = options?.currentItem;
    const currentStatus = currentItem ? getEffectiveWatchStatus(currentItem) : 'unwatched';
    const nextStatus = currentItem
      ? computeAutoWatchStatus({
          currentStatus,
          mediaType: currentItem.mediaType,
          seasonNumber,
          episodeNumber,
          positionSeconds: cleanPos,
          durationSeconds: cleanDur,
          isFinalEpisode: Boolean(options?.isFinalEpisode),
        })
      : computeAutoWatchStatus({
          currentStatus: 'watching',
          mediaType: 'movie',
          seasonNumber,
          episodeNumber,
          positionSeconds: cleanPos,
          durationSeconds: cleanDur,
          isFinalEpisode: Boolean(options?.isFinalEpisode),
        });

    const payload: Record<string, unknown> = {
      lastWatchedSeason: Math.min(200, Math.max(0, Math.round(seasonNumber))),
      lastWatchedEpisode: Math.min(10000, Math.max(0, Math.round(episodeNumber))),
      lastWatchedEpisodeTitle: (episodeTitle || '').slice(0, 240),
      lastPositionSeconds: cleanPos,
      lastDurationSeconds: cleanDur,
      updatedAt: serverTimestamp(),
    };

    if (!currentItem || nextStatus !== currentItem.watchStatus) {
      payload.watchStatus = nextStatus;
      if (nextStatus === 'completed' && currentStatus !== 'completed') {
        payload.finishedAt = serverTimestamp();
      } else if (nextStatus !== 'completed' && currentItem?.finishedAt) {
        payload.finishedAt = null;
      }
    }

    if (currentItem?.mediaType === 'movie' && cleanDur > 60 && !currentItem.runtimeSeconds) {
      payload.runtimeSeconds = Math.min(5000000, cleanDur);
    }

    const mediaRef = doc(db, 'users', userId, 'library', mediaId);
    await updateDoc(mediaRef, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteLibraryMedia(userId: string, mediaId: string): Promise<void> {
  const path = `users/${userId}/library/${mediaId}`;
  try {
    const seasonsSnap = await getDocs(
      query(
        collection(db, 'users', userId, 'library', mediaId, 'seasons'),
        where('ownerId', '==', userId)
      )
    );
    const batch = writeBatch(db);
    for (const sDoc of seasonsSnap.docs) {
      batch.delete(sDoc.ref);
    }
    batch.delete(doc(db, 'users', userId, 'library', mediaId));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function loadSubtitleAlignmentFirestore(
  userId: string,
  mediaKey: string,
  subHash: string,
  sourceKey: string
): Promise<SubtitleAlignment | null> {
  if (!userId || !mediaKey || !subHash || subHash === 'empty') return null;
  const docId = buildFirestoreAlignmentDocId(mediaKey, subHash, sourceKey);
  const path = `users/${userId}/subtitleAlignments/${docId}`;
  try {
    const snap = await getDoc(doc(db, 'users', userId, 'subtitleAlignments', docId));
    if (!snap.exists()) return null;
    return sanitizeStoredAlignment(snap.data());
  } catch (error) {
    const details = extractFirestoreErrorDetails(error);
    if (details.code === 'permission-denied' || details.code === 'unauthenticated') {
      handleFirestoreError(error, OperationType.GET, path);
    }
    return null;
  }
}

export async function saveSubtitleAlignmentFirestore(
  userId: string,
  mediaKey: string,
  subHash: string,
  sourceKey: string,
  alignment: SubtitleAlignment
): Promise<void> {
  if (!userId || !mediaKey || !subHash || subHash === 'empty') return;
  const sanitized = sanitizeStoredAlignment(alignment);
  if (!sanitized) return;

  const docId = buildFirestoreAlignmentDocId(mediaKey, subHash, sourceKey);
  const storageKey = buildAlignmentStorageKey(mediaKey, subHash, sourceKey).slice(0, 240);
  const cleanMediaKey = mediaKey.slice(0, 160) || 'media';
  const cleanSubHash = (subHash.replace(/[^a-zA-Z0-9_-]/g, '') || 'sub').slice(0, 32);
  const cleanSourceKey = (sourceKey.replace(/[^a-zA-Z0-9_-]/g, '') || 'src').slice(0, 32);
  const path = `users/${userId}/subtitleAlignments/${docId}`;
  const docRef = doc(db, 'users', userId, 'subtitleAlignments', docId);

  try {
    const existing = await getDoc(docRef);
    const boundedAnchors = sanitized.anchors.slice(0, 64).map((a) => ({
      cue: Number(a.cue.toFixed(3)),
      media: Number(a.media.toFixed(3)),
    }));
    const clampedOffset = Math.max(-300, Math.min(300, sanitized.offsetSec));
    const clampedScale = Math.max(0.85, Math.min(1.18, sanitized.scale));
    const clampedConfidence = Math.max(0, Math.min(1, sanitized.confidence));
    const clampedResidual =
      typeof sanitized.residualSec === 'number'
        ? Math.max(0, Math.min(300, sanitized.residualSec))
        : undefined;

    if (!existing.exists()) {
      await setDoc(docRef, {
        id: docId,
        ownerId: userId,
        storageKey,
        mediaKey: cleanMediaKey,
        subHash: cleanSubHash,
        sourceKey: cleanSourceKey,
        offsetSec: clampedOffset,
        scale: clampedScale,
        anchors: boundedAnchors,
        source: sanitized.source,
        confidence: clampedConfidence,
        ...(clampedResidual !== undefined ? { residualSec: clampedResidual } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(docRef, {
        offsetSec: clampedOffset,
        scale: clampedScale,
        anchors: boundedAnchors,
        source: sanitized.source,
        confidence: clampedConfidence,
        ...(clampedResidual !== undefined ? { residualSec: clampedResidual } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}
