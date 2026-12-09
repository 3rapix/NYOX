import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  ArrowLeft,
  ArrowRight,
  Globe,
  Loader2,
  ShieldCheck,
  UserCheck,
  UserPlus,
} from 'lucide-react';
import cinemaBackdrop from '../assets/images/cinema_hero_backdrop_1794744549061.jpg';
import {
  apiFetch,
  getDeviceLabel,
  getOrCreateDeviceId,
  setApiSessionToken,
} from '../lib/apiClient';
import {
  auth,
  createCodedAuthError,
  logSilentActivity,
  loginUserWithEmail,
  mapGoogleAuthError,
  refreshFirebaseUserAndToken,
  registerUserWithEmail,
  resetUserPassword,
  saveAdminPinFirestore,
  signInAdminWithGoogle,
  signInWithGoogle,
  signOutUser,
  verifyAdminGoogleAccess,
} from '../lib/firebase';
import { t, toFriendlyErrorMessage, type AppLang } from '../lib/i18n';

export type AuthTabMode = 'signup' | 'returning' | 'admin';

interface LoginScreenProps {
  lang: AppLang;
  onChangeLang: (lang: AppLang) => void;
  onShowWelcome: () => void;
  initialMode?: AuthTabMode;
  initialNotice?: string;
  pendingGoogleUser?: { user: User; intent: 'user' | 'admin' } | null;
  onClearPendingGoogleUser?: () => void;
  onAuthenticated: (payload: {
    user: User;
    role: 'user' | 'admin';
    sessionToken: string;
  }) => void;
}

interface PendingOtpState {
  challengeId: string;
  username: string;
  requestType: 'signup' | 'new_device';
  expiresAt: number;
  firebaseUser: User;
}

function GoogleGlyph() {
  return (
    <svg className="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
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
  );
}

function mapFirebaseAuthError(
  err: any,
  lang: AppLang,
  mode: 'login' | 'signup' | 'reset'
): string {
  const code = String(err?.code || '');
  if (
    code === 'auth/popup-blocked' ||
    code === 'auth/popup-closed-by-user' ||
    code === 'auth/cancelled-popup-request' ||
    code === 'auth/unauthorized-domain' ||
    code === 'auth/network-request-failed' ||
    code === 'auth/account-exists-with-different-credential' ||
    code === 'auth/user-disabled' ||
    code.startsWith('nyxo/')
  ) {
    return mapGoogleAuthError(err, lang);
  }
  if (code === 'auth/email-already-in-use') {
    return t(lang, 'البريد الإلكتروني ده مسجل قبل كدا.', 'This email is already in use.');
  }
  if (code === 'auth/invalid-email' || code === 'auth/missing-email') {
    return t(lang, 'اكتب بريد إلكتروني صحيح.', 'Enter a valid email address.');
  }
  if (code === 'auth/missing-password') {
    return t(lang, 'اكتب كلمة المرور.', 'Enter your password.');
  }
  if (mode === 'reset' && code === 'auth/user-not-found') {
    return t(
      lang,
      'مفيش حساب مسجل بالبريد الإلكتروني ده.',
      'No account is registered with this email address.'
    );
  }
  if (
    code === 'auth/invalid-credential' ||
    code === 'auth/invalid-login-credentials' ||
    code === 'auth/wrong-password' ||
    code === 'auth/user-not-found'
  ) {
    return t(lang, 'البريد الإلكتروني أو كلمة المرور غلط.', 'Invalid email or password.');
  }
  if (code === 'auth/weak-password') {
    return t(
      lang,
      'كلمة المرور لازم تكون 6 حروف أو أرقام على الأقل.',
      'Password must be at least 6 characters.'
    );
  }
  if (code === 'auth/requires-recent-login') {
    return t(
      lang,
      'سجّل الدخول مرة أخرى لإتمام الإجراء.',
      'Please sign in again to complete this action.'
    );
  }
  if (code === 'auth/operation-not-allowed') {
    if (mode === 'login') {
      return t(
        lang,
        'تسجيل الدخول متوقف دلوقتي، جرّب تاني بعد شوية.',
        'Sign in is currently unavailable. Please try again later.'
      );
    }
    if (mode === 'reset') {
      return t(
        lang,
        'استعادة كلمة المرور غير متاحة دلوقتي، جرّب تاني بعد شوية.',
        'Password reset is currently unavailable right now. Try again later.'
      );
    }
    return t(
      lang,
      'التسجيل متوقف دلوقتي، جرّب تاني بعد شوية.',
      'Sign up is currently unavailable. Please try again later.'
    );
  }
  if (code === 'auth/too-many-requests') {
    return t(lang, 'محاولات كتير، استنى شوية وجرّب تاني.', 'Too many attempts. Wait a moment and try again.');
  }
  return toFriendlyErrorMessage(
    err,
    lang,
    'حصلت مشكلة، جرّب تاني.',
    'Something went wrong, please try again.'
  );
}

export function LoginScreen({
  lang,
  onChangeLang,
  onShowWelcome,
  initialMode = 'returning',
  initialNotice = '',
  pendingGoogleUser = null,
  onClearPendingGoogleUser,
  onAuthenticated,
}: LoginScreenProps) {
  const [mode, setMode] = useState<AuthTabMode>(initialMode);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError] = useState(initialNotice);
  const [resetFeedback, setResetFeedback] = useState('');

  // 90-second single-use OTP step
  const [pendingOtp, setPendingOtp] = useState<PendingOtpState | null>(null);
  const [otpCode, setOtpCode] = useState('');
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [otpResentNotice, setOtpResentNotice] = useState('');

  // Admin Google + PIN step
  const [adminUser, setAdminUser] = useState<User | null>(null);
  const [adminPinStep, setAdminPinStep] = useState<'google' | 'verify' | 'setup'>('google');
  const [adminPin, setAdminPin] = useState('');
  const [adminPinConfirm, setAdminPinConfirm] = useState('');

  useEffect(() => {
    setError(initialNotice ? toFriendlyErrorMessage(initialNotice, lang) : '');
  }, [initialNotice, lang]);

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  const handleSwitchLanguage = (nextLang: AppLang) => {
    setError('');
    setResetFeedback('');
    setOtpResentNotice('');
    onChangeLang(nextLang);
  };

  useEffect(() => {
    const cur = auth.currentUser;
    if (
      initialMode === 'admin' &&
      !pendingGoogleUser &&
      cur &&
      cur.emailVerified &&
      cur.providerData?.some((p) => p.providerId === 'google.com')
    ) {
      setMode('admin');
      setAdminUser(cur);
      void checkAdminPinStatus(cur);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!pendingOtp) {
      setSecondsLeft(0);
      return;
    }
    const updateTick = () => {
      const rem = Math.max(0, Math.ceil((pendingOtp.expiresAt - Date.now()) / 1000));
      setSecondsLeft(rem);
    };
    updateTick();
    const timer = window.setInterval(updateTick, 500);
    return () => window.clearInterval(timer);
  }, [pendingOtp]);

  const checkAdminPinStatus = async (user: User) => {
    setLoading(true);
    setError('');
    try {
      const verified = await verifyAdminGoogleAccess(user);
      setAdminUser(verified.user);
      setAdminPinStep(verified.pinConfigured ? 'verify' : 'setup');
    } catch (err) {
      setError(mapGoogleAuthError(err, lang));
      setAdminUser(null);
      setAdminPinStep('google');
    } finally {
      setLoading(false);
    }
  };

  const completeUserGoogleSignIn = async (fbUser: User) => {
    const deviceId = getOrCreateDeviceId();
    const deviceLabel = getDeviceLabel();
    const { user: freshUser, idToken } = await refreshFirebaseUserAndToken(fbUser);
    const displayUser = (
      freshUser.displayName ||
      freshUser.email?.split('@')[0] ||
      'user'
    ).trim();

    const res = await apiFetch('/api/auth/login-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idToken,
        username: displayUser,
        deviceId,
        deviceLabel,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data?.isAdminAccount) {
        setMode('admin');
        setAdminUser(freshUser);
        await checkAdminPinStatus(freshUser);
        return;
      }
      if (data?.banned) {
        await signOutUser().catch(() => {});
        throw createCodedAuthError(
          'nyxo/account-banned',
          'This account has been suspended and is not allowed to sign in.'
        );
      }
      throw new Error(data?.error || '');
    }

    if (data.requiresOtp) {
      if (data.requestType === 'new_device') {
        void logSilentActivity({
          uid: freshUser.uid,
          username: displayUser,
          eventType: 'new_device_attempt',
          summary: `Blocked login from unrecognized device (${deviceLabel})`,
          deviceId,
          deviceLabel,
        });
      }
      setOtpCode('');
      setOtpResentNotice('');
      setPendingOtp({
        challengeId: data.challengeId,
        username: data.username || displayUser,
        requestType: data.requestType === 'new_device' ? 'new_device' : 'signup',
        expiresAt: Number(data.expiresAt) || Date.now() + 90_000,
        firebaseUser: freshUser,
      });
      return;
    }

    if (data.sessionToken) {
      setApiSessionToken(data.sessionToken);
      onAuthenticated({
        user: freshUser,
        role: 'user',
        sessionToken: data.sessionToken,
      });
      return;
    }

    throw createCodedAuthError(
      'nyxo/account-not-allowed',
      'Could not establish session for this account.'
    );
  };

  useEffect(() => {
    if (!pendingGoogleUser) return;
    let cancelled = false;
    setGoogleLoading(true);
    setError('');
    setResetFeedback('');

    const run = async () => {
      try {
        if (pendingGoogleUser.intent === 'admin') {
          setMode('admin');
          const verified = await verifyAdminGoogleAccess(pendingGoogleUser.user);
          if (cancelled) return;
          setAdminUser(verified.user);
          setAdminPinStep(verified.pinConfigured ? 'verify' : 'setup');
        } else {
          await completeUserGoogleSignIn(pendingGoogleUser.user);
        }
      } catch (err) {
        if (!cancelled) {
          setError(mapGoogleAuthError(err, lang));
          if (pendingGoogleUser.intent === 'admin') {
            setAdminUser(null);
            setAdminPinStep('google');
          }
        }
      } finally {
        if (!cancelled) {
          setGoogleLoading(false);
          onClearPendingGoogleUser?.();
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingGoogleUser]);

  const handleSignupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUser = username.trim().replace(/\s+/g, ' ');
    const cleanEmail = email.trim().toLowerCase();
    if (cleanUser.length < 3) {
      setError(
        t(lang, 'اسم المستخدم لازم يكون 3 حروف على الأقل.', 'Username must be at least 3 characters.')
      );
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError(t(lang, 'اكتب بريد إلكتروني صحيح.', 'Enter a valid email address.'));
      return;
    }
    if (password.length < 6) {
      setError(
        t(lang, 'كلمة المرور لازم تكون 6 حروف أو أرقام على الأقل.', 'Password must be at least 6 characters.')
      );
      return;
    }

    setLoading(true);
    setError('');
    setResetFeedback('');
    try {
      const deviceId = getOrCreateDeviceId();
      const deviceLabel = getDeviceLabel();
      const fbUser = await registerUserWithEmail(
        cleanUser,
        cleanEmail,
        password,
        deviceId,
        deviceLabel
      );
      const idToken = await fbUser.getIdToken();

      const res = await apiFetch('/api/auth/register-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken,
          username: cleanUser,
          deviceId,
          deviceLabel,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || '');
      }

      void logSilentActivity({
        uid: fbUser.uid,
        username: cleanUser,
        eventType: 'signup_otp',
        summary: `Signup OTP requested (${deviceLabel})`,
        deviceId,
        deviceLabel,
      });

      setOtpCode('');
      setOtpResentNotice('');
      setPendingOtp({
        challengeId: data.challengeId,
        username: data.username || cleanUser,
        requestType: 'signup',
        expiresAt: Number(data.expiresAt) || Date.now() + 90_000,
        firebaseUser: fbUser,
      });
    } catch (err) {
      setError(mapFirebaseAuthError(err, lang, 'signup'));
    } finally {
      setLoading(false);
    }
  };

  const handleReturningLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError(t(lang, 'اكتب بريد إلكتروني صحيح.', 'Enter a valid email address.'));
      setResetFeedback('');
      return;
    }
    if (!password) {
      setError(t(lang, 'اكتب كلمة المرور.', 'Enter your password.'));
      setResetFeedback('');
      return;
    }

    setLoading(true);
    setError('');
    setResetFeedback('');
    try {
      const deviceId = getOrCreateDeviceId();
      const deviceLabel = getDeviceLabel();
      const fbUser = await loginUserWithEmail(cleanEmail, password, deviceId, deviceLabel);
      const { user: freshUser, idToken } = await refreshFirebaseUserAndToken(fbUser);
      const displayUser = (freshUser.displayName || cleanEmail.split('@')[0] || 'user').trim();

      const res = await apiFetch('/api/auth/login-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken,
          username: displayUser,
          deviceId,
          deviceLabel,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.isAdminAccount) {
          await signOutUser().catch(() => {});
          setMode('admin');
        }
        throw new Error(data?.error || '');
      }

      if (data.requiresOtp) {
        if (data.requestType === 'new_device') {
          void logSilentActivity({
            uid: freshUser.uid,
            username: displayUser,
            eventType: 'new_device_attempt',
            summary: `Blocked login from unrecognized device (${deviceLabel})`,
            deviceId,
            deviceLabel,
          });
        }
        setOtpCode('');
        setOtpResentNotice('');
        setPendingOtp({
          challengeId: data.challengeId,
          username: data.username || displayUser,
          requestType: data.requestType === 'new_device' ? 'new_device' : 'signup',
          expiresAt: Number(data.expiresAt) || Date.now() + 90_000,
          firebaseUser: freshUser,
        });
        return;
      }

      if (data.sessionToken) {
        setApiSessionToken(data.sessionToken);
        onAuthenticated({
          user: freshUser,
          role: 'user',
          sessionToken: data.sessionToken,
        });
      }
    } catch (err) {
      setError(mapFirebaseAuthError(err, lang, 'login'));
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPassword = async () => {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) {
      setError(
        t(
          lang,
          'اكتب بريدك الإلكتروني أولاً عشان نبعتلك رابط إعادة التعيين.',
          'Enter your email address first to receive a reset link.'
        )
      );
      setResetFeedback('');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setError(t(lang, 'اكتب بريد إلكتروني صحيح.', 'Enter a valid email address.'));
      setResetFeedback('');
      return;
    }
    setLoading(true);
    setError('');
    setResetFeedback('');
    try {
      await resetUserPassword(cleanEmail);
      setResetFeedback(
        t(
          lang,
          'بعتنالك رابط إعادة تعيين كلمة المرور على إيميلك.',
          'Password reset link sent to your email.'
        )
      );
    } catch (err) {
      setError(mapFirebaseAuthError(err, lang, 'reset'));
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingOtp) return;
    const cleanCode = otpCode.replace(/\D/g, '').slice(0, 6);
    if (cleanCode.length !== 6) {
      setError(
        t(
          lang,
          'أدخل كود التحقق المكوّن من 6 أرقام.',
          'Enter the 6-digit verification code.'
        )
      );
      return;
    }

    setLoading(true);
    setError('');
    setOtpResentNotice('');
    try {
      const { user: freshUser, idToken } = await refreshFirebaseUserAndToken(pendingOtp.firebaseUser);
      const deviceId = getOrCreateDeviceId();
      const deviceLabel = getDeviceLabel();

      const res = await apiFetch('/api/auth/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken,
          challengeId: pendingOtp.challengeId,
          code: cleanCode,
          deviceId,
          deviceLabel,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || '');
      }

      setApiSessionToken(data.sessionToken);
      setPendingOtp(null);
      onAuthenticated({
        user: freshUser,
        role: 'user',
        sessionToken: data.sessionToken,
      });
    } catch (err) {
      setError(
        toFriendlyErrorMessage(
          err,
          lang,
          'الكود غلط أو خلص وقته.',
          'Invalid or expired code.'
        )
      );
    } finally {
      setLoading(false);
    }
  };

  const handleResendOtp = async () => {
    if (!pendingOtp || secondsLeft > 0) return;
    setLoading(true);
    setError('');
    setOtpResentNotice('');
    try {
      const idToken = await pendingOtp.firebaseUser.getIdToken(true);
      const deviceId = getOrCreateDeviceId();
      const deviceLabel = getDeviceLabel();
      const res = await apiFetch('/api/auth/otp/resend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken, deviceId, deviceLabel }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || '');
      }
      setOtpCode('');
      setOtpResentNotice(t(lang, 'تم إرسال كود جديد', 'New code sent'));
      setPendingOtp({
        ...pendingOtp,
        challengeId: data.challengeId,
        expiresAt: Number(data.expiresAt) || Date.now() + 90_000,
      });
    } catch (err) {
      setError(
        toFriendlyErrorMessage(err, lang, 'جرّب تطلب كود تاني بعد شوية.', 'Could not resend code.')
      );
    } finally {
      setLoading(false);
    }
  };

  const handleUserGoogleLogin = async () => {
    if (loading || googleLoading) return;
    setGoogleLoading(true);
    setError('');
    setResetFeedback('');
    let safetyTimer: number | null = null;
    try {
      const result = await signInWithGoogle();
      if (result.redirected) {
        safetyTimer = window.setTimeout(() => setGoogleLoading(false), 10_000);
        return;
      }
      await completeUserGoogleSignIn(result.user);
      setGoogleLoading(false);
    } catch (err) {
      if (safetyTimer !== null) window.clearTimeout(safetyTimer);
      setError(mapGoogleAuthError(err, lang));
      setGoogleLoading(false);
    }
  };

  const handleAdminGoogleLogin = async () => {
    if (loading || googleLoading) return;
    setGoogleLoading(true);
    setError('');
    let safetyTimer: number | null = null;
    try {
      const result = await signInAdminWithGoogle();
      if (result.redirected) {
        safetyTimer = window.setTimeout(() => setGoogleLoading(false), 10_000);
        return;
      }
      setAdminUser(result.user);
      setAdminPinStep(result.pinConfigured ? 'verify' : 'setup');
      setGoogleLoading(false);
    } catch (err) {
      if (safetyTimer !== null) window.clearTimeout(safetyTimer);
      setError(mapGoogleAuthError(err, lang));
      setGoogleLoading(false);
    }
  };

  const handleAdminSetupPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminUser) return;
    if (adminPin.trim().length < 4) {
      setError(t(lang, 'الـ PIN لازم يكون 4 حروف أو أرقام على الأقل.', 'PIN must be at least 4 characters.'));
      return;
    }
    if (adminPin.trim() !== adminPinConfirm.trim()) {
      setError(t(lang, 'الـ PIN مش متطابق.', 'PIN does not match.'));
      return;
    }

    setLoading(true);
    setError('');
    try {
      const { user: freshAdmin, idToken } = await refreshFirebaseUserAndToken(adminUser);
      const deviceId = getOrCreateDeviceId();
      const deviceLabel = getDeviceLabel();
      const res = await apiFetch('/api/admin/setup-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken,
          pin: adminPin.trim(),
          deviceId,
          deviceLabel,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || '');
      }
      if (data.pinHash && data.pinSalt) {
        await saveAdminPinFirestore(freshAdmin.uid, data.pinHash, data.pinSalt).catch(() => {});
      }
      setApiSessionToken(data.sessionToken);
      onAuthenticated({
        user: freshAdmin,
        role: 'admin',
        sessionToken: data.sessionToken,
      });
    } catch (err) {
      setError(
        toFriendlyErrorMessage(err, lang, 'حصلت مشكلة، جرّب تاني.', 'Failed to save PIN.')
      );
    } finally {
      setLoading(false);
    }
  };

  const handleAdminVerifyPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminUser) return;
    if (!adminPin.trim()) {
      setError(t(lang, 'اكتب رقم الـ PIN.', 'Enter PIN.'));
      return;
    }

    setLoading(true);
    setError('');
    try {
      const { user: freshAdmin, idToken } = await refreshFirebaseUserAndToken(adminUser);
      const deviceId = getOrCreateDeviceId();
      const deviceLabel = getDeviceLabel();
      const res = await apiFetch('/api/admin/verify-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idToken,
          pin: adminPin.trim(),
          deviceId,
          deviceLabel,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.needsSetup) {
          setAdminPinStep('setup');
        }
        throw new Error(data?.error || '');
      }
      setApiSessionToken(data.sessionToken);
      onAuthenticated({
        user: freshAdmin,
        role: 'admin',
        sessionToken: data.sessionToken,
      });
    } catch (err) {
      setError(
        toFriendlyErrorMessage(err, lang, 'رقم الـ PIN غلط.', 'Incorrect PIN.')
      );
    } finally {
      setLoading(false);
    }
  };

  const tabs: Array<{ id: AuthTabMode; label: string; icon: typeof UserCheck }> = [
    {
      id: 'signup',
      label: t(lang, 'إنشاء حساب', 'Create account'),
      icon: UserPlus,
    },
    {
      id: 'returning',
      label: t(lang, 'تسجيل الدخول', 'Sign in'),
      icon: UserCheck,
    },
    {
      id: 'admin',
      label: t(lang, 'الإدارة', 'Admin'),
      icon: ShieldCheck,
    },
  ];

  return (
    <div className="relative flex min-h-dvh flex-col justify-between gap-6 overflow-x-clip bg-black px-[max(1rem,env(safe-area-inset-left))] pt-[max(1rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))] text-white sm:px-6">
      {/* Subtle Pure Monochrome Backdrop */}
      <div className="pointer-events-none absolute inset-0">
        <img
          src={cinemaBackdrop}
          alt=""
          className="h-full w-full object-cover opacity-20 grayscale"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-black via-black/90 to-black/75" />
      </div>

      {/* Top Controls */}
      <div className="relative z-20 mx-auto flex w-full max-w-4xl items-center justify-between gap-3">
        <button
          type="button"
          onClick={onShowWelcome}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-white/15 bg-black/80 px-3.5 py-2 text-xs font-semibold text-neutral-300 backdrop-blur-md transition hover:border-white/35 hover:text-white"
        >
          {lang === 'ar' ? <ArrowRight className="h-3.5 w-3.5" /> : <ArrowLeft className="h-3.5 w-3.5" />}
          <span>{t(lang, 'رجوع', 'Back')}</span>
        </button>

        <div className="inline-flex items-center gap-1 rounded-[var(--nyxo-radius-control)] border border-white/15 bg-black/85 p-1 backdrop-blur-md">
          <Globe className="mx-1.5 h-3.5 w-3.5 text-neutral-400" />
          <button
            type="button"
            onClick={() => handleSwitchLanguage('ar')}
            className={`min-h-[36px] rounded-[7px] px-3 py-1 text-xs font-bold transition ${
              lang === 'ar' ? 'bg-white text-black' : 'text-neutral-400 hover:text-white'
            }`}
          >
            عربي
          </button>
          <button
            type="button"
            onClick={() => handleSwitchLanguage('en')}
            className={`min-h-[36px] rounded-[7px] px-3 py-1 text-xs font-bold transition ${
              lang === 'en' ? 'bg-white text-black' : 'text-neutral-400 hover:text-white'
            }`}
          >
            English
          </button>
        </div>
      </div>

      {/* Main Auth Card */}
      <div className="relative z-10 mx-auto my-auto w-full max-w-lg rounded-[var(--nyxo-radius-card)] border border-white/20 bg-[#0a0a0a]/95 p-5 shadow-[0_24px_64px_rgba(0,0,0,0.85)] backdrop-blur-xl sm:p-9">
        <div className="flex flex-col items-center text-center">
          <img
            src="/assets/aistudio/NYXO-removebg-preview_14e39015.png"
            alt="NYXO"
            className="h-10 w-auto object-contain brightness-0 invert"
          />

          {/* 3-Option Gateway Tabs */}
          {!pendingOtp && (
            <div className="mt-6 grid w-full grid-cols-1 gap-2 sm:grid-cols-3">
              {tabs.map((tab) => {
                const Icon = tab.icon;
                const active = mode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      setMode(tab.id);
                      setError('');
                      setResetFeedback('');
                    }}
                    className={`nyxo-ease flex min-h-[48px] items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] border px-3 py-2.5 text-xs font-bold transition duration-150 ${
                      active
                        ? 'border-white bg-white text-black shadow-md'
                        : 'border-white/15 bg-black text-neutral-400 hover:border-white/35 hover:text-white'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="leading-snug">{tab.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* OTP Verification Step */}
          {pendingOtp ? (
            <form noValidate onSubmit={handleVerifyOtp} className="mt-6 w-full space-y-4 text-start">
              <div className="space-y-1.5 border-b border-white/10 pb-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-white">
                    {t(lang, 'كود التحقق', 'Verification Code')}
                  </span>
                  <span
                    dir="ltr"
                    className={`font-mono-tabular text-sm font-black ${
                      secondsLeft <= 15 ? 'text-red-400' : 'text-white'
                    }`}
                  >
                    {secondsLeft > 0 ? `${secondsLeft}s` : t(lang, 'انتهى', 'Expired')}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-neutral-300">
                  {t(
                    lang,
                    'تم إرسال الكود إلى تيليجرام الإدارة، وتنتهي صلاحيته خلال 90 ثانية.',
                    "The code was sent to the administrator's Telegram and expires in 90 seconds."
                  )}
                </p>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-semibold text-neutral-300">
                  {t(lang, 'اكتب الكود', 'Code')}
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  dir="ltr"
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => {
                    setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                    if (error) setError('');
                  }}
                  className="min-h-[48px] w-full rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-4 text-center font-mono-tabular text-2xl font-black tracking-[0.45em] text-white focus:border-white focus:outline-none"
                  autoFocus
                />
              </div>

              <div className="flex flex-col gap-2 sm:flex-row">
                <button
                  type="submit"
                  disabled={loading || secondsLeft === 0}
                  className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-white px-5 py-2.5 text-sm font-bold text-black transition hover:bg-neutral-200 disabled:opacity-50"
                >
                  {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                  <span>{t(lang, 'دخول', 'Verify')}</span>
                </button>

                <button
                  type="button"
                  disabled={loading || secondsLeft > 0}
                  onClick={handleResendOtp}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-4 py-2.5 text-xs font-semibold text-white transition hover:border-white/40 disabled:opacity-50 whitespace-nowrap"
                >
                  {secondsLeft > 0
                    ? `${t(lang, 'كود جديد', 'New Code')} (${secondsLeft}s)`
                    : t(lang, 'كود جديد', 'New Code')}
                </button>
              </div>

              {otpResentNotice && (
                <div className="w-full rounded-[var(--nyxo-radius-control)] border border-white/25 bg-black px-3.5 py-2 text-center text-xs text-white">
                  {otpResentNotice}
                </div>
              )}

              <button
                type="button"
                onClick={async () => {
                  setPendingOtp(null);
                  setOtpCode('');
                  setOtpResentNotice('');
                  setError('');
                  await signOutUser().catch(() => {});
                }}
                className="min-h-[44px] w-full pt-1 text-center text-xs text-neutral-400 underline-offset-4 hover:text-white hover:underline"
              >
                {t(lang, 'رجوع', 'Back')}
              </button>
            </form>
          ) : mode === 'admin' ? (
            /* Option 3: Admin Only Gateway (Google + PIN) */
            <div className="mt-6 w-full space-y-4 text-start">
              {adminPinStep === 'google' ? (
                <button
                  type="button"
                  onClick={() => {
                    void handleAdminGoogleLogin();
                  }}
                  disabled={loading || googleLoading}
                  aria-busy={googleLoading}
                  className="nyxo-ease flex min-h-[46px] w-full items-center justify-center gap-2.5 rounded-[var(--nyxo-radius-control)] bg-white px-6 py-3 text-sm font-bold text-black transition hover:bg-neutral-200 disabled:cursor-wait disabled:opacity-60"
                >
                  {googleLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <GoogleGlyph />}
                  <span>
                    {googleLoading
                      ? t(lang, 'جاري الاتصال بحساب Google...', 'Signing in with Google...')
                      : t(lang, 'تسجيل الدخول بحساب Google', 'Sign in with Google')}
                  </span>
                </button>
              ) : adminPinStep === 'setup' ? (
                <form noValidate onSubmit={handleAdminSetupPin} className="space-y-4">
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-neutral-300">
                      {t(lang, 'رقم الـ PIN الجديد', 'New PIN')}
                    </label>
                    <input
                      type="password"
                      dir="ltr"
                      value={adminPin}
                      onChange={(e) => setAdminPin(e.target.value)}
                      className="min-h-[44px] w-full rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-4 text-sm text-white focus:border-white focus:outline-none"
                      autoFocus
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-neutral-300">
                      {t(lang, 'تأكيد الـ PIN', 'Confirm PIN')}
                    </label>
                    <input
                      type="password"
                      dir="ltr"
                      value={adminPinConfirm}
                      onChange={(e) => setAdminPinConfirm(e.target.value)}
                      className="min-h-[44px] w-full rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-4 text-sm text-white focus:border-white focus:outline-none"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={loading}
                    className="flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-white px-6 py-2.5 text-sm font-bold text-black transition hover:bg-neutral-200 disabled:opacity-60"
                  >
                    {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                    <span>{t(lang, 'تسجيل الدخول', 'Sign In')}</span>
                  </button>
                </form>
              ) : (
                <form noValidate onSubmit={handleAdminVerifyPin} className="space-y-4">
                  <div>
                    <label className="mb-1.5 block text-xs font-semibold text-neutral-300">
                      {t(lang, 'رقم الـ PIN', 'PIN')}
                    </label>
                    <input
                      type="password"
                      dir="ltr"
                      value={adminPin}
                      onChange={(e) => setAdminPin(e.target.value)}
                      className="min-h-[46px] w-full rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-4 text-center font-mono-tabular text-lg tracking-widest text-white focus:border-white focus:outline-none"
                      autoFocus
                    />
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={loading}
                      className="flex min-h-[46px] flex-1 items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-white px-6 py-2.5 text-sm font-bold text-black transition hover:bg-neutral-200 disabled:opacity-60"
                    >
                      {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                      <span>{t(lang, 'تسجيل الدخول', 'Sign In')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        setAdminUser(null);
                        setAdminPin('');
                        setAdminPinStep('google');
                        await signOutUser().catch(() => {});
                      }}
                      className="min-h-[46px] rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-3.5 text-xs text-neutral-300 hover:border-white/40 hover:text-white"
                    >
                      {t(lang, 'تغيير', 'Switch')}
                    </button>
                  </div>
                </form>
              )}
            </div>
          ) : (
            /* Option 1 & Option 2: Email + Password (+ Display Username on Signup) */
            <form
              noValidate
              onSubmit={mode === 'signup' ? handleSignupSubmit : handleReturningLoginSubmit}
              className="mt-6 w-full space-y-4 text-start"
            >
              {mode === 'signup' && (
                <div>
                  <label className="mb-1.5 block text-xs font-semibold text-neutral-300">
                    {t(lang, 'اسم المستخدم', 'Username')}
                  </label>
                  <input
                    type="text"
                    autoComplete="nickname"
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value);
                      if (error) setError('');
                    }}
                    className="min-h-[44px] w-full rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-4 text-sm text-white focus:border-white focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="mb-1.5 block text-xs font-semibold text-neutral-300">
                  {t(lang, 'البريد الإلكتروني', 'Email')}
                </label>
                <input
                  type="email"
                  dir="ltr"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError('');
                    if (resetFeedback) setResetFeedback('');
                  }}
                  className="min-h-[44px] w-full rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-4 text-sm text-white focus:border-white focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-semibold text-neutral-300">
                  {t(lang, 'كلمة المرور', 'Password')}
                </label>
                <input
                  type="password"
                  autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError('');
                  }}
                  className="min-h-[44px] w-full rounded-[var(--nyxo-radius-control)] border border-white/20 bg-black px-4 text-sm text-white focus:border-white focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={loading || googleLoading}
                className="nyxo-ease flex min-h-[46px] w-full items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-white px-6 py-3 text-sm font-bold text-black transition duration-200 hover:bg-neutral-200 disabled:opacity-60"
              >
                {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>
                  {mode === 'signup'
                    ? t(lang, 'إنشاء حساب', 'Create account')
                    : t(lang, 'تسجيل الدخول', 'Sign in')}
                </span>
              </button>

              <div className="relative flex items-center py-1">
                <div className="h-px flex-1 bg-white/15" />
                <span className="px-3 text-[11px] font-semibold text-neutral-400">
                  {t(lang, 'أو', 'or')}
                </span>
                <div className="h-px flex-1 bg-white/15" />
              </div>

              <button
                type="button"
                onClick={() => {
                  void handleUserGoogleLogin();
                }}
                disabled={loading || googleLoading}
                aria-busy={googleLoading}
                className="nyxo-ease flex min-h-[46px] w-full items-center justify-center gap-2.5 rounded-[var(--nyxo-radius-control)] border border-white/25 bg-black px-6 py-3 text-sm font-bold text-white transition duration-200 hover:border-white/50 hover:bg-neutral-900 disabled:cursor-wait disabled:opacity-60"
              >
                {googleLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <GoogleGlyph />}
                <span>
                  {googleLoading
                    ? t(lang, 'جاري الاتصال بحساب Google...', 'Signing in with Google...')
                    : t(lang, 'تسجيل الدخول بحساب Google', 'Sign in with Google')}
                </span>
              </button>

              {mode === 'returning' && (
                <button
                  type="button"
                  disabled={loading || googleLoading}
                  onClick={handleForgotPassword}
                  className="min-h-[44px] w-full pt-1 text-center text-xs text-neutral-400 underline-offset-4 hover:text-white hover:underline disabled:opacity-50"
                >
                  {t(lang, 'نسيت كلمة المرور؟', 'Forgot password?')}
                </button>
              )}
            </form>
          )}

          {resetFeedback && (
            <div className="mt-4 w-full rounded-[var(--nyxo-radius-control)] border border-white/25 bg-black px-4 py-2.5 text-xs text-white">
              {resetFeedback}
            </div>
          )}

          {error && (
            <div className="mt-4 w-full rounded-[var(--nyxo-radius-control)] border border-white/25 bg-black px-4 py-2.5 text-xs text-white">
              {error}
            </div>
          )}
        </div>
      </div>

      <div aria-hidden="true" className="h-2" />
    </div>
  );
}
