import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Ban,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  Film,
  KeyRound,
  Laptop,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/apiClient';
import {
  adminDeleteUserFirestore,
  adminSyncUserApproval,
  auth,
  deletePendingOtpAdmin,
  fetchAllUsersAdmin,
  fetchPendingOtpsAdmin,
  fetchUserLibraryAdmin,
  subscribeActivityLogsAdmin,
  type ActivityLogRecord,
  type PendingOtpRecord,
  type UserProfileRecord,
} from '../lib/firebase';
import { mediaTypeLabelTranslated, t, toFriendlyErrorMessage, type AppLang } from '../lib/i18n';
import type { LibraryMedia } from '../types/media';

interface PendingOtpItem {
  challengeId: string;
  jti?: string;
  uid: string;
  username: string;
  requestType: 'signup' | 'new_device';
  deviceId: string;
  deviceLabel: string;
  ip: string;
  code: string;
  attemptsLeft: number;
  createdAt: number;
  expiresAt: number;
}

interface ServerUserItem {
  uid: string;
  username: string;
  role: 'user' | 'admin';
  status: 'pending' | 'approved' | 'banned';
  trustedDevices: Array<{
    deviceId: string;
    label: string;
    approvedAt: number;
    lastSeenAt: number;
  }>;
  lastDeviceId?: string;
  lastDeviceLabel?: string;
  lastSeenAt?: number;
  currentWatchingTitle?: string;
  currentWatchingMeta?: string;
  currentWatchingAt?: number;
}

interface ServerActivityItem {
  id: string;
  uid: string;
  username: string;
  eventType: string;
  summary: string;
  detail?: string;
  deviceLabel?: string;
  ip?: string;
  createdAt: number;
}

interface AdminPanelProps {
  lang: AppLang;
  onPendingOtpCountChange?: (count: number) => void;
  onCloseToLibrary: () => void;
}

interface MergedUserItem {
  uid: string;
  username: string;
  role: 'user' | 'admin';
  status: 'pending' | 'approved' | 'banned';
  trustedDevices: ServerUserItem['trustedDevices'];
  currentWatchingTitle?: string;
  currentWatchingMeta?: string;
  lastSeenAt?: number;
}

type PendingAdminConfirm =
  | {
      kind: 'revoke_device';
      user: MergedUserItem;
      deviceId: string;
      deviceLabel: string;
    }
  | {
      kind: 'ban_user' | 'unban_user' | 'delete_user';
      user: MergedUserItem;
    };

type AdminTab = 'otp' | 'users' | 'logs';

export function AdminPanel({
  lang,
  onPendingOtpCountChange,
  onCloseToLibrary,
}: AdminPanelProps) {
  const [activeTab, setActiveTab] = useState<AdminTab>('otp');
  const [pendingOtps, setPendingOtps] = useState<PendingOtpItem[]>([]);
  const [serverUsers, setServerUsers] = useState<ServerUserItem[]>([]);
  const [firestoreUsers, setFirestoreUsers] = useState<UserProfileRecord[]>([]);
  const [serverLogs, setServerLogs] = useState<ServerActivityItem[]>([]);
  const [firestoreLogs, setFirestoreLogs] = useState<ActivityLogRecord[]>([]);
  const [telegramConfigured, setTelegramConfigured] = useState(false);
  const [telegramChatMasked, setTelegramChatMasked] = useState('');
  const [showTgEditor, setShowTgEditor] = useState(false);
  const [tgBotToken, setTgBotToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [tgFeedback, setTgFeedback] = useState('');
  const [tgBusy, setTgBusy] = useState(false);
  const [pinEnvConfigured, setPinEnvConfigured] = useState(false);
  const [sessionSecretWarning, setSessionSecretWarning] = useState(false);
  const [exportAvailable, setExportAvailable] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [nowMs, setNowMs] = useState(Date.now());
  const [copiedId, setCopiedId] = useState<string>('');
  const [actionBusyId, setActionBusyId] = useState<string>('');
  const [logFilter, setLogFilter] = useState<'all' | 'errors' | 'security' | 'watching'>('all');
  const [confirmAction, setConfirmAction] = useState<PendingAdminConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [adminNotice, setAdminNotice] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  const [inspectingUser, setInspectingUser] = useState<{
    uid: string;
    username: string;
    items: LibraryMedia[];
    loading: boolean;
  } | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      const [apiRes, fsUsers, fsOtps] = await Promise.all([
        apiFetch('/api/admin/overview').then((r) => (r.ok ? r.json() : null)),
        fetchAllUsersAdmin().catch(() => [] as UserProfileRecord[]),
        fetchPendingOtpsAdmin().catch(() => [] as PendingOtpRecord[]),
      ]);
      const now = Date.now();
      const srvOtps: PendingOtpItem[] =
        apiRes && Array.isArray(apiRes.pendingOtps) ? apiRes.pendingOtps : [];
      const srvUsersList: ServerUserItem[] =
        apiRes && Array.isArray(apiRes.users) ? apiRes.users : [];

      const byUidMap = new Map<string, PendingOtpItem>();
      for (const item of srvOtps) {
        if (item.expiresAt > now) {
          byUidMap.set(item.uid, item);
        }
      }
      for (const fOtp of fsOtps) {
        if (!fOtp.expiresAtMs || fOtp.expiresAtMs <= now) {
          void deletePendingOtpAdmin(fOtp.id);
          continue;
        }
        const alreadyApprovedDevice = srvUsersList.some(
          (u) =>
            u.uid === fOtp.uid &&
            u.status === 'approved' &&
            u.trustedDevices.some((d) => d.deviceId === fOtp.deviceId)
        );
        if (alreadyApprovedDevice) {
          void deletePendingOtpAdmin(fOtp.id);
          continue;
        }
        const existing = byUidMap.get(fOtp.uid);
        if (!existing || fOtp.expiresAtMs > existing.expiresAt) {
          byUidMap.set(fOtp.uid, {
            challengeId: existing?.challengeId || fOtp.id,
            jti: fOtp.id,
            uid: fOtp.uid,
            username: fOtp.username,
            requestType: fOtp.requestType,
            deviceId: fOtp.deviceId,
            deviceLabel: fOtp.deviceLabel,
            ip: fOtp.ip || 'unknown',
            code: fOtp.code,
            attemptsLeft: existing?.attemptsLeft ?? 3,
            createdAt: fOtp.expiresAtMs - 90_000,
            expiresAt: fOtp.expiresAtMs,
          });
        }
      }
      const mergedOtps = Array.from(byUidMap.values()).sort(
        (a, b) => b.expiresAt - a.expiresAt
      );
      setPendingOtps(mergedOtps);
      onPendingOtpCountChange?.(mergedOtps.length);

      if (apiRes) {
        setServerUsers(srvUsersList);
        setServerLogs(Array.isArray(apiRes.activity) ? apiRes.activity : []);
        setTelegramConfigured(Boolean(apiRes.telegramConfigured));
        setTelegramChatMasked(typeof apiRes.telegramChatIdMasked === 'string' ? apiRes.telegramChatIdMasked : '');
        setPinEnvConfigured(Boolean(apiRes.pinEnvConfigured));
        setSessionSecretWarning(
          Boolean(apiRes.serverlessRuntime && !apiRes.sessionSecretConfigured)
        );
        setExportAvailable(Boolean(apiRes.exportAvailable));
      }
      setFirestoreUsers(fsUsers);
    } finally {
      setLoading(false);
    }
  }, [onPendingOtpCountChange]);

  useEffect(() => {
    loadOverview();
    const poll = window.setInterval(loadOverview, 3000);
    const tick = window.setInterval(() => setNowMs(Date.now()), 500);
    const unsubLogs = subscribeActivityLogsAdmin(
      (logs) => setFirestoreLogs(logs),
      () => {}
    );
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
      unsubLogs();
    };
  }, [loadOverview]);

  // Merge Firestore user profile state with live Server Vault device/OTP state
  const mergedUsers = useMemo(() => {
    const map = new Map<string, MergedUserItem>();

    for (const fsU of firestoreUsers) {
      map.set(fsU.uid, {
        uid: fsU.uid,
        username: fsU.username || fsU.displayName || fsU.uid.slice(0, 8),
        role: fsU.role || 'user',
        status: fsU.status || 'pending',
        trustedDevices: (fsU.trustedDeviceIds || []).map((id, idx) => ({
          deviceId: id,
          label: fsU.trustedDeviceLabels?.[idx] || 'Device',
          approvedAt: 0,
          lastSeenAt: 0,
        })),
        currentWatchingTitle: fsU.currentWatchingTitle,
        currentWatchingMeta: fsU.currentWatchingMeta,
      });
    }

    for (const su of serverUsers) {
      const prev = map.get(su.uid);
      map.set(su.uid, {
        uid: su.uid,
        username: su.username || prev?.username || su.uid.slice(0, 8),
        role: su.role || prev?.role || 'user',
        status: prev?.status === 'banned' ? 'banned' : su.status || prev?.status || 'pending',
        trustedDevices:
          su.trustedDevices.length > 0
            ? su.trustedDevices
            : prev?.trustedDevices || [],
        currentWatchingTitle: su.currentWatchingTitle || prev?.currentWatchingTitle,
        currentWatchingMeta: su.currentWatchingMeta || prev?.currentWatchingMeta,
        lastSeenAt: su.lastSeenAt,
      });
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.role === 'admin' && b.role !== 'admin') return -1;
      if (b.role === 'admin' && a.role !== 'admin') return 1;
      return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
    });
  }, [firestoreUsers, serverUsers]);

  const combinedLogs = useMemo(() => {
    const items: Array<{
      id: string;
      username: string;
      eventType: string;
      summary: string;
      detail?: string;
      createdAtMs: number;
      source: 'server' | 'firestore';
    }> = [];

    for (const s of serverLogs) {
      items.push({
        id: `s_${s.id}`,
        username: s.username,
        eventType: s.eventType,
        summary: s.summary,
        detail: [s.detail, s.deviceLabel, s.ip ? `IP: ${s.ip}` : ''].filter(Boolean).join(' · '),
        createdAtMs: s.createdAt || 0,
        source: 'server',
      });
    }
    for (const f of firestoreLogs) {
      const ts =
        f.createdAt && typeof f.createdAt === 'object' && 'toMillis' in f.createdAt
          ? (f.createdAt as any).toMillis()
          : 0;
      items.push({
        id: `f_${f.id}`,
        username: f.username,
        eventType: f.eventType,
        summary: f.summary,
        detail: [f.detail, f.deviceLabel].filter(Boolean).join(' · '),
        createdAtMs: ts,
        source: 'firestore',
      });
    }

    items.sort((a, b) => b.createdAtMs - a.createdAtMs);
    return items.filter((item) => {
      if (logFilter === 'all') return true;
      if (logFilter === 'errors') {
        return ['search_miss', 'source_error', 'playback_error'].includes(item.eventType);
      }
      if (logFilter === 'security') {
        return [
          'new_device_attempt',
          'signup_otp',
          'otp_failed',
          'otp_burned',
          'admin_pin_fail',
          'rate_limited',
          'injection_blocked',
          'device_revoked',
          'user_banned',
          'user_unbanned',
          'user_approved',
          'user_deleted',
        ].includes(item.eventType);
      }
      return item.eventType === 'watching';
    });
  }, [serverLogs, firestoreLogs, logFilter]);

  const handleCopyOtp = async (id: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(''), 1500);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handleRegenerateOtp = async (item: PendingOtpItem) => {
    setActionBusyId(item.challengeId);
    try {
      const idToken = await auth.currentUser?.getIdToken().catch(() => '');
      if (item.jti) {
        await deletePendingOtpAdmin(item.jti);
      }
      await apiFetch('/api/admin/otp/regenerate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challengeId: item.challengeId,
          uid: item.uid,
          username: item.username,
          requestType: item.requestType,
          deviceId: item.deviceId,
          deviceLabel: item.deviceLabel,
          ip: item.ip,
          idToken,
        }),
      });
      await loadOverview();
    } finally {
      setActionBusyId('');
    }
  };

  const handleRejectOtp = async (item: PendingOtpItem) => {
    setActionBusyId(item.challengeId);
    try {
      if (item.jti) {
        await deletePendingOtpAdmin(item.jti);
      }
      await apiFetch('/api/admin/otp/reject', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: item.jti || item.challengeId }),
      });
      await loadOverview();
    } finally {
      setActionBusyId('');
    }
  };

  const handleDownloadCleanProject = async () => {
    setExportBusy(true);
    try {
      const res = await apiFetch('/api/admin/export-project');
      if (!res.ok) return;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'nyxo-project.zip';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    } finally {
      setExportBusy(false);
    }
  };

  const handleSetUserStatus = async (
    targetUser: MergedUserItem,
    nextStatus: 'approved' | 'banned'
  ): Promise<boolean> => {
    setActionBusyId(targetUser.uid);
    setAdminNotice(null);
    try {
      const res = await apiFetch('/api/admin/users/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uid: targetUser.uid,
          status: nextStatus,
          username: targetUser.username,
          role: targetUser.role,
          trustedDevices: targetUser.trustedDevices,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setAdminNotice({
          kind: 'error',
          text: toFriendlyErrorMessage(
            data?.error,
            lang,
            'تعذر تحديث حالة المستخدم.',
            'Failed to update user status.'
          ),
        });
        return false;
      }
      await adminSyncUserApproval(
        targetUser.uid,
        nextStatus,
        targetUser.trustedDevices.map((d) => d.deviceId),
        targetUser.trustedDevices.map((d) => d.label)
      );
      await loadOverview();
      setAdminNotice({
        kind: 'success',
        text:
          nextStatus === 'banned'
            ? t(
                lang,
                `تم حظر @${targetUser.username} وإيقاف جلساته النشطة.`,
                `Banned @${targetUser.username} and terminated active sessions.`
              )
            : t(
                lang,
                `تمت إزالة @${targetUser.username} من المحظورين وتفعيل حسابه.`,
                `Removed @${targetUser.username} from banned list and restored access.`
              ),
      });
      return true;
    } catch (err) {
      setAdminNotice({
        kind: 'error',
        text: toFriendlyErrorMessage(
          err,
          lang,
          'تعذر تحديث حالة المستخدم.',
          'Failed to update user status.'
        ),
      });
      return false;
    } finally {
      setActionBusyId('');
    }
  };

  const handleRevokeDevice = async (
    targetUser: MergedUserItem,
    deviceId: string,
    deviceLabel: string
  ): Promise<boolean> => {
    setActionBusyId(`${targetUser.uid}_${deviceId}`);
    setAdminNotice(null);
    try {
      const res = await apiFetch('/api/admin/devices/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uid: targetUser.uid,
          deviceId,
          username: targetUser.username,
          role: targetUser.role,
          trustedDevices: targetUser.trustedDevices,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setAdminNotice({
          kind: 'error',
          text: toFriendlyErrorMessage(
            data?.error,
            lang,
            'تعذر سحب صلاحية الجهاز.',
            'Failed to revoke device.'
          ),
        });
        return false;
      }
      const remaining = targetUser.trustedDevices.filter((d) => d.deviceId !== deviceId);
      await adminSyncUserApproval(
        targetUser.uid,
        targetUser.status,
        remaining.map((d) => d.deviceId),
        remaining.map((d) => d.label)
      );
      await loadOverview();
      setAdminNotice({
        kind: 'success',
        text: t(
          lang,
          `تم سحب الجهاز (${deviceLabel}) من @${targetUser.username} وتسجيل خروجه فوراً.`,
          `Revoked device (${deviceLabel}) from @${targetUser.username} and signed it out.`
        ),
      });
      return true;
    } catch (err) {
      setAdminNotice({
        kind: 'error',
        text: toFriendlyErrorMessage(
          err,
          lang,
          'تعذر سحب صلاحية الجهاز.',
          'Failed to revoke device.'
        ),
      });
      return false;
    } finally {
      setActionBusyId('');
    }
  };

  const handleDeleteUser = async (targetUser: MergedUserItem): Promise<boolean> => {
    setActionBusyId(targetUser.uid);
    setAdminNotice(null);
    try {
      const res = await apiFetch('/api/admin/users/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uid: targetUser.uid,
          username: targetUser.username,
          role: targetUser.role,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setAdminNotice({
          kind: 'error',
          text: toFriendlyErrorMessage(
            data?.error,
            lang,
            'تعذر حذف المستخدم.',
            'Failed to delete user.'
          ),
        });
        return false;
      }
      await adminDeleteUserFirestore(targetUser.uid);
      if (inspectingUser?.uid === targetUser.uid) {
        setInspectingUser(null);
      }
      await loadOverview();
      setAdminNotice({
        kind: 'success',
        text: t(
          lang,
          `تم حذف المستخدم @${targetUser.username} وجميع بياناته وجلساته نهائياً.`,
          `Permanently deleted @${targetUser.username}, their library, and all active sessions.`
        ),
      });
      return true;
    } catch (err) {
      setAdminNotice({
        kind: 'error',
        text: toFriendlyErrorMessage(
          err,
          lang,
          'تعذر حذف المستخدم بالكامل.',
          'Failed to delete user completely.'
        ),
      });
      return false;
    } finally {
      setActionBusyId('');
    }
  };

  const handleConfirmPendingAction = async () => {
    if (!confirmAction || confirmBusy) return;
    setConfirmBusy(true);
    try {
      let ok = false;
      if (confirmAction.kind === 'revoke_device') {
        ok = await handleRevokeDevice(
          confirmAction.user,
          confirmAction.deviceId,
          confirmAction.deviceLabel
        );
      } else if (confirmAction.kind === 'ban_user') {
        ok = await handleSetUserStatus(confirmAction.user, 'banned');
      } else if (confirmAction.kind === 'unban_user') {
        ok = await handleSetUserStatus(confirmAction.user, 'approved');
      } else if (confirmAction.kind === 'delete_user') {
        ok = await handleDeleteUser(confirmAction.user);
      }
      if (ok || !confirmBusy) {
        setConfirmAction(null);
      }
    } finally {
      setConfirmBusy(false);
    }
  };

  useEffect(() => {
    if (!confirmAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !confirmBusy) {
        setConfirmAction(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmAction, confirmBusy]);

  const handleInspectLibrary = async (uid: string, username: string) => {
    setInspectingUser({ uid, username, items: [], loading: true });
    try {
      const items = await fetchUserLibraryAdmin(uid);
      setInspectingUser({ uid, username, items, loading: false });
    } catch {
      setInspectingUser({ uid, username, items: [], loading: false });
    }
  };

  const handleSaveTelegram = async (testSend: boolean) => {
    const cleanToken = tgBotToken.trim();
    const cleanChat = tgChatId.trim();
    if (!cleanChat || (!telegramConfigured && !cleanToken)) {
      setTgFeedback(
        t(
          lang,
          'أدخل Bot Token و Chat ID أولاً.',
          'Enter both Bot Token and Chat ID first.'
        )
      );
      return;
    }
    setTgBusy(true);
    setTgFeedback('');
    try {
      const res = await apiFetch('/api/admin/telegram-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botToken: cleanToken,
          chatId: cleanChat,
          test: testSend,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTgFeedback(
          toFriendlyErrorMessage(data.error, lang, 'فشل الحفظ.', 'Failed to save.')
        );
        return;
      }
      if (testSend && data.ok === false) {
        setTgFeedback(
          `${t(lang, 'تم الحفظ لكن فشل إرسال رسالة الاختبار:', 'Saved, but test message failed:')} ${toFriendlyErrorMessage(
            data.error,
            lang,
            'تعذر الإرسال على تيليجرام.',
            'Telegram delivery failed.'
          )}`
        );
      } else {
        setTgFeedback(
          testSend
            ? t(lang, 'تم الحفظ وإرسال رسالة اختبار على تيليجرام بنجاح!', 'Saved and sent Telegram test alert!')
            : t(lang, 'تم حفظ إعدادات تيليجرام بنجاح.', 'Telegram settings saved.')
        );
        setTgBotToken('');
      }
      await loadOverview();
    } finally {
      setTgBusy(false);
    }
  };

  const handleClearTelegram = async () => {
    setTgBusy(true);
    setTgFeedback('');
    try {
      await apiFetch('/api/admin/telegram-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      });
      setTgBotToken('');
      setTgChatId('');
      setTgFeedback(t(lang, 'تم إزالة ربط تيليجرام.', 'Telegram link removed.'));
      await loadOverview();
    } finally {
      setTgBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-4 sm:p-5">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] text-white">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-extrabold text-[color:var(--nyxo-text)]">
              {t(lang, 'لوحة تحكم ومراقبة الأدمن (سرية)', 'Admin Control & Silent Monitor')}
            </h1>
            <p className="text-xs text-[color:var(--nyxo-text-muted)]">
              {t(
                lang,
                'أكواد الـ 90 ثانية، ربط الأجهزة، متابعة ما يشاهده المستخدمون وأخطاء البحث بصمت تام.',
                'Live 90s OTP queue, device locking, current user watch activity & silent error tracking.'
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {exportAvailable && (
            <button
              type="button"
              disabled={exportBusy}
              onClick={handleDownloadCleanProject}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:border-white disabled:opacity-50 sm:min-h-[38px]"
            >
              {exportBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span>{t(lang, 'تحميل المشروع لـ Vercel (.zip)', 'Download Project (.zip)')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={loadOverview}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-3.5 py-1.5 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition hover:border-[color:var(--nyxo-border-strong)] hover:text-white sm:min-h-[38px]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t(lang, 'تحديث', 'Refresh')}</span>
          </button>
          <button
            type="button"
            onClick={onCloseToLibrary}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-1.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] sm:min-h-[38px]"
          >
            <Film className="h-3.5 w-3.5" />
            <span>{t(lang, 'رجوع للمكتبة والمشاهدة', 'Back to Library & Watch')}</span>
          </button>
        </div>
      </div>

      {sessionSecretWarning && (
        <div className="rounded-[var(--nyxo-radius-control)] border border-red-500/40 bg-red-950/35 px-4 py-3 text-xs text-red-100">
          {t(
            lang,
            'تنبيه Vercel: أضف متغير SESSION_SECRET في إعدادات Vercel Environment Variables ثم أعد النشر حتى تظل الجلسات وأكواد OTP متزامنة بين كل الخوادم.',
            'Vercel notice: Set SESSION_SECRET in Vercel Environment Variables and redeploy so sessions and OTP tokens validate consistently across serverless instances.'
          )}
        </div>
      )}

      {/* Security & Telegram Readiness Bar */}
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-4 py-3 text-xs">
            <div className="flex items-center justify-between gap-2">
              <p className="font-semibold text-[color:var(--nyxo-text-muted)]">
                {t(lang, 'تنبيهات Telegram (اختياري)', 'Telegram Alerts (Optional)')}
              </p>
              <button
                type="button"
                onClick={() => setShowTgEditor((v) => !v)}
                className="rounded border border-[color:var(--nyxo-border)] px-2 py-0.5 text-[11px] font-semibold text-white transition hover:border-white"
              >
                {showTgEditor ? t(lang, 'إخفاء', 'Hide') : t(lang, 'إعداد', 'Setup')}
              </button>
            </div>
            <p className="mt-1 font-bold text-white">
              {telegramConfigured
                ? t(
                    lang,
                    `مفعل (${telegramChatMasked || 'مربوط'})`,
                    `Active (${telegramChatMasked || 'Connected'})`
                  )
                : t(
                    lang,
                    'اختياري — الكود يظهر هنا مباشرة ويمكن ربط تيليجرام من زر إعداد',
                    'Optional — OTPs appear here live, or link Telegram via Setup'
                  )}
            </p>
          </div>
          <div className="rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-4 py-3 text-xs">
            <p className="font-semibold text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'حماية SQLi / DoS / Device Lock', 'SQLi / DoS / Device Lock')}
            </p>
            <p className="mt-1 font-bold text-white">
              {t(lang, 'مفعل (حرق OTP بعد 3 محاولات خاطئة)', 'Active (Auto-burn after 3 bad tries)')}
            </p>
          </div>
          <div className="rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-4 py-3 text-xs">
            <p className="font-semibold text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'حالة PIN الإدارة', 'Admin PIN Mode')}
            </p>
            <p className="mt-1 font-bold text-white">
              {pinEnvConfigured
                ? t(lang, 'مضبوط من الخادم', 'Configured on server')
                : t(lang, 'محفوظ مشفر (scrypt) في قاعدة البيانات', 'Hashed via scrypt in Firestore Vault')}
            </p>
          </div>
        </div>

        {showTgEditor && (
          <form
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void handleSaveTelegram(true);
            }}
            className="rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-4 text-xs"
          >
            <p className="mb-3 font-bold text-white">
              {t(
                lang,
                'ربط بوت تيليجرام (اختياري) لو حابب أكواد الـ 90 ثانية توصلك رسالة أول بأول:',
                'Optional Telegram Bot setup to receive 90s OTP alerts directly:'
              )}
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <input
                type="password"
                dir="ltr"
                value={tgBotToken}
                onChange={(e) => {
                  setTgBotToken(e.target.value);
                  if (tgFeedback) setTgFeedback('');
                }}
                placeholder={
                  telegramConfigured
                    ? t(lang, 'Bot Token (اتركه فارغاً للإبقاء على الحالي)', 'Bot Token (leave blank to keep current)')
                    : 'Telegram Bot Token'
                }
                className="min-h-[38px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-3 text-xs text-white outline-none focus:border-white"
              />
              <input
                type="text"
                dir="ltr"
                value={tgChatId}
                onChange={(e) => {
                  setTgChatId(e.target.value);
                  if (tgFeedback) setTgFeedback('');
                }}
                placeholder={telegramChatMasked ? `Chat ID (${telegramChatMasked})` : 'Telegram Chat ID'}
                className="min-h-[38px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-3 text-xs text-white outline-none focus:border-white"
              />
            </div>
            {tgFeedback && (
              <p className="mt-2 text-xs text-white">{tgFeedback}</p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={tgBusy}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] bg-white px-3.5 py-1.5 text-xs font-bold text-black transition hover:bg-neutral-200 disabled:opacity-50"
              >
                {t(lang, 'حفظ واختبار الإرسال', 'Save & Test Alert')}
              </button>
              {telegramConfigured && (
                <button
                  type="button"
                  disabled={tgBusy}
                  onClick={handleClearTelegram}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-red-500/35 bg-red-950/35 px-3 py-1.5 text-xs font-semibold text-red-200 transition hover:bg-red-900/50 disabled:opacity-50"
                >
                  {t(lang, 'إلغاء الربط', 'Disconnect')}
                </button>
              )}
            </div>
          </form>
        )}
      </div>

      {/* Section Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-[color:var(--nyxo-border)] pb-3">
        <button
          type="button"
          onClick={() => setActiveTab('otp')}
          className={`inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] px-4 py-2 text-xs font-bold transition ${
            activeTab === 'otp'
              ? 'bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]'
              : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:text-white'
          }`}
        >
          <KeyRound className="h-4 w-4" />
          <span>{t(lang, 'طلبات الـ OTP النشطة', 'Live OTP Requests')}</span>
          {pendingOtps.length > 0 && (
            <span className="rounded-md bg-red-500 px-1.5 py-0.5 font-mono-tabular text-[10px] font-black text-white">
              {pendingOtps.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('users')}
          className={`inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] px-4 py-2 text-xs font-bold transition ${
            activeTab === 'users'
              ? 'bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]'
              : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:text-white'
          }`}
        >
          <Users className="h-4 w-4" />
          <span>
            {t(lang, 'المستخدمون والأجهزة', 'Users & Devices')} ({mergedUsers.length})
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('logs')}
          className={`inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] px-4 py-2 text-xs font-bold transition ${
            activeTab === 'logs'
              ? 'bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)]'
              : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:text-white'
          }`}
        >
          <Activity className="h-4 w-4" />
          <span>{t(lang, 'سجل المراقبة والأخطاء الصامت', 'Silent Activity & Errors')}</span>
        </button>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-16 text-xs text-[color:var(--nyxo-text-muted)]">
          <Loader2 className="me-2 h-5 w-5 animate-spin text-white" />
          <span>{t(lang, 'جاري تحميل بيانات المراقبة...', 'Loading Admin telemetry...')}</span>
        </div>
      ) : activeTab === 'otp' ? (
        /* TAB 1: Live OTP Queue */
        pendingOtps.length === 0 ? (
          <div className="rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-6 py-14 text-center">
            <KeyRound className="mx-auto h-8 w-8 text-[color:var(--nyxo-text-subtle)]" />
            <p className="mt-3 text-sm font-bold text-white">
              {t(lang, 'لا توجد طلبات OTP حالياً', 'No active OTP requests right now')}
            </p>
            <p className="mt-1 text-xs text-[color:var(--nyxo-text-muted)]">
              {t(
                lang,
                'لما أي حد يسجل جديد أو يحاول يفتح حساب من جهاز تاني هيظهرلك الكود هنا فوراً لمدة 90 ثانية.',
                'Whenever someone signs up or tries a new device, their 90s single-use code appears here.'
              )}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {pendingOtps.map((item) => {
              const sec = Math.max(0, Math.ceil((item.expiresAt - nowMs) / 1000));
              const busy = actionBusyId === item.challengeId;
              return (
                <div
                  key={item.challengeId}
                  className="flex flex-col justify-between gap-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-4 shadow-lg sm:p-5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <span className="inline-block rounded-md border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] px-2 py-0.5 text-[11px] font-bold text-white">
                        {item.requestType === 'new_device'
                          ? t(lang, 'دخول من جهاز جديد ⚠️', 'New Device Attempt ⚠️')
                          : t(lang, 'تسجيل حساب جديد 🆕', 'New Account Signup 🆕')}
                      </span>
                      <h3 className="mt-2 text-base font-extrabold text-white" dir="ltr">
                        @{item.username}
                      </h3>
                      <p className="mt-0.5 text-xs text-[color:var(--nyxo-text-muted)]">
                        {item.deviceLabel} · <span className="font-mono-tabular">{item.ip}</span>
                      </p>
                    </div>

                    <div className="text-end">
                      <span
                        dir="ltr"
                        className={`font-mono-tabular text-lg font-black ${
                          sec <= 15 ? 'text-red-300' : 'text-white'
                        }`}
                      >
                        {sec}s
                      </span>
                      <p className="text-[10px] text-[color:var(--nyxo-text-subtle)]">
                        {item.attemptsLeft}/3 {t(lang, 'محاولات', 'tries')}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-3 rounded-[var(--nyxo-radius-control)] border border-white/20 bg-[color:var(--nyxo-bg)] px-3.5 py-3 sm:px-4">
                    <span
                      dir="ltr"
                      className="font-mono-tabular text-xl font-black tracking-[0.22em] text-white sm:text-2xl sm:tracking-[0.35em]"
                    >
                      {item.code}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopyOtp(item.challengeId, item.code)}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-xs font-bold text-black transition hover:bg-neutral-200 sm:min-h-0"
                    >
                      {copiedId === item.challengeId ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
                          <span>{t(lang, 'تم النسخ', 'Copied')}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>{t(lang, 'نسخ الكود', 'Copy')}</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleRegenerateOtp(item)}
                      className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[color:var(--nyxo-surface-2)] disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                      <span>{t(lang, 'كود جديد (90ث)', 'Regenerate')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleRejectOtp(item)}
                      className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-red-500/35 bg-red-950/35 px-3 py-1.5 text-xs font-semibold text-red-200 transition hover:bg-red-900/50 disabled:opacity-50"
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>{t(lang, 'رفض', 'Reject')}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : activeTab === 'users' ? (
        /* TAB 2: Users, Devices & Live Watching Monitor */
        <div className="space-y-4">
          {inspectingUser && (
            <div className="rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-5">
              <div className="mb-3 flex items-center justify-between border-b border-[color:var(--nyxo-border)] pb-3">
                <h3 className="text-sm font-bold text-white">
                  {t(lang, `مكتبة المستخدم @${inspectingUser.username}`, `Library of @${inspectingUser.username}`)}
                </h3>
                <button
                  type="button"
                  onClick={() => setInspectingUser(null)}
                  className="rounded-lg border border-[color:var(--nyxo-border)] px-2.5 py-1 text-xs text-[color:var(--nyxo-text-muted)] hover:text-white"
                >
                  {t(lang, 'إغلاق', 'Close')}
                </button>
              </div>
              {inspectingUser.loading ? (
                <div className="flex items-center gap-2 py-4 text-xs text-[color:var(--nyxo-text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{t(lang, 'جاري جلب المكتبة...', 'Loading library...')}</span>
                </div>
              ) : inspectingUser.items.length === 0 ? (
                <p className="text-xs text-[color:var(--nyxo-text-muted)]">
                  {t(lang, 'المكتبة فارغة.', 'No media saved yet.')}
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {inspectingUser.items.map((m) => (
                    <div
                      key={m.id}
                      className="rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-3 py-2.5 text-xs"
                    >
                      <p className="truncate font-bold text-white">{m.title}</p>
                      <p className="mt-0.5 text-[11px] text-[color:var(--nyxo-text-muted)]">
                        {mediaTypeLabelTranslated(m.mediaType, lang)} · {m.year}
                        {m.lastPositionSeconds > 5
                          ? ` · S${m.lastWatchedSeason}E${m.lastWatchedEpisode}`
                          : ''}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {adminNotice && (
            <div
              role={adminNotice.kind === 'error' ? 'alert' : 'status'}
              className={`flex items-center justify-between gap-3 rounded-[var(--nyxo-radius-control)] border px-4 py-3 text-xs font-medium ${
                adminNotice.kind === 'error'
                  ? 'border-red-500/40 bg-red-950/40 text-red-100'
                  : 'border-emerald-500/35 bg-emerald-950/35 text-emerald-100'
              }`}
            >
              <span>{adminNotice.text}</span>
              <button
                type="button"
                onClick={() => setAdminNotice(null)}
                aria-label={t(lang, 'إغلاق التنبيه', 'Dismiss notice')}
                className="rounded p-1 opacity-75 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4">
            {mergedUsers.map((u) => {
              const busy = actionBusyId === u.uid;
              return (
                <div
                  key={u.uid}
                  className="space-y-3 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] p-5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-extrabold text-white" dir="ltr">
                          @{u.username}
                        </span>
                        <span
                          className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${
                            u.status === 'banned'
                              ? 'border-red-500/40 bg-red-950/40 text-red-200'
                              : 'border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] text-[color:var(--nyxo-text-muted)]'
                          }`}
                        >
                          {u.role === 'admin'
                            ? 'ADMIN'
                            : u.status === 'approved'
                            ? t(lang, 'مفعّل', 'Approved')
                            : u.status === 'banned'
                            ? t(lang, 'محظور', 'Banned')
                            : t(lang, 'بانتظار OTP', 'Pending OTP')}
                        </span>
                      </div>
                      {u.currentWatchingTitle && (
                        <p className="mt-1.5 inline-flex items-center gap-1.5 text-xs text-white">
                          <Eye className="h-3.5 w-3.5 text-[color:var(--nyxo-text-muted)]" />
                          <span>
                            {t(lang, 'يشاهد الآن:', 'Currently watching:')}{' '}
                            <strong>{u.currentWatchingTitle}</strong>
                            {u.currentWatchingMeta ? ` (${u.currentWatchingMeta})` : ''}
                          </span>
                        </p>
                      )}
                    </div>

                    {u.role !== 'admin' && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleInspectLibrary(u.uid, u.username)}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-3 py-1 text-xs font-semibold text-[color:var(--nyxo-text)] hover:border-white sm:min-h-[34px]"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>{t(lang, 'عرض مكتبته', 'Library')}</span>
                        </button>
                        {u.status === 'banned' ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              setConfirmAction({ kind: 'unban_user', user: u })
                            }
                            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-white px-3 py-1 text-xs font-bold text-black hover:bg-neutral-200 disabled:opacity-50 sm:min-h-[34px]"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            <span>{t(lang, 'فك الحظر', 'Unban')}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              setConfirmAction({ kind: 'ban_user', user: u })
                            }
                            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-red-500/35 bg-red-950/35 px-3 py-1 text-xs font-semibold text-red-200 hover:bg-red-900/50 disabled:opacity-50 sm:min-h-[34px]"
                          >
                            <Ban className="h-3.5 w-3.5" />
                            <span>{t(lang, 'حظر الحساب', 'Ban')}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            setConfirmAction({ kind: 'delete_user', user: u })
                          }
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-red-500/45 bg-red-950/55 px-3 py-1 text-xs font-semibold text-red-100 hover:bg-red-900/70 disabled:opacity-50 sm:min-h-[34px]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>{t(lang, 'حذف المستخدم', 'Delete')}</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Trusted Devices List */}
                  <div className="border-t border-[color:var(--nyxo-border)] pt-3">
                    <p className="mb-2 text-[11px] font-semibold text-[color:var(--nyxo-text-muted)]">
                      {t(lang, 'الأجهزة الموثوقة المرتبطة بالحساب:', 'Trusted Locked Devices:')} ({u.trustedDevices.length})
                    </p>
                    {u.trustedDevices.length === 0 ? (
                      <p className="text-[11px] text-[color:var(--nyxo-text-subtle)]">
                        {t(lang, 'لا توجد أجهزة مفعّلة بعد.', 'No trusted devices yet.')}
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {u.trustedDevices.map((dev) => (
                          <div
                            key={dev.deviceId}
                            className="inline-flex items-center gap-2 rounded-lg border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-3 py-1.5 text-xs"
                          >
                            <Laptop className="h-3.5 w-3.5 text-[color:var(--nyxo-text-muted)]" />
                            <span className="text-[color:var(--nyxo-text)]">{dev.label}</span>
                            <span className="font-mono-tabular text-[10px] text-[color:var(--nyxo-text-subtle)]">
                              {dev.deviceId.slice(0, 10)}
                            </span>
                            {u.role !== 'admin' && (
                              <button
                                type="button"
                                disabled={actionBusyId === `${u.uid}_${dev.deviceId}`}
                                onClick={() =>
                                  setConfirmAction({
                                    kind: 'revoke_device',
                                    user: u,
                                    deviceId: dev.deviceId,
                                    deviceLabel: dev.label,
                                  })
                                }
                                title={t(lang, 'طرد هذا الجهاز وإلغاء الثقة', 'Kick & revoke this device')}
                                aria-label={t(
                                  lang,
                                  `إلغاء صلاحية الجهاز ${dev.label}`,
                                  `Revoke device ${dev.label}`
                                )}
                                className="flex h-9 w-9 items-center justify-center rounded text-red-300 transition hover:bg-red-500/20 disabled:opacity-50 sm:h-auto sm:w-auto sm:p-1"
                              >
                                <Trash2 className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* TAB 3: Silent Telemetry, Search Misses, Source Errors & Security Defenses */
        <div className="space-y-4">
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { id: 'all', ar: 'الكل', en: 'All' },
                { id: 'errors', ar: 'مشاكل البحث والمصادر', en: 'Search & Source Errors' },
                { id: 'security', ar: 'الأمان ومحاولات الاختراق', en: 'Security & Device Alerts' },
                { id: 'watching', ar: 'سجل المشاهدة', en: 'Watching' },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setLogFilter(f.id)}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  logFilter === f.id
                    ? 'bg-white text-black'
                    : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:text-white'
                }`}
              >
                {t(lang, f.ar, f.en)}
              </button>
            ))}
          </div>

          {combinedLogs.length === 0 ? (
            <div className="rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-6 py-12 text-center text-xs text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'لا توجد أحداث مسجلة في هذا التصنيف حالياً.', 'No events recorded in this filter yet.')}
            </div>
          ) : (
            <div className="space-y-2">
              {combinedLogs.slice(0, 80).map((ev) => (
                <div
                  key={ev.id}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-4 py-3 text-xs"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[color:var(--nyxo-text-muted)]" />
                      <span className="font-mono-tabular font-bold text-white" dir="ltr">
                        @{ev.username}
                      </span>
                      <span className="rounded border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-1.5 py-0.5 font-mono-tabular text-[10px] text-[color:var(--nyxo-text-muted)]">
                        {ev.eventType}
                      </span>
                    </div>
                    <p className="text-[color:var(--nyxo-text)]">{ev.summary}</p>
                    {ev.detail && (
                      <p className="font-mono-tabular text-[11px] text-[color:var(--nyxo-text-subtle)]">
                        {ev.detail}
                      </p>
                    )}
                  </div>
                  <span className="shrink-0 font-mono-tabular text-[11px] text-[color:var(--nyxo-text-subtle)]">
                    {ev.createdAtMs ? new Date(ev.createdAtMs).toLocaleTimeString() : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {confirmAction && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          onClick={() => {
            if (!confirmBusy) setConfirmAction(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="admin-confirm-title"
            className="w-full max-w-md rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="admin-confirm-title" className="text-base font-extrabold text-white">
              {confirmAction.kind === 'revoke_device'
                ? t(lang, 'تأكيد سحب صلاحية الجهاز', 'Confirm Device Revocation')
                : confirmAction.kind === 'unban_user'
                ? t(lang, 'تأكيد إلغاء حظر المستخدم', 'Confirm Unban User')
                : confirmAction.kind === 'ban_user'
                ? t(lang, 'تأكيد حظر المستخدم', 'Confirm Ban User')
                : t(lang, 'تأكيد حذف المستخدم نهائياً', 'Confirm Permanent User Deletion')}
            </h2>

            <p className="mt-2.5 text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
              {confirmAction.kind === 'revoke_device' ? (
                t(
                  lang,
                  `هل تريد سحب الجهاز "${confirmAction.deviceLabel}" (${confirmAction.deviceId.slice(0, 10)}) من حساب @${confirmAction.user.username}؟ سيتم تسجيل خروج هذا الجهاز فوراً ولن يتمكن من الدخول مجدداً إلا بكود OTP جديد.`,
                  `Revoke device "${confirmAction.deviceLabel}" (${confirmAction.deviceId.slice(0, 10)}) from @${confirmAction.user.username}? This device will be signed out immediately and must verify a new OTP on next sign-in.`
                )
              ) : confirmAction.kind === 'unban_user' ? (
                t(
                  lang,
                  `هل تريد إزالة @${confirmAction.user.username} من قائمة المحظورين وإعادة تفعيل حسابه؟`,
                  `Remove @${confirmAction.user.username} from the banned list and restore account access?`
                )
              ) : confirmAction.kind === 'ban_user' ? (
                t(
                  lang,
                  `هل تريد حظر @${confirmAction.user.username}؟ سيتم إيقاف جميع جلساته النشطة ومنعه من تسجيل الدخول.`,
                  `Ban @${confirmAction.user.username}? All active sessions will be terminated and future sign-ins blocked.`
                )
              ) : (
                t(
                  lang,
                  `هل تريد حذف حساب @${confirmAction.user.username} نهائياً؟ سيتم حذف ملفه ومكتبته وإلغاء جميع جلساته فوراً ولا يمكن التراجع عن هذا الإجراء.`,
                  `Permanently delete @${confirmAction.user.username}? Their profile, saved library, and all active sessions will be erased immediately. This cannot be undone.`
                )
              )}
            </p>

            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => setConfirmAction(null)}
                className="inline-flex min-h-[44px] items-center justify-center rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-4 py-1.5 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition hover:border-white hover:text-white disabled:opacity-50 sm:min-h-[38px]"
              >
                {t(lang, 'إلغاء', 'Cancel')}
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={handleConfirmPendingAction}
                className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[var(--nyxo-radius-control)] px-4 py-1.5 text-xs font-bold transition disabled:opacity-50 sm:min-h-[38px] ${
                  confirmAction.kind === 'unban_user'
                    ? 'bg-white text-black hover:bg-neutral-200'
                    : 'border border-red-500/50 bg-red-600 text-white hover:bg-red-500'
                }`}
              >
                {confirmBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>
                  {confirmAction.kind === 'revoke_device'
                    ? t(lang, 'نعم، سحب الجهاز', 'Yes, Revoke Device')
                    : confirmAction.kind === 'unban_user'
                    ? t(lang, 'نعم، فك الحظر', 'Yes, Unban User')
                    : confirmAction.kind === 'ban_user'
                    ? t(lang, 'نعم، حظر الحساب', 'Yes, Ban User')
                    : t(lang, 'نعم، حذف نهائي', 'Yes, Delete User')}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
