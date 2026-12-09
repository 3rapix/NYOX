import { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Link2,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  RefreshCw,
  RotateCcw,
  Subtitles,
  Wand2,
  X,
} from 'lucide-react';
import type { SourceType, SubtitleTrackOption, WebSourceLink } from '../types/media';
import {
  apiFetch,
  markSessionExpired,
  refreshActiveSession,
  useSessionStatus,
} from '../lib/apiClient';
import { normalizeVideoSource } from '../lib/formatTime';
import {
  cleanSubtitleCueText,
  decodeSubtitleBuffer,
  isSubtitlePromoOrAdBlock,
} from '../lib/subtitleSanitizer';
import { loadSubtitleAlignmentFirestore, saveSubtitleAlignmentFirestore } from '../lib/firebase';
import {
  carryOverAlignmentForSourceSwitch,
  computeSourceKey,
  computeSubHash,
  createDefaultAlignment,
  DRIFT_RECHECK_INTERVAL_MS,
  editAlignmentOffsetOnly,
  formatCalibrationSummary,
  isNonTrivialAlignment,
  loadAlignmentFromLocalStorage,
  mapMediaToCueTime,
  rebaseAlignmentForTrackSwitch,
  recordCalibrationPoint,
  saveAlignmentToLocalStorage,
  shouldAutoApplyServerAlignment,
  SILENT_DRIFT_MIN_DELTA_SEC,
  type AlignmentAnchor,
  type SubtitleAlignment,
} from '../lib/subtitleAlignment';
import { t, translateResyncMessage, translateSubtitleMetaToken, type AppLang } from '../lib/i18n';

export type SourceErrorKind =
  | 'none'
  | 'no_sources'
  | 'session_expired'
  | 'network_or_upstream'
  | 'unaired';

export interface SubtitleResyncResult {
  ok: boolean;
  status?: 'done' | 'error' | 'pending';
  action?: string;
  anchors?: AlignmentAnchor[];
  scale?: number;
  offsetSec?: number;
  residualSec?: number;
  confidence?: number;
  cached?: boolean;
  reason?: string;
  proposedAlternative?: SubtitleTrackOption | null;
  message: string;
}

interface NyxoPlayerProps {
  title: string;
  mediaKey?: string;
  userId?: string;
  episodeBadge?: string;
  sourceUrl: string;
  sourceType: SourceType;
  subtitleUrl?: string;
  initialTime?: number;
  isArabicOrigin?: boolean;
  webSources?: WebSourceLink[];
  availableSubtitles?: SubtitleTrackOption[];
  subtitleListFailed?: boolean;
  isSearchingSources?: boolean;
  sourceErrorKind?: SourceErrorKind;
  unairedAirDate?: string;
  isReauthenticatingSession?: boolean;
  reauthError?: string;
  onReauthenticateSession?: () => Promise<boolean>;
  isChangingSubLang?: boolean;
  isResyncingSubtitles?: boolean;
  preferredSubLang?: string;
  onChangeSubLang?: (
    lang: string
  ) => Promise<{ ok: boolean; message?: string } | void> | void;
  onResyncSubtitles?: (opts?: {
    cueIntervals?: Array<{ start: number; end: number }>;
    allowSwitch?: boolean;
    hasManualAlignment?: boolean;
    silent?: boolean;
  }) => Promise<SubtitleResyncResult | void>;
  onSearchSources?: () => void;
  onChangeSource: (url: string, sourceType: SourceType, subtitleUrl?: string) => void;
  onFailoverSource?: (failedUrl: string) => boolean;
  onProgress?: (currentTime: number, duration: number) => void;
  hasPrevEpisode?: boolean;
  hasNextEpisode?: boolean;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  lang?: AppLang;
}

interface VttCue {
  start: number;
  end: number;
  text: string;
}

interface VideoFrameBounds {
  bottomOffsetPx: number;
  horizontalInsetPx: number;
}

type SubtitleSize = 'sm' | 'md' | 'lg';

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function formatOffsetLabel(val: number, lang: AppLang = 'ar'): string {
  const unit = t(lang, 'ث', 's');
  if (Math.abs(val) < 0.05) return `0.0 ${unit}`;
  return `${val > 0 ? '+' : ''}${val.toFixed(1)} ${unit}`;
}

function formatDownloadsCount(cnt?: number, lang: AppLang = 'ar'): string {
  if (!cnt || cnt <= 0) return '';
  const suffix = t(lang, 'تحميل', 'downloads');
  if (cnt >= 1000) return `${(cnt / 1000).toFixed(cnt >= 10000 ? 0 : 1)}K ${suffix}`;
  return `${cnt} ${suffix}`;
}

function isHlsUrl(url: string): boolean {
  return (
    /\/api\/stream\/hls/i.test(url) ||
    /\.m3u8(\?|$)/i.test(url) ||
    /\/playlist\.m3u8/i.test(url)
  );
}

function normalizeSubtitleFetchUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('blob:') || trimmed.startsWith('/api/')) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    return `/api/subtitles/vtt?url=${encodeURIComponent(trimmed)}`;
  }
  return trimmed;
}

function decodeSubtitleBytes(bytes: Uint8Array): string {
  return decodeSubtitleBuffer(bytes);
}

function parseSubtitleTimestamp(raw: string): number {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    return (
      (parseFloat(parts[0]) || 0) * 3600 +
      (parseFloat(parts[1]) || 0) * 60 +
      (parseFloat(parts[2]) || 0)
    );
  }
  if (parts.length === 2) {
    return (parseFloat(parts[0]) || 0) * 60 + (parseFloat(parts[1]) || 0);
  }
  return parseFloat(clean) || 0;
}

function parseSubtitleCues(rawText: string): VttCue[] {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: VttCue[] = [];
  let droppedAdPrev = false;

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;

    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) continue;

    const [startRaw, endAndSettings] = lines[timingIdx].split('-->');
    if (!startRaw || !endAndSettings) continue;

    const endRaw = endAndSettings.trim().split(/\s+/)[0];
    const start = parseSubtitleTimestamp(startRaw);
    const end = parseSubtitleTimestamp(endRaw);
    const rawBody = lines.slice(timingIdx + 1).join('\n');
    if (isSubtitlePromoOrAdBlock(rawBody)) {
      droppedAdPrev = true;
      continue;
    }
    const text = cleanSubtitleCueText(rawBody);
    if (droppedAdPrev && !text) {
      droppedAdPrev = false;
      continue;
    }
    droppedAdPrev = false;

    if (text && end >= start) {
      cues.push({ start, end, text });
    }
  }
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return cues;
}

function findCueTextAtTime(cues: VttCue[], t: number): string {
  if (cues.length === 0) return '';
  const target = Math.max(0, t);

  // Binary search for rightmost cue with start <= target
  let lo = 0;
  let hi = cues.length - 1;
  let rightMostStartIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= target) {
      rightMostStartIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (rightMostStartIdx < 0) return '';

  const active: string[] = [];
  const scanStart = Math.max(0, rightMostStartIdx - 6);
  for (let i = scanStart; i <= rightMostStartIdx; i++) {
    const c = cues[i];
    if (target >= c.start && target <= c.end) {
      if (!active.includes(c.text)) active.push(c.text);
      if (active.length >= 3) break;
    }
  }
  return active.join('\n');
}

function findActiveOrNearestCueForCalibration(cues: VttCue[], t: number): VttCue | null {
  if (cues.length === 0) return null;
  const target = Math.max(0, t);

  let lo = 0;
  let hi = cues.length - 1;
  let rightMostIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= target) {
      rightMostIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const scanStart = Math.max(0, rightMostIdx - 6);
  const scanEnd = Math.min(cues.length - 1, Math.max(0, rightMostIdx + 2));
  for (let i = scanStart; i <= scanEnd; i++) {
    const c = cues[i];
    if (target >= c.start && target <= c.end) {
      return c;
    }
  }

  let best: VttCue | null = null;
  let bestDist = 4.0;
  for (let i = scanStart; i <= scanEnd; i++) {
    const c = cues[i];
    const dist = target < c.start ? c.start - target : target > c.end ? target - c.end : 0;
    if (dist <= bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return best;
}

interface AutoSubtitleLayerProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  sourceType: SourceType;
  cues: VttCue[];
  subEnabled: boolean;
  subLoading: boolean;
  subSizeClass: string;
  frameBounds: VideoFrameBounds;
  embedTime: number;
  alignment: SubtitleAlignment;
  lang: AppLang;
}

const AutoSubtitleLayer = memo(function AutoSubtitleLayer({
  videoRef,
  sourceType,
  cues,
  subEnabled,
  subLoading,
  subSizeClass,
  frameBounds,
  embedTime,
  alignment,
  lang,
}: AutoSubtitleLayerProps) {
  const [activeCueText, setActiveCueText] = useState('');

  useEffect(() => {
    if (!subEnabled || cues.length === 0) {
      setActiveCueText('');
      return;
    }

    if (sourceType !== 'video') {
      const next = findCueTextAtTime(cues, mapMediaToCueTime(embedTime, alignment));
      setActiveCueText((prev) => (prev === next ? prev : next));
      return;
    }

    const v = videoRef.current;
    if (!v) return;

    const syncNow = () => {
      const next = findCueTextAtTime(cues, mapMediaToCueTime(v.currentTime, alignment));
      setActiveCueText((prev) => (prev === next ? prev : next));
    };

    syncNow();
    let rafId: number | null = null;

    const tick = () => {
      syncNow();
      if (!v.paused && !v.ended) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = null;
      }
    };

    const startTick = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(tick);
    };
    const stopTick = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const onPlay = () => {
      syncNow();
      startTick();
    };
    const onPauseOrEnd = () => {
      stopTick();
      syncNow();
    };

    if (!v.paused && !v.ended) {
      startTick();
    }

    v.addEventListener('timeupdate', syncNow);
    v.addEventListener('seeking', syncNow);
    v.addEventListener('seeked', syncNow);
    v.addEventListener('ratechange', syncNow);
    v.addEventListener('play', onPlay);
    v.addEventListener('pause', onPauseOrEnd);
    v.addEventListener('ended', onPauseOrEnd);

    return () => {
      stopTick();
      v.removeEventListener('timeupdate', syncNow);
      v.removeEventListener('seeking', syncNow);
      v.removeEventListener('seeked', syncNow);
      v.removeEventListener('ratechange', syncNow);
      v.removeEventListener('play', onPlay);
      v.removeEventListener('pause', onPauseOrEnd);
      v.removeEventListener('ended', onPauseOrEnd);
    };
  }, [videoRef, sourceType, cues, subEnabled, embedTime, alignment]);

  const hasExistingCues = cues.length > 0;
  if (!subEnabled || (!activeCueText && (!subLoading || hasExistingCues))) {
    return null;
  }

  return (
    <div
      style={{
        bottom: `${frameBounds.bottomOffsetPx}px`,
        left: `${frameBounds.horizontalInsetPx}px`,
        right: `${frameBounds.horizontalInsetPx}px`,
      }}
      className="pointer-events-none absolute z-20 flex justify-center transition-[bottom,left,right] duration-150"
    >
      {subLoading && !hasExistingCues ? (
        <span className="rounded-lg bg-black/80 px-3 py-1 text-xs text-zinc-300">
          {t(lang, 'جاري تجهيز الترجمة المختارة...', 'Loading selected subtitle track...')}
        </span>
      ) : (
        <p
          dir="rtl"
          className={`max-w-4xl whitespace-pre-line rounded-lg bg-black/80 px-4 py-1.5 text-center font-bold leading-relaxed text-white shadow-[0_2px_16px_rgba(0,0,0,0.95)] ${subSizeClass}`}
        >
          {activeCueText}
        </p>
      )}
    </div>
  );
});

export function NyxoPlayer({
  title,
  mediaKey,
  userId,
  episodeBadge,
  sourceUrl,
  sourceType,
  subtitleUrl = '',
  initialTime = 0,
  isArabicOrigin = false,
  webSources = [],
  availableSubtitles = [],
  subtitleListFailed = false,
  isSearchingSources = false,
  sourceErrorKind = 'none',
  unairedAirDate = '',
  isReauthenticatingSession = false,
  reauthError = '',
  onReauthenticateSession,
  isChangingSubLang = false,
  isResyncingSubtitles = false,
  preferredSubLang = 'ar',
  onChangeSubLang,
  onResyncSubtitles,
  onSearchSources,
  onChangeSource,
  onFailoverSource,
  onProgress,
  hasPrevEpisode = false,
  hasNextEpisode = false,
  onPrevEpisode,
  onNextEpisode,
  lang = 'ar',
}: NyxoPlayerProps) {
  const sessionStatus = useSessionStatus();
  const prevSessionStatusRef = useRef(sessionStatus);
  const lastKnownPlaybackTimeRef = useRef(initialTime || 0);
  const preservedReauthTimeRef = useRef<number | null>(null);
  const pendingResumeTimeRef = useRef<number | null>(null);
  const shouldResumeAfterReauthRef = useRef(false);
  const [playbackReloadNonce, setPlaybackReloadNonce] = useState(0);
  const [subReloadNonce, setSubReloadNonce] = useState(0);

  const playerWrapperRef = useRef<HTMLDivElement | null>(null);
  const viewportBoxRef = useRef<HTMLDivElement | null>(null);
  const expiredModalRef = useRef<HTMLDivElement | null>(null);
  const reauthButtonRef = useRef<HTMLButtonElement | null>(null);
  const prePlayDialogRef = useRef<HTMLDivElement | null>(null);
  const prePlayConfirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const lastProgressSaveRef = useRef(0);
  const hasNativePostMessageTimeRef = useRef(false);
  const hudTimerRef = useRef<number | null>(null);
  const onFailoverRef = useRef(onFailoverSource);
  onFailoverRef.current = onFailoverSource;
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const initialTimeRef = useRef(initialTime);
  initialTimeRef.current = initialTime;

  const [selectedRemoteSubUrl, setSelectedRemoteSubUrl] = useState('');
  const lastWorkingSubUrlRef = useRef('');
  const failedSubUrlsRef = useRef<Set<string>>(new Set());
  const [cues, setCues] = useState<VttCue[]>([]);
  const [subLoading, setSubLoading] = useState(false);
  const [subTrackError, setSubTrackError] = useState('');

  // Pre-play subtitle question state (per episode/work)
  const episodeSessionKey = `${title}::${episodeBadge || ''}::${isArabicOrigin ? 'ar' : 'fg'}`;
  const answeredSubEpisodesRef = useRef<Set<string>>(new Set());
  const [subPromptAnswered, setSubPromptAnswered] = useState<boolean>(
    isArabicOrigin || answeredSubEpisodesRef.current.has(episodeSessionKey)
  );
  const subPromptAnsweredRef = useRef(subPromptAnswered);
  subPromptAnsweredRef.current = subPromptAnswered;
  const userInitiatedPlayRef = useRef(false);
  const [isAnsweringSubPrompt, setIsAnsweringSubPrompt] = useState(false);
  const [subEnabled, setSubEnabled] = useState<boolean>(!isArabicOrigin);
  const [subSize, setSubSize] = useState<SubtitleSize>('md');
  const [showSubMenu, setShowSubMenu] = useState(false);
  const subMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const effectiveMediaKey = mediaKey || episodeSessionKey;
  const [subHash, setSubHash] = useState('empty');
  const [alignment, setAlignment] = useState<SubtitleAlignment>(() => createDefaultAlignment());
  const alignmentRef = useRef<SubtitleAlignment>(alignment);
  alignmentRef.current = alignment;
  const [calibrationMessage, setCalibrationMessage] = useState('');
  const [alignmentErrorMsg, setAlignmentErrorMsg] = useState('');
  const [pendingServerSuggestion, setPendingServerSuggestion] = useState<{
    alignment: SubtitleAlignment;
    message: string;
  } | null>(null);
  const [pendingTrackSwitchConfirm, setPendingTrackSwitchConfirm] = useState<SubtitleTrackOption | null>(
    null
  );
  const pendingTrackRebaseRef = useRef<{ alignment: SubtitleAlignment; mediaTime: number } | null>(
    null
  );
  const prevSubMetaRef = useRef<{
    mediaKey: string;
    subHash: string;
    sourceKey: string;
    alignment: SubtitleAlignment;
  } | null>(null);
  const lastDriftCheckAtRef = useRef<number>(0);
  const driftCheckInFlightRef = useRef<boolean>(false);

  const [embedPlaybackTime, setEmbedPlaybackTime] = useState(initialTime || 0);
  const embedPlaybackTimeRef = useRef(embedPlaybackTime);
  embedPlaybackTimeRef.current = embedPlaybackTime;
  const prevSourceResetKeyRef = useRef(`${sourceUrl}::${effectiveSourceTypeInitialPlaceholder()}`);
  function effectiveSourceTypeInitialPlaceholder(): string {
    return sourceType;
  }
  const [durationDisplay, setDurationDisplay] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const [autoNextCountdown, setAutoNextCountdown] = useState<number | null>(null);
  const [embedAutoClockActive, setEmbedAutoClockActive] = useState(false);
  const [videoError, setVideoError] = useState('');

  const [showManualLinkBox, setShowManualLinkBox] = useState(false);
  const [manualUrlInput, setManualUrlInput] = useState('');
  const [manualUrlError, setManualUrlError] = useState('');

  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [isViewportFullscreen, setIsViewportFullscreen] = useState(false);
  const [hudVisible, setHudVisible] = useState(true);
  const [osdText, setOsdText] = useState('');
  const osdTimerRef = useRef<number | null>(null);

  const showOsd = useCallback((text: string) => {
    setOsdText(text);
    if (osdTimerRef.current !== null) {
      window.clearTimeout(osdTimerRef.current);
    }
    osdTimerRef.current = window.setTimeout(() => {
      setOsdText('');
    }, 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (osdTimerRef.current !== null) {
        window.clearTimeout(osdTimerRef.current);
      }
    };
  }, []);

  const [frameBounds, setFrameBounds] = useState<VideoFrameBounds>({
    bottomOffsetPx: 52,
    horizontalInsetPx: 16,
  });

  const effectiveUrl = sourceUrl;
  const effectiveSourceType = sourceType;
  const sourceKey = computeSourceKey(effectiveUrl);
  const prevSourceKeyCarryRef = useRef(sourceKey);
  const effectiveSubUrl =
    selectedRemoteSubUrl ||
    subtitleUrl ||
    availableSubtitles.find((s) => s.lang === preferredSubLang)?.vttUrl ||
    availableSubtitles[0]?.vttUrl ||
    '';

  const persistAlignment = useCallback(
    (
      next: SubtitleAlignment,
      targetMediaKey = effectiveMediaKey,
      targetSubHash = subHash,
      targetSourceKey = sourceKey
    ) => {
      alignmentRef.current = next;
      setAlignment(next);
      if (!targetMediaKey || !targetSubHash || targetSubHash === 'empty') return;
      saveAlignmentToLocalStorage(targetMediaKey, targetSubHash, targetSourceKey, next);
      if (userId && isNonTrivialAlignment(next)) {
        void saveSubtitleAlignmentFirestore(
          userId,
          targetMediaKey,
          targetSubHash,
          targetSourceKey,
          next
        ).catch(() => {});
      }
    },
    [effectiveMediaKey, subHash, sourceKey, userId]
  );

  const applyOffsetOnly = useCallback(
    (nextOffsetSec: number, osdLabel?: string) => {
      const next = editAlignmentOffsetOnly(alignmentRef.current, nextOffsetSec);
      setAlignmentErrorMsg('');
      setPendingServerSuggestion(null);
      setCalibrationMessage('');
      persistAlignment(next);
      if (osdLabel) showOsd(osdLabel);
    },
    [persistAlignment, showOsd]
  );

  const handleMarkCalibrationPoint = useCallback(() => {
    if (cues.length === 0) return;
    const mediaTime =
      effectiveSourceType === 'video' ? videoRef.current?.currentTime ?? 0 : embedPlaybackTime;
    const mappedTime = mapMediaToCueTime(mediaTime, alignmentRef.current);
    const activeCue = findActiveOrNearestCueForCalibration(cues, mappedTime);
    if (!activeCue) {
      const msg = t(
        lang,
        'لا يوجد سطر ترجمة ظاهر حالياً — اضغط عند ظهور الجملة',
        'No subtitle cue on screen right now — press when a line appears'
      );
      setCalibrationMessage(msg);
      showOsd(msg);
      return;
    }

    const res = recordCalibrationPoint(alignmentRef.current, {
      cue: activeCue.start,
      media: mediaTime,
    });
    if (res.status === 'first_anchor') {
      persistAlignment(res.alignment);
      const msg = t(
        lang,
        'تم تسجيل النقطة الأولى — سجّل النقطة الثانية بعد 10 دقائق على الأقل',
        '1st point marked — mark the 2nd point at least 10 minutes apart'
      );
      setCalibrationMessage(msg);
      showOsd(msg);
      return;
    }
    if (res.status === 'need_ten_minutes') {
      const remMins = Math.ceil(res.remainingSec / 60);
      const msg = t(
        lang,
        `يلزم 10 دقائق على الأقل بين النقطتين (متبقي ${remMins} د)`,
        `Need at least 10 min between points (${remMins} min remaining)`
      );
      setCalibrationMessage(msg);
      showOsd(msg);
      return;
    }

    setAlignmentErrorMsg('');
    setPendingServerSuggestion(null);
    persistAlignment(res.alignment);
    const summary = formatCalibrationSummary(res.alignment, lang);
    setCalibrationMessage(summary);
    showOsd(summary);
  }, [cues, effectiveSourceType, embedPlaybackTime, lang, persistAlignment, showOsd]);

  const handleClearCalibration = useCallback(() => {
    const clean = createDefaultAlignment();
    setAlignmentErrorMsg('');
    setPendingServerSuggestion(null);
    setCalibrationMessage('');
    persistAlignment(clean);
    showOsd(t(lang, 'تم مسح المعايرة', 'Calibration cleared'));
  }, [lang, persistAlignment, showOsd]);

  const handleSelectConfirmedAlternativeTrack = useCallback(
    (track: SubtitleTrackOption) => {
      const curMediaT =
        effectiveSourceType === 'video' ? videoRef.current?.currentTime ?? 0 : embedPlaybackTime;
      pendingTrackRebaseRef.current = {
        alignment: alignmentRef.current,
        mediaTime: curMediaT,
      };
      setPendingTrackSwitchConfirm(null);
      setPendingServerSuggestion(null);
      setAlignmentErrorMsg('');
      setSubTrackError('');
      setSelectedRemoteSubUrl(track.vttUrl);
      setSubEnabled(true);
      setSubPromptAnswered(true);
      if (!track.isNaturalAlt) {
        onChangeSource(effectiveUrl, effectiveSourceType, track.vttUrl);
      }
      showOsd(
        t(
          lang,
          `تم التبديل إلى: ${track.releaseName || track.label}`,
          `Switched to: ${track.releaseName || track.label}`
        )
      );
    },
    [effectiveSourceType, embedPlaybackTime, effectiveUrl, lang, onChangeSource, showOsd]
  );

  const handleAutoResyncClick = useCallback(
    async (opts?: { allowSwitch?: boolean }) => {
      if (!onResyncSubtitles || isResyncingSubtitles) return;
      setSubPromptAnswered(true);
      setSubEnabled(true);
      setAlignmentErrorMsg('');
      const cueIntervals = cues.map((c) => ({ start: c.start, end: c.end }));
      const result = await onResyncSubtitles({
        cueIntervals,
        allowSwitch: Boolean(opts?.allowSwitch),
        hasManualAlignment: alignmentRef.current.source === 'manual',
      });

      if (result?.proposedAlternative && alignmentRef.current.source !== 'manual') {
        setPendingTrackSwitchConfirm(result.proposedAlternative);
        return;
      }

      if (!result || !result.ok || !Array.isArray(result.anchors) || result.anchors.length === 0) {
        const msg =
          result?.message ||
          t(
            lang,
            'تعذر الوصول إلى صوت البث من المصدر الحالي، تم الإبقاء على التوقيت كما هو.',
            'Could not reach stream audio from the current source; timing left unchanged.'
          );
        setAlignmentErrorMsg(msg);
        showOsd(msg);
        return;
      }

      const candidate: SubtitleAlignment = {
        offsetSec: result.offsetSec ?? 0,
        scale: result.scale ?? 1,
        anchors: result.anchors,
        source: 'auto',
        confidence: result.confidence ?? 0,
        residualSec: result.residualSec,
      };

      if (shouldAutoApplyServerAlignment(candidate, alignmentRef.current)) {
        setPendingServerSuggestion(null);
        setAlignmentErrorMsg('');
        setCalibrationMessage('');
        persistAlignment(candidate);
        showOsd(
          result.message ||
            t(lang, 'تمت محاذاة الترجمة مع الصوت.', 'Subtitles aligned with audio.')
        );
      } else {
        setPendingServerSuggestion({
          alignment: candidate,
          message:
            result.message ||
            t(
              lang,
              'تم إيجاد اقتراح للمحاذاة — يمكنك تطبيقه أو ضبط المعايرة يدوياً.',
              'Alignment suggestion ready — apply it or adjust calibration manually.'
            ),
        });
        showOsd(result.message);
      }
    },
    [onResyncSubtitles, isResyncingSubtitles, cues, lang, persistAlignment, showOsd]
  );

  const isFullscreenActive = isNativeFullscreen || isViewportFullscreen;

  const recomputeVideoFrameBounds = useCallback(() => {
    const box = viewportBoxRef.current;
    if (!box) return;
    const cw = box.clientWidth;
    const ch = box.clientHeight;
    if (!cw || !ch) return;

    const v = videoRef.current;
    const vw = v?.videoWidth || 0;
    const vh = v?.videoHeight || 0;

    let bottomBarPx = 0;
    let sideBarPx = 0;

    if (effectiveSourceType === 'video' && vw > 0 && vh > 0) {
      const containerAspect = cw / ch;
      const videoAspect = vw / vh;
      if (containerAspect > videoAspect) {
        // Pillarboxed (e.g. 4:3 anime inside 16:9 / fullscreen)
        const renderedW = ch * videoAspect;
        sideBarPx = Math.max(0, (cw - renderedW) / 2);
      } else {
        // Letterboxed (e.g. cinema 2.39:1 inside 16:9 or portrait fullscreen)
        const renderedH = cw / videoAspect;
        bottomBarPx = Math.max(0, (ch - renderedH) / 2);
      }
    }

    const controlsClearance =
      effectiveSourceType === 'video'
        ? isFullscreenActive && isPlaying && !hudVisible
          ? 24
          : 54
        : 44;

    setFrameBounds((prev) => {
      const nextBottom = Math.round(Math.max(bottomBarPx + 18, controlsClearance));
      const nextInset = Math.round(sideBarPx + 16);
      if (prev.bottomOffsetPx === nextBottom && prev.horizontalInsetPx === nextInset) {
        return prev;
      }
      return { bottomOffsetPx: nextBottom, horizontalInsetPx: nextInset };
    });
  }, [effectiveSourceType, isFullscreenActive, isPlaying, hudVisible]);

  const recomputeBoundsRef = useRef(recomputeVideoFrameBounds);
  recomputeBoundsRef.current = recomputeVideoFrameBounds;

  useEffect(() => {
    recomputeVideoFrameBounds();
    const box = viewportBoxRef.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => recomputeVideoFrameBounds());
    observer.observe(box);
    window.addEventListener('resize', recomputeVideoFrameBounds);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', recomputeVideoFrameBounds);
    };
  }, [recomputeVideoFrameBounds]);

  const wakeHud = useCallback(() => {
    setHudVisible(true);
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
    }
    hudTimerRef.current = window.setTimeout(() => {
      setHudVisible(false);
    }, 2200);
  }, []);

  useEffect(() => {
    if (isFullscreenActive) {
      wakeHud();
    } else if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
      setHudVisible(true);
    }
    return () => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
    };
  }, [isFullscreenActive, wakeHud]);

  // Close subtitle menu when clicking outside or pressing Escape
  useEffect(() => {
    if (!showSubMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        subMenuContainerRef.current &&
        !subMenuContainerRef.current.contains(e.target as Node)
      ) {
        setShowSubMenu(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowSubMenu(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [showSubMenu]);

  // Reset per episode/work (ask pre-play Arabic subtitle question for foreign content once per episode)
  useEffect(() => {
    setSelectedRemoteSubUrl('');
    lastWorkingSubUrlRef.current = '';
    failedSubUrlsRef.current.clear();
    setSubTrackError('');
    setShowSubMenu(false);
    setShowManualLinkBox(false);
    const alreadyAnswered =
      isArabicOrigin || answeredSubEpisodesRef.current.has(episodeSessionKey);
    userInitiatedPlayRef.current = false;
    setSubPromptAnswered(alreadyAnswered);
    subPromptAnsweredRef.current = alreadyAnswered;
    if (!alreadyAnswered) {
      setSubEnabled(true);
    } else if (isArabicOrigin) {
      setSubEnabled(false);
    }
    setAutoNextCountdown(null);
    setPendingServerSuggestion(null);
    setPendingTrackSwitchConfirm(null);
    setAlignmentErrorMsg('');
    setCalibrationMessage('');
    pendingTrackRebaseRef.current = null;
    prevSubMetaRef.current = null;
    lastDriftCheckAtRef.current = 0;
    driftCheckInFlightRef.current = false;
    const resetAlign = createDefaultAlignment();
    alignmentRef.current = resetAlign;
    setAlignment(resetAlign);
    setSubHash('empty');
    shouldResumeAfterReauthRef.current = false;
    preservedReauthTimeRef.current = null;
  }, [episodeSessionKey, isArabicOrigin]);

  // Carry over alignment when switching stream source quality (e.g. 4K -> 1080p) on the same subtitle track
  useEffect(() => {
    const prevSrcKey = prevSourceKeyCarryRef.current;
    if (prevSrcKey === sourceKey) return;
    prevSourceKeyCarryRef.current = sourceKey;
    if (!subHash || subHash === 'empty') return;

    const savedForNewSource = loadAlignmentFromLocalStorage(
      effectiveMediaKey,
      subHash,
      sourceKey
    );
    if (savedForNewSource) {
      alignmentRef.current = savedForNewSource;
      setAlignment(savedForNewSource);
      return;
    }

    if (isNonTrivialAlignment(alignmentRef.current)) {
      const carried = carryOverAlignmentForSourceSwitch(alignmentRef.current);
      persistAlignment(carried, effectiveMediaKey, subHash, sourceKey);
    }
  }, [sourceKey, effectiveMediaKey, subHash, persistAlignment]);

  // Async Firestore alignment sync/merge (never overwrites local manual calibration)
  useEffect(() => {
    if (!userId || !effectiveMediaKey || !subHash || subHash === 'empty') return;
    let cancelled = false;
    void loadSubtitleAlignmentFirestore(userId, effectiveMediaKey, subHash, sourceKey)
      .then((remote) => {
        if (cancelled || !remote) return;
        const current = alignmentRef.current;
        if (current.source === 'manual') return;
        if (remote.source === 'manual' || !isNonTrivialAlignment(current)) {
          alignmentRef.current = remote;
          setAlignment(remote);
          saveAlignmentToLocalStorage(effectiveMediaKey, subHash, sourceKey, remote);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [userId, effectiveMediaKey, subHash, sourceKey]);

  // Reset stream-level playback state whenever sourceUrl changes, while preserving re-auth resume position
  useEffect(() => {
    const nextResetKey = `${sourceUrl}::${effectiveSourceType}`;
    const sourceChanged = nextResetKey !== prevSourceResetKeyRef.current;
    prevSourceResetKeyRef.current = nextResetKey;

    if (shouldResumeAfterReauthRef.current || sessionStatus === 'expired') {
      setVideoError('');
      setEmbedAutoClockActive(false);
      setIsPlaying(false);
      setAutoNextCountdown(null);
      setPendingServerSuggestion(null);
      hasNativePostMessageTimeRef.current = false;

      if (sessionStatus === 'active' && Boolean(sourceUrl) && !isSearchingSources) {
        const resumePos =
          preservedReauthTimeRef.current !== null && preservedReauthTimeRef.current > 0
            ? preservedReauthTimeRef.current
            : lastKnownPlaybackTimeRef.current > 0
            ? lastKnownPlaybackTimeRef.current
            : initialTimeRef.current;
        pendingResumeTimeRef.current = resumePos;
        lastKnownPlaybackTimeRef.current = resumePos;
        setEmbedPlaybackTime(resumePos);
        shouldResumeAfterReauthRef.current = false;
        preservedReauthTimeRef.current = null;
      }
      return;
    }

    if (!sourceChanged && !sourceUrl) return;
    setVideoError('');
    setEmbedPlaybackTime(initialTime || 0);
    lastKnownPlaybackTimeRef.current = initialTime || 0;
    pendingResumeTimeRef.current = null;
    setEmbedAutoClockActive(false);
    setIsPlaying(false);
    setAutoNextCountdown(null);
    setPendingServerSuggestion(null);
    hasNativePostMessageTimeRef.current = false;
  }, [sourceUrl, effectiveSourceType, initialTime, isSearchingSources, sessionStatus]);

  // Pause & snapshot position when session expires; resume at same position once fresh sources arrive after re-auth
  useEffect(() => {
    const prev = prevSessionStatusRef.current;
    prevSessionStatusRef.current = sessionStatus;

    if (sessionStatus === 'expired' && prev !== 'expired') {
      const v = videoRef.current;
      let snap = lastKnownPlaybackTimeRef.current;
      if (v) {
        if (v.currentTime > 0) {
          snap = v.currentTime;
        }
        v.pause();
      } else if (embedPlaybackTimeRef.current > 0) {
        snap = embedPlaybackTimeRef.current;
      }
      lastKnownPlaybackTimeRef.current = snap;
      preservedReauthTimeRef.current = snap;
      shouldResumeAfterReauthRef.current = true;
    } else if (sessionStatus === 'active' && prev === 'expired') {
      setVideoError('');
      if (cues.length === 0 && effectiveSubUrl) {
        setSubReloadNonce((n) => n + 1);
      }
      if (shouldResumeAfterReauthRef.current && sourceUrl && !isSearchingSources) {
        shouldResumeAfterReauthRef.current = false;
        const resumePos =
          preservedReauthTimeRef.current !== null && preservedReauthTimeRef.current > 0
            ? preservedReauthTimeRef.current
            : lastKnownPlaybackTimeRef.current > 0
            ? lastKnownPlaybackTimeRef.current
            : initialTimeRef.current;
        preservedReauthTimeRef.current = null;
        pendingResumeTimeRef.current = resumePos;
        setPlaybackReloadNonce((n) => n + 1);
      }
    }
  }, [sessionStatus, sourceUrl, isSearchingSources, cues.length, effectiveSubUrl]);

  // Sync playbackRate to HTML5 video element
  useEffect(() => {
    if (videoRef.current && effectiveSourceType === 'video') {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, effectiveSourceType, effectiveUrl]);

  // Rate-limited (>= 60s) silent background audio/subtitle drift re-check
  useEffect(() => {
    if (
      effectiveSourceType !== 'video' ||
      !effectiveUrl ||
      isArabicOrigin ||
      !subEnabled ||
      cues.length < 8 ||
      !effectiveSubUrl ||
      !isPlaying ||
      !onResyncSubtitles ||
      alignment.source === 'manual'
    ) {
      return;
    }

    let cancelled = false;
    const elapsedSinceLast =
      lastDriftCheckAtRef.current === 0 ? DRIFT_RECHECK_INTERVAL_MS : Date.now() - lastDriftCheckAtRef.current;
    const delayMs =
      elapsedSinceLast >= DRIFT_RECHECK_INTERVAL_MS
        ? 2500
        : Math.max(2500, DRIFT_RECHECK_INTERVAL_MS - elapsedSinceLast);

    const timer = window.setTimeout(async () => {
      if (
        cancelled ||
        alignmentRef.current.source === 'manual' ||
        driftCheckInFlightRef.current
      ) {
        return;
      }
      driftCheckInFlightRef.current = true;
      lastDriftCheckAtRef.current = Date.now();
      try {
        const result = await onResyncSubtitles({
          cueIntervals: cues.map((c) => ({ start: c.start, end: c.end })),
          allowSwitch: false,
          hasManualAlignment: false,
          silent: true,
        });
        const latestAlignment = alignmentRef.current;
        if (cancelled || !result?.ok || !result.anchors) {
          return;
        }
        const candidate: SubtitleAlignment = {
          offsetSec: result.offsetSec ?? 0,
          scale: result.scale ?? 1,
          anchors: result.anchors,
          source: 'auto',
          confidence: result.confidence ?? 0,
          residualSec: result.residualSec,
        };
        if (!shouldAutoApplyServerAlignment(candidate, latestAlignment)) {
          return;
        }
        const curT = videoRef.current?.currentTime ?? 0;
        const delta = Math.abs(
          mapMediaToCueTime(curT, candidate) - mapMediaToCueTime(curT, alignmentRef.current)
        );
        if (delta > SILENT_DRIFT_MIN_DELTA_SEC) {
          persistAlignment(candidate);
        }
      } finally {
        driftCheckInFlightRef.current = false;
      }
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    effectiveSourceType,
    effectiveUrl,
    isArabicOrigin,
    subEnabled,
    cues,
    effectiveSubUrl,
    isPlaying,
    onResyncSubtitles,
    alignment.source,
    persistAlignment,
  ]);

  // Auto-next episode countdown timer
  useEffect(() => {
    if (autoNextCountdown === null) return;
    if (autoNextCountdown <= 0) {
      setAutoNextCountdown(null);
      onNextEpisode?.();
      return;
    }
    const timer = window.setTimeout(() => {
      setAutoNextCountdown((c) => (c !== null ? c - 1 : null));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [autoNextCountdown, onNextEpisode]);

  const formatPlaybackFailureMessage = useCallback(
    (err: unknown): string => {
      const errName = err instanceof Error ? err.name : '';
      const errMsg = err instanceof Error ? err.message : '';
      if (errName === 'NotAllowedError') {
        return t(
          lang,
          'منع المتصفح التشغيل التلقائي. اضغط "إعادة المحاولة" أو زر التشغيل لبدء العرض.',
          'Browser blocked autoplay. Press Retry Playback or Play to start.'
        );
      }
      if (errMsg) {
        return `${t(lang, 'تعذر بدء تشغيل الفيديو:', 'Could not start playback:')} ${errMsg}`;
      }
      return t(
        lang,
        'تعذر بدء تشغيل الفيديو. يمكنك إعادة المحاولة.',
        'Could not start video playback. Please retry.'
      );
    },
    [lang]
  );

  const attemptVideoPlayback = useCallback(async () => {
    const v = videoRef.current;
    if (!v || effectiveSourceType !== 'video') return;
    if (/^\/api\/stream\//i.test(effectiveUrl)) {
      const outcome = await refreshActiveSession();
      if (outcome === 'expired') {
        markSessionExpired();
        return;
      }
      if (outcome === 'network_error') {
        setVideoError(
          t(
            lang,
            'تعذر الاتصال بالخادم لتجهيز البث. حاول مجدداً.',
            'Could not reach the server to prepare playback. Please retry.'
          )
        );
        return;
      }
    }
    try {
      await v.play();
    } catch (err) {
      setVideoError(formatPlaybackFailureMessage(err));
    }
  }, [effectiveSourceType, effectiveUrl, lang, formatPlaybackFailureMessage]);

  const handleAnswerSubtitlePrompt = useCallback(
    async (enableSubs: boolean) => {
      if (isAnsweringSubPrompt) return;
      setIsAnsweringSubPrompt(true);
      userInitiatedPlayRef.current = true;
      answeredSubEpisodesRef.current.add(episodeSessionKey);
      setSubEnabled(enableSubs);
      setSubPromptAnswered(true);
      subPromptAnsweredRef.current = true;
      setVideoError('');
      try {
        await attemptVideoPlayback();
      } finally {
        setIsAnsweringSubPrompt(false);
      }
    },
    [isAnsweringSubPrompt, episodeSessionKey, attemptVideoPlayback]
  );

  const handleAnswerSubtitlePromptRef = useRef(handleAnswerSubtitlePrompt);
  handleAnswerSubtitlePromptRef.current = handleAnswerSubtitlePrompt;

  // Fullscreen & keyboard shortcuts
  const toggleFullscreen = useCallback(async () => {
    if (isNativeFullscreen) {
      try {
        await document.exitFullscreen();
      } catch {
        setIsNativeFullscreen(false);
      }
      return;
    }
    if (isViewportFullscreen) {
      setIsViewportFullscreen(false);
      return;
    }
    const wrapper = playerWrapperRef.current;
    if (wrapper && typeof wrapper.requestFullscreen === 'function') {
      try {
        await wrapper.requestFullscreen();
        return;
      } catch {
        // Fallback to viewport fullscreen when nested iframe blocks native fullscreen
      }
    }
    setIsViewportFullscreen(true);
  }, [isNativeFullscreen, isViewportFullscreen]);

  useEffect(() => {
    const onFsChange = () => {
      const fsEl = document.fullscreenElement;
      setIsNativeFullscreen(
        Boolean(
          fsEl &&
            (fsEl === playerWrapperRef.current || fsEl === iframeRef.current)
        )
      );
      window.setTimeout(recomputeVideoFrameBounds, 50);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (sessionStatus === 'expired' || showPrePlaySubPromptRef.current) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey
      ) {
        return;
      }

      const code = e.code;

      if (e.key === 'Escape' && isViewportFullscreen) {
        setIsViewportFullscreen(false);
        return;
      }

      if (code === 'KeyF') {
        e.preventDefault();
        toggleFullscreen();
        return;
      }

      if (code === 'KeyC') {
        e.preventDefault();
        setSubPromptAnswered(true);
        setSubEnabled((prev) => {
          const next = !prev;
          showOsd(next ? t(lang, 'الترجمة: مفعّلة', 'Subtitles: On') : t(lang, 'الترجمة: متوقفة', 'Subtitles: Off'));
          return next;
        });
        return;
      }

      if (code === 'BracketRight' && cues.length > 0) {
        e.preventDefault();
        const nextVal = Math.round((alignmentRef.current.offsetSec + 0.2) * 10) / 10;
        applyOffsetOnly(nextVal, `${t(lang, 'توقيت الترجمة:', 'Subtitle sync:')} ${formatOffsetLabel(nextVal, lang)}`);
        return;
      }

      if (code === 'BracketLeft' && cues.length > 0) {
        e.preventDefault();
        const nextVal = Math.round((alignmentRef.current.offsetSec - 0.2) * 10) / 10;
        applyOffsetOnly(nextVal, `${t(lang, 'توقيت الترجمة:', 'Subtitle sync:')} ${formatOffsetLabel(nextVal, lang)}`);
        return;
      }

      if (e.shiftKey && code === 'KeyN' && hasNextEpisode && onNextEpisode) {
        e.preventDefault();
        onNextEpisode();
        return;
      }
      if (e.shiftKey && code === 'KeyP' && hasPrevEpisode && onPrevEpisode) {
        e.preventDefault();
        onPrevEpisode();
        return;
      }

      const v = videoRef.current;
      if (effectiveSourceType !== 'video' || !v || !effectiveUrl) return;

      if (code === 'Space' || code === 'KeyK') {
        e.preventDefault();
        e.stopPropagation();
        if (!subPromptAnsweredRef.current) {
          setSubPromptAnswered(true);
        }
        if (v.paused || v.ended) {
          v.play().catch(() => {});
          showOsd(t(lang, 'تشغيل', 'Play'));
        } else {
          v.pause();
          showOsd(t(lang, 'إيقاف مؤقت', 'Pause'));
        }
        return;
      }

      if (code === 'ArrowRight' || code === 'KeyL') {
        e.preventDefault();
        e.stopPropagation();
        const step = code === 'KeyL' ? 10 : 5;
        const maxDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : v.currentTime + step;
        v.currentTime = Math.min(maxDur, v.currentTime + step);
        showOsd(`+${step} ${t(lang, 'ث', 's')}`);
        return;
      }

      if (code === 'ArrowLeft' || code === 'KeyJ') {
        e.preventDefault();
        e.stopPropagation();
        const step = code === 'KeyJ' ? 10 : 5;
        v.currentTime = Math.max(0, v.currentTime - step);
        showOsd(`-${step} ${t(lang, 'ث', 's')}`);
        return;
      }

      if (code === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        v.muted = false;
        v.volume = Math.min(1, Number((v.volume + 0.1).toFixed(2)));
        showOsd(`${t(lang, 'الصوت', 'Volume')} ${Math.round(v.volume * 100)}%`);
        return;
      }

      if (code === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        v.volume = Math.max(0, Number((v.volume - 0.1).toFixed(2)));
        showOsd(v.volume === 0 ? t(lang, 'كتم الصوت', 'Muted') : `${t(lang, 'الصوت', 'Volume')} ${Math.round(v.volume * 100)}%`);
        return;
      }

      if (code === 'KeyM') {
        e.preventDefault();
        e.stopPropagation();
        v.muted = !v.muted;
        showOsd(v.muted ? t(lang, 'كتم الصوت', 'Muted') : `${t(lang, 'الصوت', 'Volume')} ${Math.round(v.volume * 100)}%`);
        return;
      }

      if (/^Digit[0-9]$/.test(code) && Number.isFinite(v.duration) && v.duration > 0) {
        e.preventDefault();
        const pct = parseInt(code.replace('Digit', ''), 10) * 10;
        v.currentTime = (v.duration * pct) / 100;
        showOsd(`${pct}%`);
      }
    };

    document.addEventListener('fullscreenchange', onFsChange);
    // Capture phase prevents native <video controls> Space/Arrow focus double-triggering
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [
    isViewportFullscreen,
    toggleFullscreen,
    recomputeVideoFrameBounds,
    effectiveSourceType,
    effectiveUrl,
    hasNextEpisode,
    hasPrevEpisode,
    onNextEpisode,
    onPrevEpisode,
    showOsd,
    cues.length,
    applyOffsetOnly,
    sessionStatus,
  ]);

  // Focus trap + focus containment inside session-expired modal while open
  useEffect(() => {
    if (sessionStatus !== 'expired') return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const focusModal = () => {
      if (reauthButtonRef.current && !reauthButtonRef.current.disabled) {
        reauthButtonRef.current.focus();
      } else {
        expiredModalRef.current?.focus();
      }
    };
    const rafId = window.requestAnimationFrame(focusModal);

    const onTrapKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key !== 'Tab') return;
      const modalEl = expiredModalRef.current;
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

    const onTrapFocusIn = (e: FocusEvent) => {
      const modalEl = expiredModalRef.current;
      if (!modalEl) return;
      const target = e.target as Node | null;
      if (target && !modalEl.contains(target)) {
        e.stopPropagation();
        focusModal();
      }
    };

    document.addEventListener('keydown', onTrapKeyDown, true);
    document.addEventListener('focusin', onTrapFocusIn, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', onTrapKeyDown, true);
      document.removeEventListener('focusin', onTrapFocusIn, true);
      if (prevFocused && prevFocused.isConnected && typeof prevFocused.focus === 'function') {
        prevFocused.focus();
      }
    };
  }, [sessionStatus]);

  useEffect(() => {
    if (sessionStatus === 'expired' && !isReauthenticatingSession) {
      const rafId = window.requestAnimationFrame(() => {
        reauthButtonRef.current?.focus();
      });
      return () => window.cancelAnimationFrame(rafId);
    }
  }, [sessionStatus, isReauthenticatingSession]);

  const showPrePlaySubPrompt =
    !isArabicOrigin &&
    Boolean(effectiveUrl) &&
    !subPromptAnswered &&
    !answeredSubEpisodesRef.current.has(episodeSessionKey) &&
    !videoError;

  const showPrePlaySubPromptRef = useRef(showPrePlaySubPrompt);
  showPrePlaySubPromptRef.current = showPrePlaySubPrompt;

  // Focus trap + Escape handling for pre-play subtitle confirmation modal
  useEffect(() => {
    if (!showPrePlaySubPrompt || sessionStatus === 'expired') return;
    const prevFocused = document.activeElement as HTMLElement | null;
    const focusModal = () => {
      if (prePlayConfirmBtnRef.current && !prePlayConfirmBtnRef.current.disabled) {
        prePlayConfirmBtnRef.current.focus();
      } else {
        prePlayDialogRef.current?.focus();
      }
    };
    const rafId = window.requestAnimationFrame(focusModal);

    const onTrapKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        void handleAnswerSubtitlePromptRef.current(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const modalEl = prePlayDialogRef.current;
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

    const onTrapFocusIn = (e: FocusEvent) => {
      const modalEl = prePlayDialogRef.current;
      if (!modalEl) return;
      const target = e.target as Node | null;
      if (target && !modalEl.contains(target)) {
        e.stopPropagation();
        focusModal();
      }
    };

    document.addEventListener('keydown', onTrapKeyDown, true);
    document.addEventListener('focusin', onTrapFocusIn, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', onTrapKeyDown, true);
      document.removeEventListener('focusin', onTrapFocusIn, true);
      if (prevFocused && prevFocused.isConnected && typeof prevFocused.focus === 'function') {
        prevFocused.focus();
      }
    };
  }, [showPrePlaySubPrompt, sessionStatus]);

  // Fetch & decode verified automatic subtitles
  useEffect(() => {
    if (!effectiveSubUrl) {
      setCues([]);
      return;
    }
    const normalizedFetchUrl = normalizeSubtitleFetchUrl(effectiveSubUrl);
    const timeoutMs = normalizedFetchUrl.includes('/api/subtitles/natural') ? 65_000 : 20_000;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
    let cancelled = false;
    setSubLoading(true);
    // Authenticated wrapper: the track fetch carries the bearer token like every other API call.
    // A failing subtitle file never flips the app to session-expired, it just keeps the old track.
    apiFetch(normalizedFetchUrl, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error('__SUBTITLE_FETCH_FAILED__');
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        return decodeSubtitleBytes(buf);
      })
      .then((text) => {
        if (cancelled) return;
        const parsed = text ? parseSubtitleCues(text) : [];
        if (parsed.length > 0) {
          lastWorkingSubUrlRef.current = effectiveSubUrl;
          failedSubUrlsRef.current.delete(effectiveSubUrl);
          setSubTrackError('');
          setPendingServerSuggestion(null);
          setAlignmentErrorMsg('');
          setCalibrationMessage('');

          const nextSubHash = computeSubHash(parsed);
          const curSourceKey = computeSourceKey(effectiveUrl);
          const savedLocal = loadAlignmentFromLocalStorage(
            effectiveMediaKey,
            nextSubHash,
            curSourceKey
          );
          let nextAlignment: SubtitleAlignment;
          let shouldSaveCarried = false;
          if (savedLocal) {
            nextAlignment = savedLocal;
          } else if (pendingTrackRebaseRef.current) {
            nextAlignment = rebaseAlignmentForTrackSwitch(
              pendingTrackRebaseRef.current.alignment,
              pendingTrackRebaseRef.current.mediaTime
            );
            shouldSaveCarried = isNonTrivialAlignment(nextAlignment);
          } else if (
            prevSubMetaRef.current &&
            prevSubMetaRef.current.mediaKey === effectiveMediaKey &&
            prevSubMetaRef.current.subHash === nextSubHash &&
            prevSubMetaRef.current.sourceKey !== curSourceKey &&
            isNonTrivialAlignment(prevSubMetaRef.current.alignment)
          ) {
            nextAlignment = carryOverAlignmentForSourceSwitch(prevSubMetaRef.current.alignment);
            shouldSaveCarried = isNonTrivialAlignment(nextAlignment);
          } else {
            nextAlignment = createDefaultAlignment();
          }

          pendingTrackRebaseRef.current = null;
          prevSubMetaRef.current = {
            mediaKey: effectiveMediaKey,
            subHash: nextSubHash,
            sourceKey: curSourceKey,
            alignment: nextAlignment,
          };
          alignmentRef.current = nextAlignment;
          setAlignment(nextAlignment);
          setSubHash(nextSubHash);
          if (shouldSaveCarried) {
            saveAlignmentToLocalStorage(effectiveMediaKey, nextSubHash, curSourceKey, nextAlignment);
          }
          setCues(parsed);
        } else {
          failedSubUrlsRef.current.add(effectiveSubUrl);
          if (lastWorkingSubUrlRef.current && effectiveSubUrl !== lastWorkingSubUrlRef.current) {
            setSelectedRemoteSubUrl(lastWorkingSubUrlRef.current);
            const msg = t(
              lang,
              'تعذر قراءة ملف الترجمة المختار — تم الإبقاء على الترجمة الحالية.',
              'Could not read the selected subtitle file — kept current track.'
            );
            setSubTrackError(msg);
            showOsd(msg);
          } else {
            const msg = t(
              lang,
              'تعذر قراءة ملف الترجمة المختار. اختر ملف ترجمة آخر من القائمة.',
              'Could not read the selected subtitle file. Please choose another subtitle source.'
            );
            setCues([]);
            setSubHash('empty');
            setSubTrackError(msg);
            showOsd(msg);
          }
        }
      })
      .catch((err) => {
        if (cancelled) return;
        failedSubUrlsRef.current.add(effectiveSubUrl);
        const isAbort = err instanceof DOMException && err.name === 'AbortError';
        if (lastWorkingSubUrlRef.current && effectiveSubUrl !== lastWorkingSubUrlRef.current) {
          const msg = isAbort
            ? t(
                lang,
                'استغرق تجهيز الترجمة البديلة وقتاً طويلاً — تم الإبقاء على الترجمة الحالية.',
                'Preparing subtitle timed out — kept current track.'
              )
            : t(
                lang,
                'تعذر قراءة ملف الترجمة المختار — تم الإبقاء على الترجمة الحالية.',
                'Could not read the selected subtitle file — kept current track.'
              );
          setSelectedRemoteSubUrl(lastWorkingSubUrlRef.current);
          setSubTrackError(msg);
          showOsd(msg);
        } else {
          const msg = isAbort
            ? t(
                lang,
                'استغرق تحميل ملف الترجمة وقتاً طويلاً. اختر ملف ترجمة آخر من القائمة.',
                'Subtitle download timed out. Please choose another subtitle source.'
              )
            : t(
                lang,
                'تعذر قراءة ملف الترجمة المختار. اختر ملف ترجمة آخر من القائمة.',
                'Could not read the selected subtitle file. Please choose another subtitle source.'
              );
          setSubTrackError(msg);
          setCues([]);
          setSubHash('empty');
          showOsd(msg);
        }
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
        if (!cancelled) setSubLoading(false);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [effectiveSubUrl, effectiveMediaKey, effectiveUrl, showOsd, lang, subReloadNonce]);

  // Direct / HLS <video> setup — strictly tied ONLY to [effectiveUrl, effectiveSourceType, playbackReloadNonce] so pause/play/fullscreen/HUD never destroy the buffer
  useEffect(() => {
    const v = videoRef.current;
    if (!v || effectiveSourceType !== 'video' || !effectiveUrl) {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      return;
    }

    if (sessionStatus === 'expired') {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      return;
    }

    let cancelled = false;
    let mediaRecoverAttempted = false;
    let networkRecoverAttempts = 0;

    const onReady = () => {
      if (cancelled) return;
      v.playbackRate = playbackRateRef.current;
      const resumeAt =
        pendingResumeTimeRef.current !== null
          ? pendingResumeTimeRef.current
          : initialTimeRef.current;
      pendingResumeTimeRef.current = null;
      if (resumeAt > 1 && Math.abs(v.currentTime - resumeAt) > 2) {
        v.currentTime = resumeAt;
      }
      if (v.duration && Number.isFinite(v.duration)) {
        setDurationDisplay(v.duration);
      }
      recomputeBoundsRef.current();
      if (subPromptAnsweredRef.current) {
        v.play().catch((err) => {
          if (cancelled) return;
          const errName = err instanceof Error ? err.name : '';
          if (errName === 'AbortError') return;
          if (errName === 'NotAllowedError' && !userInitiatedPlayRef.current) return;
          setVideoError(formatPlaybackFailureMessage(err));
        });
      }
    };

    const startPlaybackPipeline = async () => {
      setVideoError('');
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }

      if (/^\/api\/stream\//i.test(effectiveUrl)) {
        const outcome = await refreshActiveSession();
        if (cancelled) return;
        if (outcome === 'expired') {
          if (v.currentTime > 0) {
            lastKnownPlaybackTimeRef.current = v.currentTime;
          }
          shouldResumeAfterReauthRef.current = true;
          return;
        }
        if (outcome === 'network_error') {
          setVideoError(
            t(
              lang,
              'حدث خطأ في الشبكة أثناء التحقق من الجلسة. حاول مجدداً.',
              'Network error while checking your session. Please retry.'
            )
          );
          return;
        }
      }

      if (cancelled) return;

      if (isHlsUrl(effectiveUrl)) {
        if (Hls.isSupported()) {
          const hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            startFragPrefetch: true,
            maxBufferLength: 60,
            maxMaxBufferLength: 120,
            backBufferLength: 30,
            fragLoadingTimeOut: 20000,
            fragLoadingMaxRetry: 6,
            fragLoadingRetryDelay: 400,
            fragLoadingMaxRetryTimeout: 12000,
            manifestLoadingMaxRetry: 4,
            levelLoadingMaxRetry: 4,
            nudgeMaxRetry: 8,
            xhrSetup: (xhr) => {
              xhr.withCredentials = true;
            },
          });
          hlsRef.current = hls;
          hls.loadSource(effectiveUrl);
          hls.attachMedia(v);
          hls.on(Hls.Events.MANIFEST_PARSED, onReady);
          hls.on(Hls.Events.ERROR, (_evt, data) => {
            const httpStatus = Number(
              data?.response?.code ??
                (data?.networkDetails as { status?: number } | undefined)?.status ??
                0
            );
            if (httpStatus === 401) {
              if (v.currentTime > 0) {
                lastKnownPlaybackTimeRef.current = v.currentTime;
              }
              shouldResumeAfterReauthRef.current = true;
              hls.destroy();
              hlsRef.current = null;
              markSessionExpired();
              return;
            }
            if (!data.fatal) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRecoverAttempts < 2) {
              networkRecoverAttempts += 1;
              hls.startLoad();
              return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !mediaRecoverAttempted) {
              mediaRecoverAttempted = true;
              hls.recoverMediaError();
              return;
            }
            const switched = onFailoverRef.current?.(effectiveUrl);
            if (switched) {
              showOsd(t(lang, 'تعذر هذا السيرفر — جاري التبديل لمصدر بديل...', 'Server failed — switching to backup stream...'));
            } else {
              setVideoError(
                t(
                  lang,
                  'حدث خطأ في الشبكة أو تعذر تشغيل هذا البث من المزود الحالي.',
                  'Playback failed due to a network or upstream stream error.'
                )
              );
            }
          });
          return;
        }
        if (v.canPlayType('application/vnd.apple.mpegurl')) {
          v.src = effectiveUrl;
        } else {
          setVideoError(t(lang, 'المتصفح لا يدعم تشغيل بث M3U8 مباشرة.', 'Your browser does not support M3U8 playback natively.'));
        }
      } else {
        v.src = effectiveUrl;
      }

      v.addEventListener('loadedmetadata', onReady);
    };

    void startPlaybackPipeline();

    return () => {
      cancelled = true;
      v.removeEventListener('loadedmetadata', onReady);
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [effectiveUrl, effectiveSourceType, playbackReloadNonce, sessionStatus, lang, showOsd]);

  // PostMessage time listener for fallback embeds if direct video wasn't available
  useEffect(() => {
    if (effectiveSourceType === 'video' || !effectiveUrl) return;

    const saveThrottled = (pos: number, dur: number, force = false) => {
      const now = Date.now();
      if ((force || now - lastProgressSaveRef.current > 6000) && pos > 3) {
        lastProgressSaveRef.current = now;
        onProgressRef.current?.(pos, dur);
      }
    };

    let lastObservedPostTime = -1;

    const handleMessage = (event: MessageEvent) => {
      try {
        const raw = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (!raw || typeof raw !== 'object') return;

        // VidLink MEDIA_DATA payload ({ type: 'MEDIA_DATA', data: { [id]: { progress: { watched, duration } } } })
        if (raw.type === 'MEDIA_DATA' && raw.data && typeof raw.data === 'object') {
          const entry = Object.values(raw.data).find(
            (v: any) => v && typeof v === 'object' && v.progress && typeof v.progress.watched === 'number'
          ) as { progress?: { watched?: number; duration?: number } } | undefined;
          if (entry?.progress && typeof entry.progress.watched === 'number') {
            const watched = entry.progress.watched;
            const dur = Number(entry.progress.duration || durationDisplay || 1440);
            hasNativePostMessageTimeRef.current = true;
            setEmbedAutoClockActive(false);
            setEmbedPlaybackTime(watched);
            if (dur > 0) setDurationDisplay(dur);
            const advancing = lastObservedPostTime >= 0 && watched > lastObservedPostTime + 0.05;
            lastObservedPostTime = watched;
            setIsPlaying(advancing || watched > 0.5 && advancing);
            saveThrottled(watched, dur);
            return;
          }
        }

        // VidZee / standard PLAYER_EVENT payload
        if (raw.type === 'PLAYER_EVENT' && raw.data && typeof raw.data === 'object') {
          const evName = String(raw.data.event || '').toLowerCase();
          const tVal = Number(raw.data.currentTime ?? raw.data.time ?? raw.data.seconds);
          const durVal = Number(raw.data.duration || durationDisplay || 1440);
          hasNativePostMessageTimeRef.current = true;
          setEmbedAutoClockActive(false);
          if (Number.isFinite(tVal) && tVal >= 0) {
            setEmbedPlaybackTime(tVal);
            saveThrottled(tVal, durVal);
          }
          if (durVal > 0 && Number.isFinite(durVal)) setDurationDisplay(durVal);
          if (evName === 'play' || evName === 'timeupdate' || evName === 'playing') {
            setIsPlaying(true);
          } else if (evName === 'pause' || evName === 'ended' || evName === 'waiting') {
            setIsPlaying(false);
          }
          return;
        }

        const timeCandidate =
          raw.currentTime ?? raw.time ?? raw.seconds ?? raw.data?.currentTime ?? raw.data?.seconds;
        if (typeof timeCandidate === 'number' && Number.isFinite(timeCandidate) && timeCandidate >= 0) {
          hasNativePostMessageTimeRef.current = true;
          setEmbedAutoClockActive(false);
          setEmbedPlaybackTime(timeCandidate);
          if (typeof raw.paused === 'boolean') {
            setIsPlaying(!raw.paused);
          } else if (typeof raw.playing === 'boolean') {
            setIsPlaying(raw.playing);
          } else {
            const advancing = lastObservedPostTime >= 0 && timeCandidate > lastObservedPostTime + 0.05;
            lastObservedPostTime = timeCandidate;
            setIsPlaying(advancing);
          }
          const durCandidate = Number(raw.duration ?? raw.data?.duration ?? durationDisplay ?? 1440);
          if (durCandidate > 0) setDurationDisplay(durCandidate);
          saveThrottled(timeCandidate, durCandidate);
        }
      } catch {
        // ignore non-JSON messages
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [effectiveSourceType, effectiveUrl, durationDisplay]);

  const handleIframeLoad = () => {
    if (effectiveSourceType === 'embed') {
      if (!hasNativePostMessageTimeRef.current) {
        setEmbedAutoClockActive(true);
        setIsPlaying(true);
      }
    }
  };

  // Automatic subtitle clock for embed iframes (native <video> sync runs isolated in AutoSubtitleLayer)
  useEffect(() => {
    if (effectiveSourceType === 'video' || !isPlaying) return;
    if (hasNativePostMessageTimeRef.current) {
      const timer = window.setInterval(() => {
        setEmbedPlaybackTime((prev) => prev + 0.05);
      }, 50);
      return () => window.clearInterval(timer);
    }
  }, [effectiveSourceType, isPlaying]);

  useEffect(() => {
    if (
      effectiveSourceType !== 'embed' ||
      !embedAutoClockActive ||
      !isPlaying ||
      hasNativePostMessageTimeRef.current
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      setEmbedPlaybackTime((prev) => {
        const next = prev + 0.1;
        const now = Date.now();
        if (now - lastProgressSaveRef.current > 12000 && next > 10) {
          lastProgressSaveRef.current = now;
          onProgressRef.current?.(next, durationDisplay || 1440);
        }
        return next;
      });
    }, 100);
    return () => window.clearInterval(timer);
  }, [effectiveSourceType, embedAutoClockActive, isPlaying, durationDisplay]);

  const subSizeClass =
    subSize === 'lg'
      ? 'text-lg sm:text-2xl'
      : subSize === 'sm'
      ? 'text-xs sm:text-sm'
      : 'text-sm sm:text-lg';

  const handleSubmitManualLink = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualUrlInput.trim();
    if (!trimmed) {
      setManualUrlError(
        t(
          lang,
          'أدخل رابط البث أو التشغيل أولاً.',
          'Enter a stream URL first.'
        )
      );
      return;
    }
    let isValid = trimmed.startsWith('/api/stream/');
    if (!isValid) {
      try {
        const parsed = new URL(trimmed);
        isValid = parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        isValid = false;
      }
    }
    if (!isValid) {
      setManualUrlError(
        t(
          lang,
          'رابط غير صالح. أدخل رابطاً يبدأ بـ http:// أو https://',
          'Invalid URL. Enter a link starting with http:// or https://'
        )
      );
      return;
    }
    setManualUrlError('');
    const norm = normalizeVideoSource(trimmed);
    onChangeSource(norm.url, norm.sourceType);
    setManualUrlInput('');
    setShowManualLinkBox(false);
  };

  const nextAlternateSubtitle = availableSubtitles.find(
    (s) => s.vttUrl && s.vttUrl !== effectiveSubUrl && !failedSubUrlsRef.current.has(s.vttUrl)
  );

  const handleSelectAlternativeSubtitle = useCallback(() => {
    if (!nextAlternateSubtitle) {
      setShowSubMenu(true);
      return;
    }
    const curMediaT =
      effectiveSourceType === 'video' ? videoRef.current?.currentTime ?? 0 : embedPlaybackTime;
    pendingTrackRebaseRef.current = {
      alignment: alignmentRef.current,
      mediaTime: curMediaT,
    };
    setSubTrackError('');
    setSelectedRemoteSubUrl(nextAlternateSubtitle.vttUrl);
    setSubEnabled(true);
    setSubPromptAnswered(true);
    if (!nextAlternateSubtitle.isNaturalAlt) {
      onChangeSource(effectiveUrl, effectiveSourceType, nextAlternateSubtitle.vttUrl);
    }
  }, [nextAlternateSubtitle, onChangeSource, effectiveUrl, effectiveSourceType, embedPlaybackTime]);

  return (
    <div className="w-full rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-black shadow-[0_24px_80px_rgba(0,0,0,0.85)]">
      {/* Fullscreenable Theater Container (Edge-to-Edge Video + In-Frame Subtitles + Auto-Hiding HUD) */}
      <div
        ref={playerWrapperRef}
        onMouseMove={isFullscreenActive ? wakeHud : undefined}
        onTouchStart={isFullscreenActive ? wakeHud : undefined}
        onDoubleClick={(e) => {
          if (effectiveSourceType !== 'video') {
            e.preventDefault();
            toggleFullscreen();
          }
        }}
        className={
          isViewportFullscreen
            ? 'fixed inset-0 z-50 h-screen w-screen overflow-hidden bg-black'
            : isNativeFullscreen
            ? 'relative h-full w-full overflow-hidden bg-black'
            : 'relative w-full overflow-hidden rounded-t-[var(--nyxo-radius-card)] bg-black'
        }
      >
        {/* Edge Reveal Sensor & Floating Auto-Hiding Fullscreen HUD */}
        {isFullscreenActive && sessionStatus !== 'expired' && (
          <>
            <div
              onMouseEnter={wakeHud}
              onMouseMove={wakeHud}
              className="absolute inset-x-0 top-0 z-40 h-6"
            />
            <div
              onMouseEnter={wakeHud}
              className={`absolute inset-x-0 top-0 z-30 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-b from-black/90 via-black/55 to-transparent pt-[max(0.75rem,env(safe-area-inset-top))] ps-[max(1rem,env(safe-area-inset-left))] pe-[max(1rem,env(safe-area-inset-right))] pb-3 transition-opacity duration-300 sm:flex-nowrap sm:gap-3 ${
                hudVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2 text-xs text-zinc-200">
                <span className="truncate font-bold text-white">{title}</span>
                {episodeBadge && (
                  <span className="shrink-0 text-zinc-400">· {episodeBadge}</span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                {hasPrevEpisode && onPrevEpisode && (
                  <button
                    type="button"
                    onClick={onPrevEpisode}
                    className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-zinc-700 bg-black/80 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-sm hover:border-white"
                  >
                    {lang === 'ar' ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronLeft className="h-3.5 w-3.5" />}
                    <span>{t(lang, 'السابقة', 'Previous')}</span>
                  </button>
                )}
                {hasNextEpisode && onNextEpisode && (
                  <button
                    type="button"
                    onClick={onNextEpisode}
                    className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-zinc-700 bg-black/80 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-sm hover:border-white"
                  >
                    <span>{t(lang, 'التالية', 'Next')}</span>
                    {lang === 'ar' ? <ChevronLeft className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  </button>
                )}
                {cues.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() => setSubEnabled((v) => !v)}
                      className={`min-h-[40px] rounded-lg border px-3 py-1.5 text-xs font-medium backdrop-blur-sm transition ${
                        subEnabled
                          ? 'border-white bg-white text-black'
                          : 'border-zinc-700 bg-black/80 text-zinc-200 hover:border-white'
                      }`}
                    >
                      {t(lang, 'الترجمة', 'Subtitles')}
                    </button>
                    {onResyncSubtitles && !isArabicOrigin && (
                      <button
                        type="button"
                        disabled={isResyncingSubtitles}
                        onClick={() => void handleAutoResyncClick()}
                        className="inline-flex min-h-[40px] items-center gap-1 rounded-lg border border-zinc-700 bg-black/80 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-sm transition hover:border-white disabled:opacity-50"
                        title={t(lang, 'محاذاة الترجمة مع الصوت', 'Align subtitles with stream audio')}
                      >
                        {isResyncingSubtitles ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Wand2 className="h-3.5 w-3.5" />
                        )}
                        <span>{t(lang, 'محاذاة مع الصوت', 'Align with audio')}</span>
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  onClick={toggleFullscreen}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-[color:var(--nyxo-accent)] px-3 py-1.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] hover:bg-[color:var(--nyxo-accent-hover)]"
                >
                  <Minimize2 className="h-3.5 w-3.5" />
                  <span>{t(lang, 'تصغير', 'Exit Fullscreen')}</span>
                </button>
              </div>
            </div>
          </>
        )}

        {/* Full-Bleed Video Viewport */}
        <div
          ref={viewportBoxRef}
          className={`relative w-full bg-black ${
            isFullscreenActive ? 'h-full' : 'aspect-video'
          }`}
        >
          <div
            aria-hidden={sessionStatus === 'expired' || showPrePlaySubPrompt}
            inert={sessionStatus === 'expired' || showPrePlaySubPrompt}
            className={`h-full w-full ${
              sessionStatus === 'expired' ? 'pointer-events-none select-none opacity-35' : ''
            }`}
          >
          {effectiveSourceType === 'video' && effectiveUrl ? (
            <>
              <video
                ref={videoRef}
                controls
                playsInline
                controlsList="nofullscreen noplaybackrate"
                crossOrigin="anonymous"
                onLoadedMetadata={recomputeVideoFrameBounds}
                onDoubleClick={(e) => {
                  e.preventDefault();
                  toggleFullscreen();
                }}
                onError={() => {
                  if (hlsRef.current) return;
                  const v = videoRef.current;
                  if (v && v.currentTime > 0) {
                    lastKnownPlaybackTimeRef.current = v.currentTime;
                  }
                  if (/^\/api\/stream\//i.test(effectiveUrl)) {
                    void refreshActiveSession({ force: true }).then((outcome) => {
                      if (outcome === 'expired') {
                        shouldResumeAfterReauthRef.current = true;
                        return;
                      }
                      const switched = onFailoverRef.current?.(effectiveUrl);
                      if (switched) {
                        showOsd(t(lang, 'تعذر هذا السيرفر — جاري التبديل لمصدر بديل...', 'Server failed — switching to backup stream...'));
                      } else {
                        setVideoError(
                          t(
                            lang,
                            'حدث خطأ في الشبكة أو تعذر تشغيل هذا البث مباشرة.',
                            'Playback failed due to a network or upstream error.'
                          )
                        );
                      }
                    });
                    return;
                  }
                  const switched = onFailoverRef.current?.(effectiveUrl);
                  if (switched) {
                    showOsd(t(lang, 'تعذر هذا السيرفر — جاري التبديل لمصدر بديل...', 'Server failed — switching to backup stream...'));
                  } else if (!videoError) {
                    setVideoError(
                      t(
                        lang,
                        'حدث خطأ في الشبكة أو تعذر تشغيل هذا البث مباشرة.',
                        'Direct playback failed due to a network or stream error.'
                      )
                    );
                  }
                }}
                className="h-full w-full bg-black object-contain"
                onPlay={() => {
                  setIsPlaying(true);
                  setAutoNextCountdown(null);
                }}
                onPause={() => {
                  setIsPlaying(false);
                  if (videoRef.current) {
                    if (videoRef.current.currentTime > 0) {
                      lastKnownPlaybackTimeRef.current = videoRef.current.currentTime;
                    }
                    onProgressRef.current?.(
                      videoRef.current.currentTime,
                      videoRef.current.duration || 0
                    );
                  }
                }}
                onEnded={() => {
                  setIsPlaying(false);
                  if (videoRef.current) {
                    onProgressRef.current?.(
                      videoRef.current.duration || videoRef.current.currentTime,
                      videoRef.current.duration || 0
                    );
                  }
                  if (hasNextEpisode && onNextEpisode) {
                    setAutoNextCountdown(5);
                  }
                }}
                onTimeUpdate={() => {
                  const v = videoRef.current;
                  if (!v) return;
                  if (v.currentTime > 0) {
                    lastKnownPlaybackTimeRef.current = v.currentTime;
                  }
                  const now = Date.now();
                  if (now - lastProgressSaveRef.current > 5000) {
                    lastProgressSaveRef.current = now;
                    onProgressRef.current?.(v.currentTime, v.duration || 0);
                  }
                }}
              />

              {videoError && sessionStatus !== 'expired' && (
                <div
                  role="alert"
                  className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-black/90 p-6 text-center"
                >
                  <AlertCircle className="h-8 w-8 text-white" />
                  <p className="max-w-md text-xs leading-relaxed text-zinc-200">{videoError}</p>
                  {isSearchingSources && (
                    <p className="inline-flex items-center gap-2 text-xs font-semibold text-zinc-300">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>{t(lang, 'جاري البحث عن مصادر بث بديلة...', 'Searching for working stream sources...')}</span>
                    </p>
                  )}
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setVideoError('');
                        if (
                          effectiveSourceType === 'video' &&
                          videoRef.current &&
                          videoRef.current.readyState >= 2 &&
                          !videoRef.current.error
                        ) {
                          void attemptVideoPlayback();
                        } else {
                          setPlaybackReloadNonce((n) => n + 1);
                        }
                      }}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-xs font-bold text-black hover:bg-zinc-200"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" />
                      <span>{t(lang, 'إعادة المحاولة', 'Retry Playback')}</span>
                    </button>
                    {onSearchSources && (
                      <button
                        type="button"
                        disabled={isSearchingSources}
                        onClick={onSearchSources}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-white hover:border-white disabled:cursor-wait disabled:opacity-70"
                      >
                        {isSearchingSources ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {isSearchingSources
                            ? t(lang, 'جاري البحث عن مصادر البث...', 'Searching for sources...')
                            : t(lang, 'إعادة البحث عن بث شغال', 'Re-search Working Stream')}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setVideoError('')}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-zinc-700 px-4 py-2 text-xs text-zinc-200 hover:border-white"
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>{t(lang, 'إغلاق', 'Dismiss')}</span>
                    </button>
                    <a
                      href={effectiveUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-zinc-700 px-4 py-2 text-xs text-zinc-200 hover:border-white"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>{t(lang, 'فتح الرابط', 'Open Link')}</span>
                    </a>
                  </div>
                </div>
              )}
            </>
          ) : effectiveUrl ? (
            <iframe
              ref={iframeRef}
              src={effectiveUrl}
              onLoad={handleIframeLoad}
              title={title}
              allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
              allowFullScreen
              referrerPolicy="no-referrer"
              className="h-full w-full border-0"
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-black p-6 text-center">
              {sessionStatus === 'expired' ? null : isSearchingSources ? (
                <>
                  <Loader2 className="h-9 w-9 animate-spin text-white" />
                  <p className="text-sm font-semibold text-zinc-200">
                    {t(lang, 'جاري جلب وفحص أفضل بث متاح...', 'Fetching and verifying best stream...')}
                  </p>
                </>
              ) : (
                <>
                  <div className="flex h-14 w-14 items-center justify-center rounded-full border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-accent)]">
                    <Play className="h-6 w-6 fill-current" />
                  </div>
                  <div className="max-w-md space-y-1.5">
                    <p className="text-base font-bold text-[color:var(--nyxo-text)]">
                      {sourceErrorKind === 'session_expired'
                        ? t(lang, 'انتهت صلاحية الجلسة', 'Your session ended')
                        : sourceErrorKind === 'network_or_upstream'
                        ? t(lang, 'تعذر الاتصال بمزود المصادر', 'Upstream source request failed')
                        : sourceErrorKind === 'unaired'
                        ? t(lang, 'لم تُعرض الحلقة بعد', 'Episode not aired yet')
                        : t(lang, 'لا تتوفر مصادر بث لهذا العمل حالياً', 'No sources available for this title')}
                    </p>
                    <p className="text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
                      {sourceErrorKind === 'session_expired'
                        ? t(
                            lang,
                            'جلستك غير صالحة أو انتهت صلاحيتها. سجّل الدخول مجدداً للمتابعة.',
                            'Your session is invalid or expired. Sign in again to continue.'
                          )
                        : sourceErrorKind === 'network_or_upstream'
                        ? t(
                            lang,
                            'فشل الاتصال بمزود المصادر أو انتهت مهلة الاستجابة. يمكنك إعادة المحاولة بعد لحظات.',
                            'Failed to reach the upstream source provider. Please try again shortly.'
                          )
                        : sourceErrorKind === 'unaired' && unairedAirDate
                        ? t(
                            lang,
                            `هذه الحلقة لم تُعرض رسمياً بعد (موعد العرض المتوقع: ${unairedAirDate}).`,
                            `This episode has not aired yet (Expected air date: ${unairedAirDate}).`
                          )
                        : isArabicOrigin
                        ? t(lang, 'لم يتم العثور على روابط تشغيل متاحة لهذا العمل حالياً. يمكنك إعادة البحث أو إلصاق رابط مباشر.', 'No playable streams were found for this title right now. You can re-search or paste a direct URL.')
                        : t(lang, 'لم يتم العثور على روابط تشغيل متاحة لهذا العمل حالياً.', 'No playable streams are available for this title right now.')}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-center gap-3">
                    {onSearchSources && (
                      <button
                        type="button"
                        disabled={isSearchingSources}
                        onClick={onSearchSources}
                        className="inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:cursor-wait disabled:opacity-70"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>{t(lang, 'إعادة البحث التلقائي', 'Re-scan Automatically')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setShowManualLinkBox((v) => !v);
                        setManualUrlError('');
                      }}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] px-4 py-2.5 text-xs text-[color:var(--nyxo-text-muted)] transition hover:text-[color:var(--nyxo-text)]"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                      <span>{t(lang, 'إدخال رابط مخصص', 'Custom Link')}</span>
                    </button>
                  </div>

                  {showManualLinkBox && (
                    <form
                      noValidate
                      onSubmit={handleSubmitManualLink}
                      className="mt-2 flex w-full max-w-md flex-col gap-2"
                    >
                      <div className="flex w-full flex-col gap-2 sm:flex-row">
                        <input
                          type="text"
                          inputMode="url"
                          dir="ltr"
                          value={manualUrlInput}
                          onChange={(e) => {
                            setManualUrlInput(e.target.value);
                            if (manualUrlError) setManualUrlError('');
                          }}
                          placeholder="https://..."
                          className="min-h-[44px] flex-1 rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3 py-2 text-xs text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none sm:min-h-[38px]"
                        />
                        <button
                          type="submit"
                          className="min-h-[44px] rounded-[8px] bg-[color:var(--nyxo-accent)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] hover:bg-[color:var(--nyxo-accent-hover)] sm:min-h-[38px]"
                        >
                          {t(lang, 'تشغيل', 'Play')}
                        </button>
                      </div>
                      {manualUrlError && (
                        <p role="alert" className="text-xs text-red-300">
                          {manualUrlError}
                        </p>
                      )}
                    </form>
                  )}
                </>
              )}
            </div>
          )}

          {/* Server Alignment Suggestion Banner (shown ONLY when guardrails prevent silent auto-apply) */}
          {pendingServerSuggestion && !isResyncingSubtitles && subPromptAnswered && sessionStatus !== 'expired' && (
            <div className="absolute top-3 inset-x-3 z-40 flex flex-wrap items-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)]/95 px-3 py-2 text-xs text-[color:var(--nyxo-text)] shadow-xl backdrop-blur-sm sm:top-4 sm:inset-x-auto sm:start-4">
              <Wand2 className="h-3.5 w-3.5 shrink-0 text-[color:var(--nyxo-accent)]" />
              <span className="text-[color:var(--nyxo-text-muted)]">
                {pendingServerSuggestion.message}
              </span>
              <button
                type="button"
                onClick={() => {
                  persistAlignment({
                    ...pendingServerSuggestion.alignment,
                    source: 'manual',
                  });
                  setPendingServerSuggestion(null);
                  setAlignmentErrorMsg('');
                  showOsd(t(lang, 'تم تطبيق المحاذاة المقترحة', 'Applied suggested alignment'));
                }}
                className="min-h-[32px] rounded-lg bg-[color:var(--nyxo-accent)] px-2.5 py-1 text-[11px] font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)]"
              >
                {t(lang, 'تطبيق المحاذاة', 'Apply alignment')}
              </button>
              {alignment.source !== 'manual' && (
                <button
                  type="button"
                  onClick={() => void handleAutoResyncClick({ allowSwitch: true })}
                  className="min-h-[32px] rounded-lg border border-zinc-700 bg-black px-2.5 py-1 text-[11px] font-semibold text-white transition hover:border-white"
                >
                  {t(lang, 'نسخة ترجمة بديلة', 'Try another release')}
                </button>
              )}
              <button
                type="button"
                onClick={() => setPendingServerSuggestion(null)}
                className="flex h-8 w-8 items-center justify-center rounded text-[color:var(--nyxo-text-muted)] transition hover:text-[color:var(--nyxo-text)] sm:h-auto sm:w-auto sm:p-1"
                aria-label={t(lang, 'تجاهل', 'Dismiss')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Corrupt/Unreadable Subtitle Notification Banner */}
          {subTrackError && !showSubMenu && sessionStatus !== 'expired' && subPromptAnswered && (
            <div
              role="status"
              className="absolute top-3 inset-x-3 z-30 flex max-w-md flex-wrap items-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)]/95 px-3 py-2 text-xs text-[color:var(--nyxo-text)] shadow-xl backdrop-blur-sm sm:top-4 sm:inset-x-auto sm:end-4"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-300" />
              <span className="flex-1 leading-snug text-zinc-200">{subTrackError}</span>
              {nextAlternateSubtitle ? (
                <button
                  type="button"
                  onClick={handleSelectAlternativeSubtitle}
                  className="min-h-[32px] rounded-lg bg-[color:var(--nyxo-accent)] px-2.5 py-1 text-[11px] font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)]"
                >
                  {t(lang, 'تجربة مصدر آخر', 'Try another source')}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowSubMenu(true)}
                  className="min-h-[32px] rounded-lg border border-zinc-700 bg-black px-2.5 py-1 text-[11px] font-semibold text-white transition hover:border-white"
                >
                  {t(lang, 'قائمة الترجمات', 'Subtitle sources')}
                </button>
              )}
              <button
                type="button"
                onClick={() => setSubTrackError('')}
                className="flex h-8 w-8 items-center justify-center rounded text-[color:var(--nyxo-text-muted)] transition hover:text-[color:var(--nyxo-text)] sm:h-auto sm:w-auto sm:p-1"
                aria-label={t(lang, 'إغلاق', 'Dismiss')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Auto-Next Episode 5-Second Countdown Overlay */}
          {autoNextCountdown !== null && hasNextEpisode && onNextEpisode && sessionStatus !== 'expired' && (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm">
              <div className="w-full max-w-sm space-y-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-6 text-center shadow-2xl">
                <p className="text-sm font-bold text-[color:var(--nyxo-text)]">
                  {t(lang, 'تشغيل الحلقة التالية خلال', 'Next episode in')}{' '}
                  <span className="font-mono-tabular text-base text-[color:var(--nyxo-accent)]">
                    {autoNextCountdown}
                  </span>{' '}
                  {t(lang, 'ثوانٍ', 'sec')}
                </p>
                <div className="flex items-center justify-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setAutoNextCountdown(null);
                      onNextEpisode();
                    }}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)]"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                    <span>{t(lang, 'تشغيل الآن', 'Play Now')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setAutoNextCountdown(null)}
                    className="min-h-[38px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] px-4 py-2 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition hover:text-[color:var(--nyxo-text)]"
                  >
                    {t(lang, 'إلغاء', 'Cancel')}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Keyboard Shortcut OSD Indicator */}
          {osdText && sessionStatus !== 'expired' && (
            <div className="pointer-events-none absolute top-4 left-1/2 z-40 -translate-x-1/2 rounded-lg border border-zinc-700 bg-black/85 px-3.5 py-1.5 text-xs font-bold text-white shadow-lg backdrop-blur-sm">
              {osdText}
            </div>
          )}

          {/* In-Frame Auto-Synced Subtitles Layer (Isolated memoized component; zero player re-renders) */}
          {subPromptAnswered && (
            <AutoSubtitleLayer
              videoRef={videoRef}
              sourceType={effectiveSourceType}
              cues={cues}
              subEnabled={subEnabled}
              subLoading={subLoading}
              subSizeClass={subSizeClass}
              frameBounds={frameBounds}
              embedTime={embedPlaybackTime}
              alignment={alignment}
              lang={lang}
            />
          )}
          </div>

          {/* Session Expired Recovery Modal (proper focus-trapped modal; underlying controls inert & disabled) */}
          {sessionStatus === 'expired' && (
            <div
              ref={expiredModalRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="player-session-expired-title"
              tabIndex={-1}
              className={`${
                isNativeFullscreen ? 'absolute' : 'fixed'
              } inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm focus:outline-none`}
            >
              <div className="w-full max-w-sm space-y-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-6 text-center shadow-2xl">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-red-500/35 bg-red-950/35 text-red-200">
                  <AlertCircle className="h-6 w-6" />
                </div>
                <div className="space-y-1.5">
                  <h3
                    id="player-session-expired-title"
                    className="text-base font-bold text-[color:var(--nyxo-text)]"
                  >
                    {t(lang, 'انتهت صلاحية الجلسة', 'Your session ended')}
                  </h3>
                  <p className="text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
                    {t(
                      lang,
                      'انتهت جلستك الحالية. سجّل الدخول مجدداً لاستكمال التشغيل من نفس النقطة.',
                      'Your session expired. Sign in again to resume playback from your current position.'
                    )}
                  </p>
                  {reauthError && (
                    <p className="pt-1 text-xs text-red-300">{reauthError}</p>
                  )}
                </div>
                <button
                  ref={reauthButtonRef}
                  type="button"
                  disabled={isReauthenticatingSession}
                  onClick={() => {
                    void onReauthenticateSession?.();
                  }}
                  className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-60"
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
          )}
        </div>
      </div>

      {/* Clean Minimal Control Strip */}
      <div
        aria-hidden={sessionStatus === 'expired' || showPrePlaySubPrompt}
        inert={sessionStatus === 'expired' || showPrePlaySubPrompt}
        className={`relative flex flex-wrap items-center justify-between gap-3 rounded-b-[var(--nyxo-radius-card)] border-t border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-3 py-3 sm:px-4 sm:py-3.5 ${
          sessionStatus === 'expired' ? 'pointer-events-none select-none opacity-40' : ''
        }`}
      >
        {/* Active Stream Info / Clean Auto-Backup Switcher */}
        <div className="flex flex-wrap items-center gap-2">
          {webSources.length > 0 ? (
            <>
              <span className="text-xs font-medium text-[color:var(--nyxo-text-muted)]">
                {t(lang, 'جودة البث:', 'Stream Quality:')}
              </span>
              {webSources.map((src, idx) => {
                const isCurrent = src.url === effectiveUrl;
                return (
                  <button
                    key={`${src.url}_${idx}`}
                    type="button"
                    disabled={sessionStatus === 'expired'}
                    onClick={() => onChangeSource(src.url, src.sourceType)}
                    className={`min-h-[44px] rounded-[var(--nyxo-radius-control)] px-3.5 py-1.5 text-xs font-semibold transition whitespace-nowrap disabled:cursor-not-allowed sm:min-h-[36px] ${
                      isCurrent
                        ? 'bg-[color:var(--nyxo-text)] text-[color:var(--nyxo-bg)]'
                        : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] text-[color:var(--nyxo-text-muted)] hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)]'
                    }`}
                  >
                    {translateSubtitleMetaToken(src.title, lang)}
                  </button>
                );
              })}
              {isSearchingSources && (
                <span className="inline-flex items-center gap-1.5 text-xs text-[color:var(--nyxo-text-muted)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{t(lang, 'جاري البحث عن المصادر...', 'Searching sources...')}</span>
                </span>
              )}
            </>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-xs text-[color:var(--nyxo-text-muted)]">
              {isSearchingSources && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {isSearchingSources
                  ? t(lang, 'جاري البحث عن مصادر البث...', 'Searching for stream sources...')
                  : episodeBadge || title}
              </span>
            </span>
          )}
        </div>

        {/* Speed, Popular Subtitle Picker (with Offset & Auto-Sync) & Fullscreen */}
        <div className="flex flex-wrap items-center gap-2">
          {effectiveSourceType === 'video' && effectiveUrl && (
            <select
              aria-label={t(lang, 'سرعة التشغيل', 'Playback Speed')}
              disabled={sessionStatus === 'expired'}
              value={playbackRate}
              onChange={(e) => {
                const nextRate = parseFloat(e.target.value) || 1;
                setPlaybackRate(nextRate);
                showOsd(`${t(lang, 'السرعة', 'Speed')} ${nextRate}x`);
              }}
              dir="ltr"
              className="min-h-[44px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-2.5 py-1.5 font-mono-tabular text-xs font-semibold text-[color:var(--nyxo-text)] transition hover:border-[color:var(--nyxo-border-strong)] focus:outline-none disabled:cursor-not-allowed sm:min-h-[36px]"
              title={t(lang, 'سرعة التشغيل', 'Playback Speed')}
            >
              {PLAYBACK_RATES.map((rate) => (
                <option key={rate} value={rate}>
                  {rate}x
                </option>
              ))}
            </select>
          )}

          {(!isArabicOrigin || availableSubtitles.length > 0 || cues.length > 0) && (
            <div ref={subMenuContainerRef} className="relative">
              <button
                type="button"
                disabled={sessionStatus === 'expired'}
                onClick={() => setShowSubMenu((v) => !v)}
                className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border px-3.5 py-1.5 text-xs font-semibold transition whitespace-nowrap disabled:cursor-not-allowed sm:min-h-[36px] ${
                  subEnabled && cues.length > 0
                    ? 'border-[color:var(--nyxo-accent)] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-text)]'
                    : 'border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] text-[color:var(--nyxo-text-muted)] hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)]'
                }`}
              >
                <Subtitles className="h-3.5 w-3.5" />
                <span>{t(lang, 'الترجمة', 'Subtitles')}</span>
                {availableSubtitles.length > 1 && (
                  <span className="font-mono-tabular text-[10px] text-[color:var(--nyxo-text-muted)]">
                    ({availableSubtitles.length})
                  </span>
                )}
                {isNonTrivialAlignment(alignment) && (
                  <span className="font-mono-tabular text-[10px] text-[color:var(--nyxo-accent)]" dir="ltr">
                    {formatOffsetLabel(alignment.offsetSec, lang)}
                  </span>
                )}
              </button>

              {showSubMenu && sessionStatus !== 'expired' && (
                <div className="fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-50 max-h-[75dvh] overflow-y-auto overscroll-contain space-y-2.5 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)]/95 p-3.5 shadow-2xl backdrop-blur-xl sm:absolute sm:inset-x-auto sm:bottom-full sm:end-0 sm:z-40 sm:mb-2 sm:w-[min(390px,calc(100vw-2rem))] sm:max-h-[min(68vh,460px)]">
                  <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
                    <div className="min-w-0 space-y-0.5">
                      <span className="block text-xs font-bold text-white">
                        {t(lang, 'الترجمات المتاحة والمزامنة', 'Subtitles & Sync')}
                      </span>
                      <span className="block text-[10px] text-zinc-400">
                        {alignmentErrorMsg
                          ? alignmentErrorMsg
                          : typeof alignment.residualSec === 'number'
                          ? alignment.residualSec <= 0.4
                            ? t(
                                lang,
                                `متزامن · انحراف ±${alignment.residualSec.toFixed(1)} ث`,
                                `Synced · drift ±${alignment.residualSec.toFixed(1)}s`
                              )
                            : t(
                                lang,
                                'غير متزامن · اضبط المعايرة',
                                'Out of sync · adjust calibration'
                              )
                          : alignment.source === 'manual' && alignment.anchors.length === 1
                          ? t(
                              lang,
                              'نقطة واحدة مسجّلة · اضبط الثانية بعد 10 د',
                              '1 point marked · mark 2nd after 10 min'
                            )
                          : isNonTrivialAlignment(alignment)
                          ? t(lang, 'مضبوط يدوياً', 'Manually calibrated')
                          : t(lang, 'اختر من أشهر الترجمات أو اضبط التوقيت', 'Choose top tracks or fine-tune offset')}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setSubPromptAnswered(true);
                          setSubEnabled((v) => !v);
                        }}
                        className={`min-h-[36px] shrink-0 rounded-lg px-3 py-1 text-[11px] font-bold transition sm:min-h-0 sm:px-2.5 ${
                          subEnabled
                            ? 'bg-white text-black'
                            : 'border border-zinc-700 bg-black text-zinc-300 hover:border-white'
                        }`}
                      >
                        {subEnabled ? t(lang, 'مفعّلة', 'On') : t(lang, 'تفعيل', 'Enable')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowSubMenu(false)}
                        aria-label={t(lang, 'إغلاق', 'Close')}
                        className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-700 bg-black text-zinc-300 transition hover:border-white hover:text-white sm:hidden"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                  </div>

                  {onChangeSubLang && !isArabicOrigin && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] text-zinc-400">{t(lang, 'اللغة:', 'Language:')}</span>
                        {isChangingSubLang && (
                          <span className="inline-flex items-center gap-1 text-[10px] text-zinc-300">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            <span>{t(lang, 'جاري الجلب...', 'Loading...')}</span>
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {(
                          [
                            { id: 'ar', label: t(lang, 'العربية', 'AR') },
                            { id: 'en', label: 'EN' },
                            { id: 'fr', label: 'FR' },
                            { id: 'es', label: 'ES' },
                            { id: 'tr', label: 'TR' },
                          ] as const
                        ).map((lng) => (
                          <button
                            key={lng.id}
                            type="button"
                            disabled={isChangingSubLang}
                            onClick={() => {
                              void Promise.resolve(onChangeSubLang(lng.id)).then((result) => {
                                if (!result) return;
                                if (result.ok) {
                                  setSubTrackError('');
                                  return;
                                }
                                if (result.message) {
                                  setSubTrackError(result.message);
                                  showOsd(result.message);
                                }
                              });
                            }}
                            className={`min-h-[34px] rounded-lg px-2.5 py-1 text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0 sm:px-2 sm:py-0.5 ${
                              preferredSubLang === lng.id
                                ? 'bg-white text-black'
                                : 'border border-zinc-800 bg-black text-zinc-400 hover:text-white'
                            }`}
                          >
                            {lng.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {subTrackError && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-950/35 px-2.5 py-2 text-[11px] text-amber-100">
                      <div className="flex min-w-0 flex-1 items-start gap-1.5">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
                        <span className="leading-snug">{subTrackError}</span>
                      </div>
                      {nextAlternateSubtitle && (
                        <button
                          type="button"
                          onClick={handleSelectAlternativeSubtitle}
                          className="shrink-0 rounded-md bg-white px-2.5 py-1 text-[10px] font-bold text-black transition hover:bg-zinc-200"
                        >
                          {t(lang, 'تجربة مصدر آخر', 'Try another')}
                        </button>
                      )}
                    </div>
                  )}

                  {availableSubtitles.length > 0 ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-zinc-300">
                          {t(lang, 'أشهر الترجمات المتاحة', 'Available Subtitles')} ({availableSubtitles.length})
                        </span>
                        {(subLoading || isChangingSubLang) && (
                          <span className="inline-flex items-center gap-1 text-[10px] text-zinc-400">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            <span>{t(lang, 'جاري التحميل...', 'Loading...')}</span>
                          </span>
                        )}
                      </div>
                      <div className="max-h-36 space-y-1.5 overflow-y-auto pl-1">
                        {availableSubtitles.map((sub, idx) => {
                          const isSelected = sub.vttUrl === effectiveSubUrl;
                          const isThisLoading = isSelected && subLoading;
                          const dlLabel = formatDownloadsCount(sub.downloads, lang);
                          const metaParts = [
                            sub.isNaturalAlt
                              ? t(lang, 'بديل غير حرفي', 'Natural alt')
                              : sub.isPopular && idx === 0
                              ? t(lang, 'الأشهر', 'Top Pick')
                              : sub.isPopular
                              ? t(lang, 'ترجمة مشهورة', 'Popular')
                              : null,
                            dlLabel || null,
                            sub.author ? translateSubtitleMetaToken(sub.author, lang) : null,
                            sub.sourceName ? translateSubtitleMetaToken(sub.sourceName, lang) : null,
                            sub.cueCount ? `${sub.cueCount} ${t(lang, 'سطر', 'lines')}` : null,
                            sub.syncStatus ? translateSubtitleMetaToken(sub.syncStatus, lang) : null,
                          ].filter(Boolean);

                          return (
                            <button
                              key={sub.id}
                              type="button"
                              disabled={subLoading && isSelected}
                              onClick={() => {
                                const curMediaT =
                                  effectiveSourceType === 'video'
                                    ? videoRef.current?.currentTime ?? 0
                                    : embedPlaybackTime;
                                pendingTrackRebaseRef.current = {
                                  alignment: alignmentRef.current,
                                  mediaTime: curMediaT,
                                };
                                setSubTrackError('');
                                setSelectedRemoteSubUrl(sub.vttUrl);
                                setSubEnabled(true);
                                setSubPromptAnswered(true);
                                if (!sub.isNaturalAlt) {
                                  onChangeSource(effectiveUrl, effectiveSourceType, sub.vttUrl);
                                }
                                showOsd(
                                  sub.isNaturalAlt
                                    ? t(lang, 'جاري تجهيز الترجمة الطبيعية بالسياق...', 'Preparing context-aware subtitle...')
                                    : `${t(lang, 'تم اختيار ترجمة', 'Selected subtitle')} ${
                                        translateSubtitleMetaToken(sub.author || sub.sourceName, lang) || `#${idx + 1}`
                                      }`
                                );
                              }}
                              className={`flex w-full items-start justify-between gap-2.5 rounded-xl border px-3 py-2 text-start transition ${
                                isSelected
                                  ? 'border-white bg-zinc-900 text-white'
                                  : 'border-zinc-800/90 bg-black/80 text-zinc-300 hover:border-zinc-600 hover:text-white'
                              }`}
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <p className="truncate text-xs font-semibold" dir="auto">
                                  {sub.releaseName
                                    ? translateSubtitleMetaToken(sub.releaseName, lang)
                                    : `${translateSubtitleMetaToken(sub.label, lang)} #${idx + 1}`}
                                </p>
                                {metaParts.length > 0 && (
                                  <p className="truncate text-[10px] text-zinc-400">
                                    {metaParts.join(' · ')}
                                  </p>
                                )}
                              </div>
                              {isThisLoading ? (
                                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-white" />
                              ) : isSelected ? (
                                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-white" />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <p className="text-[11px] text-zinc-500">
                      {subLoading || isChangingSubLang
                        ? t(lang, 'جاري تحميل أشهر ملفات الترجمة...', 'Loading top subtitle tracks...')
                        : subtitleListFailed
                        ? t(
                            lang,
                            'تعذر تحميل قائمة التراجم لهذه الحلقة — تحقق من الاتصال وحاول مجدداً.',
                            'Could not load the subtitle list for this episode — check your connection and try again.'
                          )
                        : t(lang, 'لا توجد ملفات ترجمة خارجية متاحة لهذه الحلقة حالياً.', 'No external subtitles available for this episode.')}
                    </p>
                  )}

                  {cues.length > 0 && (
                    <>
                      {/* Precise Manual Subtitle Timing (Offset) + Two-Point Calibration */}
                      <div className="space-y-2 border-t border-zinc-800 pt-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-zinc-300">
                            {t(lang, 'ضبط التوقيت الدقيق (Offset):', 'Fine Timing Offset:')}
                          </span>
                          <span
                            dir="ltr"
                            className="rounded-md border border-zinc-800 bg-black px-2 py-0.5 font-mono-tabular text-[11px] font-bold text-white"
                          >
                            {formatOffsetLabel(alignment.offsetSec, lang)}
                          </span>
                        </div>
                        <div className="grid grid-cols-7 gap-1" dir="ltr">
                          {([-5, -0.5, -0.1] as const).map((delta) => (
                            <button
                              key={delta}
                              type="button"
                              onClick={() => applyOffsetOnly(alignment.offsetSec + delta)}
                              className="min-h-[36px] rounded-md border border-zinc-800 bg-black py-1 font-mono-tabular text-[10px] font-semibold text-zinc-300 transition hover:border-white hover:text-white sm:min-h-0"
                            >
                              {delta}s
                            </button>
                          ))}
                          <button
                            type="button"
                            onClick={() =>
                              applyOffsetOnly(
                                0,
                                t(lang, 'تم تصفير الإزاحة', 'Subtitle offset reset')
                              )
                            }
                            className="inline-flex min-h-[36px] items-center justify-center rounded-md border border-zinc-700 bg-zinc-900 py-1 text-[10px] font-bold text-white transition hover:border-white sm:min-h-0"
                            title={t(lang, 'تصفير الإزاحة', 'Reset offset')}
                          >
                            <RotateCcw className="h-3 w-3" />
                          </button>
                          {([0.1, 0.5, 5] as const).map((delta) => (
                            <button
                              key={delta}
                              type="button"
                              onClick={() => applyOffsetOnly(alignment.offsetSec + delta)}
                              className="min-h-[36px] rounded-md border border-zinc-800 bg-black py-1 font-mono-tabular text-[10px] font-semibold text-zinc-300 transition hover:border-white hover:text-white sm:min-h-0"
                            >
                              +{delta}s
                            </button>
                          ))}
                        </div>
                        <p className="text-[10px] text-zinc-500">
                          {t(lang, 'استخدم', 'Use')} <span className="font-mono-tabular text-zinc-300">[</span> {t(lang, 'و', '&')}{' '}
                          <span className="font-mono-tabular text-zinc-300">]</span> {t(lang, 'لتعديل التوقيت السريع أثناء المشاهدة', 'to nudge subtitle timing during playback')}
                        </p>

                        {/* Two-Point Calibration (captures scale/framerate drift) */}
                        <div className="space-y-1.5 rounded-lg border border-zinc-800/90 bg-black/60 p-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-zinc-200">
                              {t(lang, 'معايرة نقطتين', 'Two-Point Calibration')}
                            </span>
                            <div className="flex items-center gap-1.5">
                              {isNonTrivialAlignment(alignment) && (
                                <button
                                  type="button"
                                  onClick={handleClearCalibration}
                                  className="min-h-[28px] rounded border border-zinc-800 px-2 py-0.5 text-[10px] text-zinc-400 transition hover:border-zinc-600 hover:text-white"
                                >
                                  {t(lang, 'مسح', 'Clear')}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={handleMarkCalibrationPoint}
                                className="min-h-[28px] rounded bg-white px-2.5 py-0.5 text-[10px] font-bold text-black transition hover:bg-zinc-200"
                              >
                                {t(lang, 'اضبط هنا', 'Mark point here')}
                              </button>
                            </div>
                          </div>
                          {(alignment.anchors.length >= 2 || Math.abs(alignment.scale - 1) >= 1e-5) && (
                            <p className="font-mono-tabular text-[10px] text-zinc-300">
                              {formatCalibrationSummary(alignment, lang)}
                            </p>
                          )}
                          {calibrationMessage && (
                            <p className="text-[10px] leading-snug text-zinc-400">
                              {calibrationMessage}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-zinc-800 pt-2.5">
                        <span className="text-[11px] text-zinc-400">{t(lang, 'حجم الخط:', 'Font Size:')}</span>
                        <div className="flex flex-wrap gap-1.5">
                          {(['sm', 'md', 'lg'] as const).map((sz) => (
                            <button
                              key={sz}
                              type="button"
                              onClick={() => setSubSize(sz)}
                              className={`min-h-[34px] rounded-md px-3 py-1 text-[11px] sm:min-h-0 sm:px-2.5 sm:py-0.5 ${
                                subSize === sz
                                  ? 'bg-white font-bold text-black'
                                  : 'border border-zinc-800 bg-black text-zinc-400 hover:text-white'
                              }`}
                            >
                              {sz === 'sm' ? t(lang, 'صغير', 'Small') : sz === 'md' ? t(lang, 'متوسط', 'Medium') : t(lang, 'كبير', 'Large')}
                            </button>
                          ))}
                        </div>
                      </div>
                    </>
                  )}

                  {onResyncSubtitles && !isArabicOrigin && (
                    <button
                      type="button"
                      disabled={isResyncingSubtitles}
                      onClick={() => void handleAutoResyncClick()}
                      className="flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] px-3 py-2 text-xs font-bold text-[color:var(--nyxo-text)] transition hover:border-[color:var(--nyxo-accent)] disabled:opacity-50 sm:min-h-[38px]"
                    >
                      {isResyncingSubtitles ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Wand2 className="h-3.5 w-3.5 text-[color:var(--nyxo-accent)]" />
                      )}
                      <span>
                        {isResyncingSubtitles
                          ? t(lang, 'جاري محاذاة الصوت...', 'Aligning with stream audio...')
                          : t(lang, 'محاذاة مع الصوت', 'Align with stream audio')}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            disabled={sessionStatus === 'expired'}
            onClick={toggleFullscreen}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-1.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] whitespace-nowrap disabled:cursor-not-allowed sm:min-h-[36px]"
            title={t(lang, 'ملء الشاشة (F)', 'Fullscreen (F)')}
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>{t(lang, 'ملء الشاشة', 'Fullscreen')}</span>
          </button>
        </div>
      </div>

      {/* Pre-Playback Arabic Subtitle Confirmation Prompt. Rendered as a sibling of the player wrapper,
          outside the inert subtree, sitting above video controls and every other overlay. */}
      {showPrePlaySubPrompt && sessionStatus !== 'expired' && (
        <div
          ref={prePlayDialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="preplay-sub-prompt-title"
          tabIndex={-1}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              void handleAnswerSubtitlePrompt(false);
            }
          }}
          className="fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto overscroll-contain bg-black/80 p-3 backdrop-blur-sm focus:outline-none sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="my-auto max-h-[calc(100dvh-1.5rem)] w-full max-w-md space-y-3 overflow-y-auto rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-4 text-center shadow-2xl sm:max-h-full sm:space-y-4 sm:p-6"
          >
            <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-accent)] sm:h-12 sm:w-12">
              <Subtitles className="h-5 w-5 sm:h-6 sm:w-6" />
            </div>
            <div className="space-y-1.5">
              <h3
                id="preplay-sub-prompt-title"
                className="text-sm font-bold text-[color:var(--nyxo-text)] sm:text-base"
              >
                {t(lang, 'هل تريد تشغيل الترجمة العربية؟', 'Enable subtitles automatically?')}
              </h3>
              <p className="text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
                {subLoading
                  ? t(lang, 'جاري فحص ومطابقة أدق ملف ترجمة لهذه الحلقة...', 'Checking best matching subtitle file for this episode...')
                  : cues.length > 0
                  ? t(lang, 'تم تجهيز الترجمة الموثّقة — سيتم تشغيلها ومزامنتها تلقائياً مع الفيديو.', 'Verified subtitles ready — will play and sync automatically.')
                  : t(lang, 'سيفعّل NYXO الترجمة ومزامنتها تلقائياً مع الفيديو فور توفرها.', 'NYXO will enable and sync subtitles automatically once available.')}
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-center">
              <button
                ref={prePlayConfirmBtnRef}
                type="button"
                disabled={isAnsweringSubPrompt}
                aria-busy={isAnsweringSubPrompt}
                onClick={() => {
                  void handleAnswerSubtitlePrompt(true);
                }}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:cursor-wait disabled:opacity-60 sm:w-auto"
              >
                {isAnsweringSubPrompt ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Check className="h-4 w-4" />
                )}
                <span>{t(lang, 'نعم، شغّل الترجمة تلقائياً', 'Yes, enable auto subtitles')}</span>
              </button>
              <button
                type="button"
                disabled={isAnsweringSubPrompt}
                aria-busy={isAnsweringSubPrompt}
                onClick={() => {
                  void handleAnswerSubtitlePrompt(false);
                }}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] px-5 py-2.5 text-xs font-semibold text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-2)] disabled:cursor-wait disabled:opacity-60 sm:w-auto"
              >
                {isAnsweringSubPrompt && <Loader2 className="h-4 w-4 animate-spin" />}
                <span>{t(lang, 'المشاهدة بدون ترجمة', 'Watch without subtitles')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Track-Switch Confirmation Dialog (never swaps subtitle release silently) */}
      {pendingTrackSwitchConfirm && sessionStatus !== 'expired' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="sub-switch-confirm-title"
          className="fixed inset-0 z-[75] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md space-y-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-5 text-center shadow-2xl">
            <h3 id="sub-switch-confirm-title" className="text-sm font-bold text-[color:var(--nyxo-text)]">
              {t(lang, 'هل تريد التبديل إلى ملف ترجمة بديل؟', 'Switch to alternative subtitle release?')}
            </h3>
            <p className="break-words text-xs text-[color:var(--nyxo-text-muted)]" dir="auto">
              {pendingTrackSwitchConfirm.releaseName || pendingTrackSwitchConfirm.label}
            </p>
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-center">
              <button
                type="button"
                onClick={() => handleSelectConfirmedAlternativeTrack(pendingTrackSwitchConfirm)}
                className="inline-flex min-h-[40px] items-center justify-center rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)]"
              >
                {t(lang, 'تبديل الملف', 'Switch file')}
              </button>
              <button
                type="button"
                onClick={() => setPendingTrackSwitchConfirm(null)}
                className="inline-flex min-h-[40px] items-center justify-center rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] px-4 py-2 text-xs font-semibold text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-2)]"
              >
                {t(lang, 'إبقاء الملف الحالي', 'Keep current file')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
