import { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Gauge,
  Link2,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Subtitles,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { SourceType, SubtitleTrackOption, WebSourceLink } from '../types/media';
import {
  apiFetch,
  markSessionExpired,
  refreshActiveSession,
  useSessionStatus,
} from '../lib/apiClient';
import { formatPlaybackTime, normalizeVideoSource } from '../lib/formatTime';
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
  editAlignmentOffsetOnly,
  isNonTrivialAlignment,
  loadAlignmentFromLocalStorage,
  loadChosenSubtitleTrack,
  mapMediaToCueTime,
  rebaseAlignmentForTrackSwitch,
  saveAlignmentToLocalStorage,
  saveChosenSubtitleTrack,
  shouldAutoApplyServerAlignment,
  type AlignmentAnchor,
  type SubtitleAlignment,
} from '../lib/subtitleAlignment';
import { t, translateSubtitleMetaToken, type AppLang } from '../lib/i18n';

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
  switchedSubtitle?: boolean;
  switchedTrack?: SubtitleTrackOption | null;
  anchors?: AlignmentAnchor[];
  scale?: number;
  offsetSec?: number;
  residualSec?: number;
  score1?: number;
  confidence?: number;
  cached?: boolean;
  reason?: string;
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
  onAutoSwitchSubtitle?: (track: SubtitleTrackOption) => void;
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

type FullscreenDoc = Document & {
  webkitFullscreenElement?: Element | null;
  mozFullScreenElement?: Element | null;
  msFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  mozCancelFullScreen?: () => Promise<void> | void;
  msExitFullscreen?: () => Promise<void> | void;
};

type FullscreenEl = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
  mozRequestFullScreen?: () => Promise<void> | void;
  msRequestFullscreen?: () => Promise<void> | void;
};

function getFullscreenElement(): Element | null {
  if (typeof document === 'undefined') return null;
  const doc = document as FullscreenDoc;
  return (
    doc.fullscreenElement ||
    doc.webkitFullscreenElement ||
    doc.mozFullScreenElement ||
    doc.msFullscreenElement ||
    null
  );
}

async function requestElementFullscreen(el: FullscreenEl): Promise<void> {
  if (typeof el.requestFullscreen === 'function') {
    await el.requestFullscreen();
    return;
  }
  if (typeof el.webkitRequestFullscreen === 'function') {
    await el.webkitRequestFullscreen();
    return;
  }
  if (typeof el.mozRequestFullScreen === 'function') {
    await el.mozRequestFullScreen();
    return;
  }
  if (typeof el.msRequestFullscreen === 'function') {
    await el.msRequestFullscreen();
    return;
  }
  throw new Error('Fullscreen API unavailable');
}

async function exitDocumentFullscreen(): Promise<void> {
  const doc = document as FullscreenDoc;
  if (typeof doc.exitFullscreen === 'function') {
    await doc.exitFullscreen();
    return;
  }
  if (typeof doc.webkitExitFullscreen === 'function') {
    await doc.webkitExitFullscreen();
    return;
  }
  if (typeof doc.mozCancelFullScreen === 'function') {
    await doc.mozCancelFullScreen();
    return;
  }
  if (typeof doc.msExitFullscreen === 'function') {
    await doc.msExitFullscreen();
  }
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
  preferredSubLang = 'ar',
  onChangeSubLang,
  onResyncSubtitles,
  onAutoSwitchSubtitle,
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
  const attachedPipelineUrlRef = useRef<string>('');
  const lastProgressSaveRef = useRef(0);
  const hasNativePostMessageTimeRef = useRef(false);
  const hudTimerRef = useRef<number | null>(null);
  const onFailoverRef = useRef(onFailoverSource);
  onFailoverRef.current = onFailoverSource;
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const onResyncSubtitlesRef = useRef(onResyncSubtitles);
  onResyncSubtitlesRef.current = onResyncSubtitles;
  const onAutoSwitchSubtitleRef = useRef(onAutoSwitchSubtitle);
  onAutoSwitchSubtitleRef.current = onAutoSwitchSubtitle;
  const initialTimeRef = useRef(initialTime);
  initialTimeRef.current = initialTime;

  const [selectedRemoteSubUrl, setSelectedRemoteSubUrl] = useState('');
  const lastWorkingSubUrlRef = useRef('');
  const failedSubUrlsRef = useRef<Set<string>>(new Set());
  const [cues, setCues] = useState<VttCue[]>([]);
  const [subLoading, setSubLoading] = useState(false);
  const [subTrackError, setSubTrackError] = useState('');

  // Pre-play subtitle question state (per episode/work, carried across episodes in the same title session)
  const episodeSessionKey = `${title}::${episodeBadge || ''}::${isArabicOrigin ? 'ar' : 'fg'}`;
  const answeredSubEpisodesRef = useRef<Set<string>>(new Set());
  const sessionSubChoiceRef = useRef<{ title: string; enabled: boolean } | null>(null);
  const [subPromptAnswered, setSubPromptAnswered] = useState<boolean>(
    isArabicOrigin || answeredSubEpisodesRef.current.has(episodeSessionKey)
  );
  const subPromptAnsweredRef = useRef(subPromptAnswered);
  subPromptAnsweredRef.current = subPromptAnswered;
  const userInitiatedPlayRef = useRef(false);
  const [isAnsweringSubPrompt, setIsAnsweringSubPrompt] = useState(false);
  const [subEnabled, setSubEnabled] = useState<boolean>(!isArabicOrigin);
  const [subSize, setSubSize] = useState<SubtitleSize>('md');
  const [activeMenu, setActiveMenu] = useState<'none' | 'subs' | 'sources' | 'speed'>('none');
  const showSubMenu = activeMenu === 'subs';
  const showSourceMenu = activeMenu === 'sources';
  const showSpeedMenu = activeMenu === 'speed';
  const controlBarContainerRef = useRef<HTMLDivElement | null>(null);
  const effectiveMediaKey = mediaKey || episodeSessionKey;
  const [subHash, setSubHash] = useState('empty');
  const [alignment, setAlignment] = useState<SubtitleAlignment>(() => createDefaultAlignment());
  const alignmentRef = useRef<SubtitleAlignment>(alignment);
  alignmentRef.current = alignment;
  const [autoSyncStatus, setAutoSyncStatus] = useState<
    | { kind: 'idle' }
    | { kind: 'working' }
    | { kind: 'done'; residualSec: number; switched: boolean }
    | { kind: 'failed' }
  >({ kind: 'idle' });
  const userNudgedThisSessionRef = useRef(false);
  const hasAutoSwitchedRef = useRef(false);
  const userPickedSubThisSessionRef = useRef(false);
  const alignedPairsThisSessionRef = useRef<Set<string>>(new Set());
  const pendingSwitchedAlignmentRef = useRef<{
    vttUrl: string;
    alignment: SubtitleAlignment;
  } | null>(null);
  const pendingTrackRebaseRef = useRef<{ alignment: SubtitleAlignment; mediaTime: number } | null>(
    null
  );
  const prevSubMetaRef = useRef<{
    mediaKey: string;
    subHash: string;
    sourceKey: string;
    alignment: SubtitleAlignment;
  } | null>(null);

  const [embedPlaybackTime, setEmbedPlaybackTime] = useState(initialTime || 0);
  const embedPlaybackTimeRef = useRef(embedPlaybackTime);
  embedPlaybackTimeRef.current = embedPlaybackTime;
  const prevSourceResetKeyRef = useRef(`${sourceUrl}::${effectiveSourceTypeInitialPlaceholder()}`);
  function effectiveSourceTypeInitialPlaceholder(): string {
    return sourceType;
  }
  const [currentTimeDisplay, setCurrentTimeDisplay] = useState(initialTime || 0);
  const [durationDisplay, setDurationDisplay] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const wasPlayingRef = useRef(false);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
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
  const lastPointerTypeRef = useRef<string>('mouse');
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
      // Session-only manual nudges stay in memory so the next session runs automatic alignment cleanly.
      if (next.source !== 'auto') return;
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
      userNudgedThisSessionRef.current = true;
      const next = editAlignmentOffsetOnly(alignmentRef.current, nextOffsetSec);
      alignmentRef.current = next;
      setAlignment(next);
      if (osdLabel) showOsd(osdLabel);
    },
    [showOsd]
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
      isPlaying && !hudVisible
        ? 20
        : effectiveSourceType === 'video'
        ? 76
        : 56;

    setFrameBounds((prev) => {
      const nextBottom = Math.round(Math.max(bottomBarPx + 18, controlsClearance));
      const nextInset = Math.round(sideBarPx + 16);
      if (prev.bottomOffsetPx === nextBottom && prev.horizontalInsetPx === nextInset) {
        return prev;
      }
      return { bottomOffsetPx: nextBottom, horizontalInsetPx: nextInset };
    });
  }, [effectiveSourceType, isPlaying, hudVisible]);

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

  const shouldHoldHudOpen =
    !isPlaying ||
    activeMenu !== 'none' ||
    Boolean(videoError) ||
    isSearchingSources;

  const wakeHud = useCallback(() => {
    setHudVisible(true);
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
      hudTimerRef.current = null;
    }
    if (isPlaying && activeMenu === 'none' && !videoError && !isSearchingSources) {
      hudTimerRef.current = window.setTimeout(() => {
        setHudVisible(false);
      }, 2800);
    }
  }, [isPlaying, activeMenu, videoError, isSearchingSources]);

  useEffect(() => {
    if (shouldHoldHudOpen) {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
        hudTimerRef.current = null;
      }
      setHudVisible(true);
    } else {
      wakeHud();
    }
    return () => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
    };
  }, [shouldHoldHudOpen, isFullscreenActive, wakeHud]);

  // Close open control popover when clicking outside or pressing Escape
  useEffect(() => {
    if (activeMenu === 'none') return;
    const onPointerDown = (e: PointerEvent | MouseEvent) => {
      if (
        controlBarContainerRef.current &&
        !controlBarContainerRef.current.contains(e.target as Node)
      ) {
        setActiveMenu('none');
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActiveMenu('none');
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [activeMenu]);

  // Reset per episode/work (ask pre-play Arabic subtitle question once per watching session)
  useEffect(() => {
    setSelectedRemoteSubUrl('');
    lastWorkingSubUrlRef.current = '';
    failedSubUrlsRef.current.clear();
    setSubTrackError('');
    setActiveMenu('none');
    setShowManualLinkBox(false);
    const inheritedChoice =
      sessionSubChoiceRef.current && sessionSubChoiceRef.current.title === title
        ? sessionSubChoiceRef.current.enabled
        : null;
    const alreadyAnswered =
      isArabicOrigin ||
      answeredSubEpisodesRef.current.has(episodeSessionKey) ||
      inheritedChoice !== null;
    userInitiatedPlayRef.current = inheritedChoice !== null;
    setSubPromptAnswered(alreadyAnswered);
    subPromptAnsweredRef.current = alreadyAnswered;
    if (isArabicOrigin) {
      setSubEnabled(false);
    } else if (inheritedChoice !== null) {
      setSubEnabled(inheritedChoice);
    } else if (!alreadyAnswered) {
      setSubEnabled(true);
    }
    setAutoNextCountdown(null);
    setAutoSyncStatus({ kind: 'idle' });
    userNudgedThisSessionRef.current = false;
    hasAutoSwitchedRef.current = false;
    userPickedSubThisSessionRef.current = false;
    alignedPairsThisSessionRef.current.clear();
    pendingSwitchedAlignmentRef.current = null;
    pendingTrackRebaseRef.current = null;
    prevSubMetaRef.current = null;
    const resetAlign = createDefaultAlignment();
    alignmentRef.current = resetAlign;
    setAlignment(resetAlign);
    setSubHash('empty');
    shouldResumeAfterReauthRef.current = false;
    preservedReauthTimeRef.current = null;
  }, [episodeSessionKey, isArabicOrigin, title]);

  // Restore saved alignment when switching stream source quality (e.g. 4K -> 1080p) or prepare auto-align for the new sourceKey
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
    if (savedForNewSource && savedForNewSource.source === 'auto') {
      alignedPairsThisSessionRef.current.add(`${effectiveMediaKey}::${sourceKey}`);
      alignmentRef.current = savedForNewSource;
      setAlignment(savedForNewSource);
      const savedTrack = loadChosenSubtitleTrack(effectiveMediaKey, sourceKey);
      setAutoSyncStatus({
        kind: 'done',
        residualSec: savedForNewSource.residualSec ?? 0.2,
        switched: Boolean(savedTrack && savedTrack.vttUrl === effectiveSubUrl),
      });
      return;
    }

    if (userNudgedThisSessionRef.current && isNonTrivialAlignment(alignmentRef.current)) {
      const carried = carryOverAlignmentForSourceSwitch(alignmentRef.current);
      alignmentRef.current = carried;
      setAlignment(carried);
    } else {
      setAutoSyncStatus({ kind: 'idle' });
    }
  }, [sourceKey, effectiveMediaKey, subHash, effectiveSubUrl]);

  // Reset stream-level playback state ONLY when sourceUrl/sourceType or episode key changes (never on periodic initialTime saves)
  useEffect(() => {
    const nextResetKey = `${mediaKey || ''}::${sourceUrl}::${effectiveSourceType}`;
    const sourceChanged = nextResetKey !== prevSourceResetKeyRef.current;
    prevSourceResetKeyRef.current = nextResetKey;

    if (shouldResumeAfterReauthRef.current || sessionStatus === 'expired') {
      setVideoError('');
      setEmbedAutoClockActive(false);
      setIsPlaying(false);
      wasPlayingRef.current = false;
      setAutoNextCountdown(null);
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
        setCurrentTimeDisplay(resumePos);
        setEmbedPlaybackTime(resumePos);
        shouldResumeAfterReauthRef.current = false;
        preservedReauthTimeRef.current = null;
      }
      return;
    }

    if (!sourceChanged) return;
    const startAt = initialTimeRef.current || 0;
    setVideoError('');
    setCurrentTimeDisplay(startAt);
    setBufferedEnd(0);
    setDurationDisplay(0);
    setEmbedPlaybackTime(startAt);
    lastKnownPlaybackTimeRef.current = startAt;
    pendingResumeTimeRef.current = null;
    setEmbedAutoClockActive(false);
    setIsPlaying(false);
    wasPlayingRef.current = false;
    setIsBuffering(Boolean(sourceUrl) && effectiveSourceType === 'video');
    setAutoNextCountdown(null);
    hasNativePostMessageTimeRef.current = false;
  }, [mediaKey, sourceUrl, effectiveSourceType, isSearchingSources, sessionStatus]);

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

  // Sync playbackRate, volume, and mute to HTML5 video element
  useEffect(() => {
    const v = videoRef.current;
    if (v && effectiveSourceType === 'video') {
      v.playbackRate = playbackRate;
      v.volume = volume;
      v.muted = isMuted;
    }
  }, [playbackRate, volume, isMuted, effectiveSourceType, effectiveUrl]);

  const hasResyncHandler = Boolean(onResyncSubtitles);

  // Automatic on-load audio/subtitle alignment (runs immediately in parallel with stream startup, max 1 correction & 1 track switch per session)
  useEffect(() => {
    if (
      effectiveSourceType !== 'video' ||
      !effectiveUrl ||
      isArabicOrigin ||
      !subEnabled ||
      cues.length < 8 ||
      !effectiveSubUrl ||
      !subHash ||
      subHash === 'empty' ||
      !hasResyncHandler ||
      userNudgedThisSessionRef.current
    ) {
      return;
    }

    const pairKey = `${effectiveMediaKey}::${sourceKey}`;
    if (alignedPairsThisSessionRef.current.has(pairKey)) {
      return;
    }

    const savedLocal = loadAlignmentFromLocalStorage(effectiveMediaKey, subHash, sourceKey);
    if (savedLocal && savedLocal.source === 'auto') {
      alignedPairsThisSessionRef.current.add(pairKey);
      alignmentRef.current = savedLocal;
      setAlignment(savedLocal);
      const savedTrack = loadChosenSubtitleTrack(effectiveMediaKey, sourceKey);
      setAutoSyncStatus({
        kind: 'done',
        residualSec: savedLocal.residualSec ?? 0.2,
        switched: Boolean(savedTrack && savedTrack.vttUrl === effectiveSubUrl),
      });
      return;
    }

    let cancelled = false;
    let completed = false;
    alignedPairsThisSessionRef.current.add(pairKey);

    const runAutoAlign = async () => {
      if (userId) {
        try {
          const remote = await loadSubtitleAlignmentFirestore(
            userId,
            effectiveMediaKey,
            subHash,
            sourceKey
          );
          if (cancelled || userNudgedThisSessionRef.current) return;
          if (remote && remote.source === 'auto') {
            completed = true;
            alignmentRef.current = remote;
            setAlignment(remote);
            saveAlignmentToLocalStorage(effectiveMediaKey, subHash, sourceKey, remote);
            const savedTrack = loadChosenSubtitleTrack(effectiveMediaKey, sourceKey);
            setAutoSyncStatus({
              kind: 'done',
              residualSec: remote.residualSec ?? 0.2,
              switched: Boolean(savedTrack && savedTrack.vttUrl === effectiveSubUrl),
            });
            return;
          }
        } catch {
          // proceed to server audio alignment
        }
      }

      if (cancelled || userNudgedThisSessionRef.current) return;
      setAutoSyncStatus({ kind: 'working' });

      const result = await onResyncSubtitlesRef.current?.({
        cueIntervals: cues.map((c) => ({ start: c.start, end: c.end })),
        allowSwitch: !hasAutoSwitchedRef.current && !userPickedSubThisSessionRef.current,
        hasManualAlignment: userNudgedThisSessionRef.current,
        silent: false,
      });

      completed = true;
      if (cancelled || userNudgedThisSessionRef.current) {
        if (userNudgedThisSessionRef.current) {
          setAutoSyncStatus({ kind: 'idle' });
        }
        return;
      }

      if (result?.switchedSubtitle && userPickedSubThisSessionRef.current) {
        setAutoSyncStatus({ kind: 'idle' });
        return;
      }

      if (
        result?.ok &&
        result.switchedSubtitle &&
        result.switchedTrack?.vttUrl &&
        !hasAutoSwitchedRef.current &&
        !userPickedSubThisSessionRef.current &&
        Array.isArray(result.anchors) &&
        result.anchors.length > 0
      ) {
        const winnerAlignment: SubtitleAlignment = {
          offsetSec: result.offsetSec ?? 0,
          scale: result.scale ?? 1,
          anchors: result.anchors,
          source: 'auto',
          confidence: result.confidence ?? 0,
          residualSec: result.residualSec,
        };
        if (
          shouldAutoApplyServerAlignment(
            { ...winnerAlignment, score1: result.score1 },
            alignmentRef.current,
            userNudgedThisSessionRef.current
          )
        ) {
          hasAutoSwitchedRef.current = true;
          pendingSwitchedAlignmentRef.current = {
            vttUrl: result.switchedTrack.vttUrl,
            alignment: winnerAlignment,
          };
          saveChosenSubtitleTrack(effectiveMediaKey, sourceKey, result.switchedTrack);
          onAutoSwitchSubtitleRef.current?.(result.switchedTrack);
          setSelectedRemoteSubUrl(result.switchedTrack.vttUrl);
          setAutoSyncStatus({
            kind: 'done',
            residualSec: winnerAlignment.residualSec ?? 0.2,
            switched: true,
          });
          showOsd(
            t(
              lang,
              'تم اختيار ترجمة متوافقة مع هذا المصدر',
              'Picked a subtitle that matches this source'
            )
          );
          return;
        }
      }

      if (!result || !result.ok || !Array.isArray(result.anchors) || result.anchors.length === 0) {
        setAutoSyncStatus({ kind: 'failed' });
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
      if (
        shouldAutoApplyServerAlignment(
          { ...candidate, score1: result.score1 },
          alignmentRef.current,
          userNudgedThisSessionRef.current
        )
      ) {
        persistAlignment(candidate);
        setAutoSyncStatus({
          kind: 'done',
          residualSec: candidate.residualSec ?? 0.2,
          switched: false,
        });
      } else {
        setAutoSyncStatus({ kind: 'failed' });
      }
    };

    void runAutoAlign();

    return () => {
      cancelled = true;
      if (!completed) {
        alignedPairsThisSessionRef.current.delete(pairKey);
      }
    };
  }, [
    effectiveSourceType,
    effectiveUrl,
    sourceKey,
    effectiveMediaKey,
    isArabicOrigin,
    subEnabled,
    cues,
    effectiveSubUrl,
    subHash,
    userId,
    lang,
    hasResyncHandler,
    persistAlignment,
    showOsd,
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
      sessionSubChoiceRef.current = { title, enabled: enableSubs };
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
    [isAnsweringSubPrompt, episodeSessionKey, title, attemptVideoPlayback]
  );

  const handleAnswerSubtitlePromptRef = useRef(handleAnswerSubtitlePrompt);
  handleAnswerSubtitlePromptRef.current = handleAnswerSubtitlePrompt;

  const toggleVideoPlayPause = useCallback(() => {
    const v = videoRef.current;
    if (!v || effectiveSourceType !== 'video' || !effectiveUrl) return;
    userInitiatedPlayRef.current = true;
    if (!subPromptAnsweredRef.current) {
      answeredSubEpisodesRef.current.add(episodeSessionKey);
      sessionSubChoiceRef.current = { title, enabled: subEnabled };
      setSubPromptAnswered(true);
      subPromptAnsweredRef.current = true;
    }
    if (v.paused || v.ended) {
      void attemptVideoPlayback();
    } else {
      v.pause();
    }
    wakeHud();
  }, [effectiveSourceType, effectiveUrl, attemptVideoPlayback, wakeHud, episodeSessionKey, title, subEnabled]);

  // Fullscreen (standard + webkit fallbacks), orientation handling & keyboard shortcuts
  const toggleFullscreen = useCallback(async () => {
    const fsEl = getFullscreenElement();
    if (fsEl || isNativeFullscreen) {
      try {
        await exitDocumentFullscreen();
      } catch {
        setIsNativeFullscreen(false);
      }
      return;
    }
    if (isViewportFullscreen) {
      setIsViewportFullscreen(false);
      return;
    }
    const wrapper = playerWrapperRef.current as FullscreenEl | null;
    if (wrapper) {
      try {
        await requestElementFullscreen(wrapper);
        return;
      } catch {
        // Fallback to viewport fullscreen when browser/iframe denies native Fullscreen API
      }
    }
    setIsViewportFullscreen(true);
  }, [isNativeFullscreen, isViewportFullscreen]);

  // Lock page scroll only while viewport fallback fullscreen is active and restore cleanly on exit
  useEffect(() => {
    if (!isViewportFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isViewportFullscreen]);

  useEffect(() => {
    const syncPlayerAfterTransition = () => {
      const fsEl = getFullscreenElement();
      const active = Boolean(
        fsEl &&
          (fsEl === playerWrapperRef.current ||
            fsEl === iframeRef.current ||
            playerWrapperRef.current?.contains(fsEl))
      );
      setIsNativeFullscreen(active);

      const v = videoRef.current;
      if (v && effectiveSourceType === 'video' && effectiveUrl) {
        if (v.currentTime > 1) {
          lastKnownPlaybackTimeRef.current = v.currentTime;
        } else if (lastKnownPlaybackTimeRef.current > 1 && Math.abs(v.currentTime - lastKnownPlaybackTimeRef.current) > 1.5) {
          try {
            v.currentTime = lastKnownPlaybackTimeRef.current;
          } catch {
            // ignore seek error before metadata
          }
        }
        if (hlsRef.current && v.isConnected && hlsRef.current.media !== v) {
          pendingResumeTimeRef.current = lastKnownPlaybackTimeRef.current;
          setPlaybackReloadNonce((n) => n + 1);
        } else if (wasPlayingRef.current && v.paused && !v.ended) {
          v.play().catch(() => {});
        }
      }

      recomputeBoundsRef.current();
      window.setTimeout(() => recomputeBoundsRef.current(), 60);
      window.setTimeout(() => recomputeBoundsRef.current(), 280);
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
        void toggleFullscreen();
        return;
      }

      if (code === 'KeyC') {
        e.preventDefault();
        answeredSubEpisodesRef.current.add(episodeSessionKey);
        setSubPromptAnswered(true);
        subPromptAnsweredRef.current = true;
        setSubEnabled((prev) => {
          const next = !prev;
          sessionSubChoiceRef.current = { title, enabled: next };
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
          answeredSubEpisodesRef.current.add(episodeSessionKey);
          sessionSubChoiceRef.current = { title, enabled: subEnabled };
          setSubPromptAnswered(true);
          subPromptAnsweredRef.current = true;
        }
        if (v.paused || v.ended) {
          v.play().catch(() => {});
          showOsd(t(lang, 'تشغيل', 'Play'));
        } else {
          v.pause();
          showOsd(t(lang, 'إيقاف مؤقت', 'Pause'));
        }
        wakeHud();
        return;
      }

      if (code === 'ArrowRight' || code === 'KeyL') {
        e.preventDefault();
        e.stopPropagation();
        const step = code === 'KeyL' ? 10 : 5;
        const maxDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : v.currentTime + step;
        v.currentTime = Math.min(maxDur, v.currentTime + step);
        showOsd(`+${step} ${t(lang, 'ث', 's')}`);
        wakeHud();
        return;
      }

      if (code === 'ArrowLeft' || code === 'KeyJ') {
        e.preventDefault();
        e.stopPropagation();
        const step = code === 'KeyJ' ? 10 : 5;
        v.currentTime = Math.max(0, v.currentTime - step);
        showOsd(`-${step} ${t(lang, 'ث', 's')}`);
        wakeHud();
        return;
      }

      if (code === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const nextVol = Math.min(1, Number((v.volume + 0.1).toFixed(2)));
        setIsMuted(false);
        setVolume(nextVol);
        v.muted = false;
        v.volume = nextVol;
        showOsd(`${t(lang, 'الصوت', 'Volume')} ${Math.round(nextVol * 100)}%`);
        wakeHud();
        return;
      }

      if (code === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        const nextVol = Math.max(0, Number((v.volume - 0.1).toFixed(2)));
        setVolume(nextVol);
        setIsMuted(nextVol === 0);
        v.volume = nextVol;
        v.muted = nextVol === 0;
        showOsd(nextVol === 0 ? t(lang, 'كتم الصوت', 'Muted') : `${t(lang, 'الصوت', 'Volume')} ${Math.round(nextVol * 100)}%`);
        wakeHud();
        return;
      }

      if (code === 'KeyM') {
        e.preventDefault();
        e.stopPropagation();
        const nextMuted = !v.muted;
        setIsMuted(nextMuted);
        v.muted = nextMuted;
        showOsd(nextMuted ? t(lang, 'كتم الصوت', 'Muted') : `${t(lang, 'الصوت', 'Volume')} ${Math.round(v.volume * 100)}%`);
        wakeHud();
        return;
      }

      if (/^Digit[0-9]$/.test(code) && Number.isFinite(v.duration) && v.duration > 0) {
        e.preventDefault();
        const pct = parseInt(code.replace('Digit', ''), 10) * 10;
        v.currentTime = (v.duration * pct) / 100;
        showOsd(`${pct}%`);
        wakeHud();
      }
    };

    document.addEventListener('fullscreenchange', syncPlayerAfterTransition);
    document.addEventListener('webkitfullscreenchange', syncPlayerAfterTransition);
    window.addEventListener('orientationchange', syncPlayerAfterTransition);
    const orientationObj = typeof screen !== 'undefined' ? screen.orientation : undefined;
    orientationObj?.addEventListener?.('change', syncPlayerAfterTransition);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('fullscreenchange', syncPlayerAfterTransition);
      document.removeEventListener('webkitfullscreenchange', syncPlayerAfterTransition);
      window.removeEventListener('orientationchange', syncPlayerAfterTransition);
      orientationObj?.removeEventListener?.('change', syncPlayerAfterTransition);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [
    isViewportFullscreen,
    toggleFullscreen,
    wakeHud,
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
    episodeSessionKey,
    title,
    subEnabled,
    lang,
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

          const nextSubHash = computeSubHash(parsed);
          const curSourceKey = computeSourceKey(effectiveUrl);
          const pendingSwitch =
            pendingSwitchedAlignmentRef.current &&
            pendingSwitchedAlignmentRef.current.vttUrl === effectiveSubUrl
              ? pendingSwitchedAlignmentRef.current.alignment
              : null;
          if (pendingSwitch) {
            pendingSwitchedAlignmentRef.current = null;
          }

          const savedLocal = loadAlignmentFromLocalStorage(
            effectiveMediaKey,
            nextSubHash,
            curSourceKey
          );
          let nextAlignment: SubtitleAlignment;
          let shouldSaveAuto = false;
          if (pendingSwitch) {
            nextAlignment = pendingSwitch;
            shouldSaveAuto = true;
          } else if (savedLocal && savedLocal.source === 'auto') {
            nextAlignment = savedLocal;
            alignedPairsThisSessionRef.current.add(`${effectiveMediaKey}::${curSourceKey}`);
            const savedTrack = loadChosenSubtitleTrack(effectiveMediaKey, curSourceKey);
            setAutoSyncStatus({
              kind: 'done',
              residualSec: savedLocal.residualSec ?? 0.2,
              switched: Boolean(savedTrack && savedTrack.vttUrl === effectiveSubUrl),
            });
          } else if (pendingTrackRebaseRef.current) {
            nextAlignment = rebaseAlignmentForTrackSwitch(
              pendingTrackRebaseRef.current.alignment,
              pendingTrackRebaseRef.current.mediaTime
            );
          } else if (
            userNudgedThisSessionRef.current &&
            prevSubMetaRef.current &&
            prevSubMetaRef.current.mediaKey === effectiveMediaKey &&
            prevSubMetaRef.current.subHash === nextSubHash &&
            prevSubMetaRef.current.sourceKey !== curSourceKey &&
            isNonTrivialAlignment(prevSubMetaRef.current.alignment)
          ) {
            nextAlignment = carryOverAlignmentForSourceSwitch(prevSubMetaRef.current.alignment);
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
          if (shouldSaveAuto) {
            saveAlignmentToLocalStorage(effectiveMediaKey, nextSubHash, curSourceKey, nextAlignment);
            if (userId) {
              void saveSubtitleAlignmentFirestore(
                userId,
                effectiveMediaKey,
                nextSubHash,
                curSourceKey,
                nextAlignment
              ).catch(() => {});
            }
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

  // Direct / HLS <video> setup — keeps <video> mounted across source loads so fullscreen & user-activation persist
  useEffect(() => {
    const v = videoRef.current;
    attachedPipelineUrlRef.current = '';
    if (!v || effectiveSourceType !== 'video' || !effectiveUrl) {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (v) {
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch {
          // ignore cleanup errors
        }
      }
      setIsBuffering(false);
      return;
    }

    if (sessionStatus === 'expired') {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      setIsBuffering(false);
      return;
    }

    let cancelled = false;
    let mediaRecoverAttempted = false;
    let networkRecoverAttempts = 0;

    const onReady = () => {
      if (cancelled) return;
      setIsBuffering(false);
      v.playbackRate = playbackRateRef.current;
      const resumeAt =
        pendingResumeTimeRef.current !== null
          ? pendingResumeTimeRef.current
          : initialTimeRef.current;
      pendingResumeTimeRef.current = null;
      if (resumeAt > 1 && Math.abs(v.currentTime - resumeAt) > 2) {
        v.currentTime = resumeAt;
        setCurrentTimeDisplay(resumeAt);
      }
      if (v.duration && Number.isFinite(v.duration)) {
        setDurationDisplay(v.duration);
      }
      recomputeBoundsRef.current();
      if (subPromptAnsweredRef.current) {
        v.play().catch((err) => {
          if (cancelled) return;
          const errName = err instanceof Error ? err.name : '';
          if (errName === 'AbortError' || errName === 'NotAllowedError') return;
          setVideoError(formatPlaybackFailureMessage(err));
        });
      }
    };

    const startPlaybackPipeline = async () => {
      setVideoError('');
      setIsBuffering(true);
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
          attachedPipelineUrlRef.current = effectiveUrl;
          hls.loadSource(effectiveUrl);
          hls.attachMedia(v);
          hls.on(Hls.Events.MANIFEST_PARSED, onReady);
          hls.on(Hls.Events.ERROR, (_evt, data) => {
            if (cancelled) return;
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
          attachedPipelineUrlRef.current = effectiveUrl;
          v.src = effectiveUrl;
        } else {
          setVideoError(t(lang, 'المتصفح لا يدعم تشغيل بث M3U8 مباشرة.', 'Your browser does not support M3U8 playback natively.'));
        }
      } else {
        attachedPipelineUrlRef.current = effectiveUrl;
        v.src = effectiveUrl;
      }

      v.addEventListener('loadedmetadata', onReady);
    };

    void startPlaybackPipeline();

    return () => {
      cancelled = true;
      attachedPipelineUrlRef.current = '';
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
      setActiveMenu('subs');
      return;
    }
    const curMediaT =
      effectiveSourceType === 'video' ? videoRef.current?.currentTime ?? 0 : embedPlaybackTime;
    pendingTrackRebaseRef.current = {
      alignment: alignmentRef.current,
      mediaTime: curMediaT,
    };
    userPickedSubThisSessionRef.current = true;
    hasAutoSwitchedRef.current = true;
    setSubTrackError('');
    saveChosenSubtitleTrack(effectiveMediaKey, sourceKey, nextAlternateSubtitle);
    setSelectedRemoteSubUrl(nextAlternateSubtitle.vttUrl);
    setSubEnabled(true);
    setSubPromptAnswered(true);
    if (!nextAlternateSubtitle.isNaturalAlt) {
      onAutoSwitchSubtitleRef.current?.(nextAlternateSubtitle);
      onChangeSource(effectiveUrl, effectiveSourceType, nextAlternateSubtitle.vttUrl);
    }
  }, [nextAlternateSubtitle, onChangeSource, effectiveUrl, effectiveSourceType, effectiveMediaKey, sourceKey, embedPlaybackTime]);

  const activeWebSource = webSources.find((s) => s.url === effectiveUrl) || webSources[0];
  const activeQualityBadge = activeWebSource
    ? translateSubtitleMetaToken(activeWebSource.title, lang)
    : t(lang, 'المصدر', 'Source');
  const shortQualityLabel = (() => {
    const resMatch = activeQualityBadge.match(/\b(2160p|4K|1440p|1080p|720p|480p|360p)\b/i);
    if (resMatch) return resMatch[1].toUpperCase();
    return activeQualityBadge.length > 10 ? `${activeQualityBadge.slice(0, 9)}…` : activeQualityBadge;
  })();

  const progressPct =
    durationDisplay > 0 ? Math.min(100, Math.max(0, (currentTimeDisplay / durationDisplay) * 100)) : 0;
  const bufferedPct =
    durationDisplay > 0 ? Math.min(100, Math.max(progressPct, (bufferedEnd / durationDisplay) * 100)) : 0;

  return (
    <div className="w-full rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-black shadow-[0_24px_80px_rgba(0,0,0,0.85)]">
      {/* Fullscreenable Theater Container (Edge-to-Edge Video + Overlaid Controls + In-Frame Subtitles + Auto-Hiding HUD) */}
      <div
        ref={playerWrapperRef}
        onPointerDown={(e) => {
          lastPointerTypeRef.current = e.pointerType || 'mouse';
          wakeHud();
        }}
        onMouseMove={wakeHud}
        onTouchStart={wakeHud}
        className={`nyxo-player-root ${
          isViewportFullscreen
            ? 'fixed inset-0 z-50 flex h-[100dvh] w-full flex-col overflow-hidden rounded-none bg-black'
            : isNativeFullscreen
            ? 'relative flex h-full w-full flex-col overflow-hidden rounded-none bg-black'
            : 'relative w-full overflow-hidden rounded-[var(--nyxo-radius-card)] bg-black'
        }`}
      >
        {/* Full-Bleed Video Viewport */}
        <div
          ref={viewportBoxRef}
          className={`relative w-full bg-black ${
            isFullscreenActive ? 'min-h-0 flex-1 h-full' : 'aspect-video'
          }`}
        >
          <div
            aria-hidden={sessionStatus === 'expired' || showPrePlaySubPrompt}
            inert={sessionStatus === 'expired' || showPrePlaySubPrompt}
            className={`relative h-full w-full ${
              sessionStatus === 'expired' ? 'pointer-events-none select-none opacity-35' : ''
            }`}
          >
            {/* Always keep <video> mounted inside playerWrapperRef so fullscreen & gesture activation never break across episode loads */}
            <video
              ref={videoRef}
              playsInline
              crossOrigin="anonymous"
              onLoadedMetadata={() => {
                const v = videoRef.current;
                if (v && v.duration && Number.isFinite(v.duration)) {
                  setDurationDisplay(v.duration);
                }
                recomputeVideoFrameBounds();
              }}
              onLoadStart={() => {
                if (effectiveSourceType === 'video' && effectiveUrl) setIsBuffering(true);
              }}
              onWaiting={() => setIsBuffering(true)}
              onSeeking={() => setIsBuffering(true)}
              onSeeked={() => {
                setIsBuffering(false);
                if (videoRef.current) setCurrentTimeDisplay(videoRef.current.currentTime);
              }}
              onCanPlay={() => setIsBuffering(false)}
              onPlaying={() => {
                setIsBuffering(false);
                setIsPlaying(true);
                wasPlayingRef.current = true;
              }}
              onProgress={() => {
                const v = videoRef.current;
                if (!v || !v.buffered || v.buffered.length === 0) return;
                const end = v.buffered.end(v.buffered.length - 1);
                if (Number.isFinite(end)) setBufferedEnd(end);
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (lastPointerTypeRef.current !== 'mouse') {
                  if (activeMenu !== 'none') {
                    setActiveMenu('none');
                  } else if (hudVisible) {
                    setHudVisible(false);
                  } else {
                    wakeHud();
                  }
                  return;
                }
                toggleVideoPlayPause();
              }}
              onDoubleClick={(e) => {
                e.preventDefault();
                void toggleFullscreen();
              }}
              onError={() => {
                if (!effectiveUrl || effectiveSourceType !== 'video') return;
                if (attachedPipelineUrlRef.current !== effectiveUrl) return;
                setIsBuffering(false);
                if (hlsRef.current) return;
                const v = videoRef.current;
                if (v && v.currentTime > 0) {
                  lastKnownPlaybackTimeRef.current = v.currentTime;
                }
                const erroredUrl = effectiveUrl;
                if (/^\/api\/stream\//i.test(erroredUrl)) {
                  void refreshActiveSession({ force: true }).then((outcome) => {
                    if (attachedPipelineUrlRef.current !== erroredUrl) return;
                    if (outcome === 'expired') {
                      shouldResumeAfterReauthRef.current = true;
                      return;
                    }
                    const switched = onFailoverRef.current?.(erroredUrl);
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
                const switched = onFailoverRef.current?.(erroredUrl);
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
              className={
                effectiveSourceType === 'video' && effectiveUrl
                  ? 'h-full w-full bg-black object-contain'
                  : 'hidden'
              }
              onPlay={() => {
                setIsPlaying(true);
                wasPlayingRef.current = true;
                setAutoNextCountdown(null);
              }}
              onPause={() => {
                setIsPlaying(false);
                wasPlayingRef.current = false;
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
                wasPlayingRef.current = false;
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
                setCurrentTimeDisplay(v.currentTime);
                if (v.duration && Number.isFinite(v.duration)) {
                  setDurationDisplay(v.duration);
                }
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

            {/* Top Overlaid Info & Episode Bar (auto-hides when idle) */}
            {sessionStatus !== 'expired' && Boolean(effectiveUrl) && (
              <div
                className={`pointer-events-none absolute inset-x-0 top-0 z-[25] flex items-center justify-between gap-2 bg-gradient-to-b from-black/85 via-black/45 to-transparent pt-[max(0.6rem,env(safe-area-inset-top))] ps-[max(0.75rem,env(safe-area-inset-left))] pe-[max(0.75rem,env(safe-area-inset-right))] pb-5 transition-opacity duration-300 ${
                  hudVisible ? 'opacity-100' : 'opacity-0'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2 text-xs text-zinc-200">
                  <span className="truncate font-bold text-white">{title}</span>
                  {episodeBadge && (
                    <span className="hidden shrink-0 text-zinc-300 sm:inline">· {episodeBadge}</span>
                  )}
                </div>

                {isFullscreenActive && (hasPrevEpisode || hasNextEpisode) && (
                  <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
                    {hasPrevEpisode && onPrevEpisode && (
                      <button
                        type="button"
                        onClick={onPrevEpisode}
                        className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-zinc-700 bg-black/80 px-2.5 py-1 text-xs font-medium text-white backdrop-blur-sm hover:border-white"
                      >
                        {lang === 'ar' ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronLeft className="h-3.5 w-3.5" />}
                        <span>{t(lang, 'السابقة', 'Prev')}</span>
                      </button>
                    )}
                    {hasNextEpisode && onNextEpisode && (
                      <button
                        type="button"
                        onClick={onNextEpisode}
                        className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-zinc-700 bg-black/80 px-2.5 py-1 text-xs font-medium text-white backdrop-blur-sm hover:border-white"
                      >
                        <span>{t(lang, 'التالية', 'Next')}</span>
                        {lang === 'ar' ? <ChevronLeft className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Center Buffering / Play-Pause Overlay for touch & paused states */}
            {effectiveSourceType === 'video' &&
              effectiveUrl &&
              !videoError &&
              subPromptAnswered &&
              sessionStatus !== 'expired' && (
                <>
                  {isBuffering ? (
                    <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
                      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-black/65 text-white backdrop-blur-sm">
                        <Loader2 className="h-6 w-6 animate-spin" />
                      </div>
                    </div>
                  ) : (
                    (!isPlaying || hudVisible) && (
                      <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleVideoPlayPause();
                          }}
                          aria-label={isPlaying ? t(lang, 'إيقاف مؤقت', 'Pause') : t(lang, 'تشغيل', 'Play')}
                          className={`pointer-events-auto flex h-12 w-12 items-center justify-center rounded-full border border-white/25 bg-black/70 text-white shadow-lg backdrop-blur-sm transition hover:scale-105 hover:bg-black/90 sm:h-14 sm:w-14 ${
                            isPlaying ? 'sm:hidden' : ''
                          }`}
                        >
                          {isPlaying ? (
                            <Pause className="h-5 w-5 fill-current sm:h-6 sm:w-6" />
                          ) : (
                            <Play className="h-5 w-5 fill-current ps-0.5 sm:h-6 sm:w-6" />
                          )}
                        </button>
                      </div>
                    )
                  )}
                </>
              )}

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

          {effectiveSourceType !== 'video' && effectiveUrl ? (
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
          ) : !effectiveUrl ? (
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
          ) : null}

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
                  onClick={() => setActiveMenu('subs')}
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

          {/* Wake strip for embed iframes whose inner document captures pointer events */}
          {effectiveSourceType !== 'video' && effectiveUrl && !hudVisible && sessionStatus !== 'expired' && (
            <div
              onClick={(e) => {
                e.stopPropagation();
                wakeHud();
              }}
              onMouseEnter={wakeHud}
              onTouchStart={wakeHud}
              className="absolute inset-x-0 bottom-0 z-[25] h-5"
            />
          )}

          {/* Overlaid Player Control Bar (Seek, Play, Volume, Sources/Quality, Speed, Subtitles, Single Fullscreen) */}
          {(Boolean(effectiveUrl) || isFullscreenActive || isSearchingSources) && (
          <div
            ref={controlBarContainerRef}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            dir="ltr"
            className={`absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/95 via-black/75 to-transparent pt-6 ps-[max(0.5rem,env(safe-area-inset-left))] pe-[max(0.5rem,env(safe-area-inset-right))] pb-[max(0.4rem,env(safe-area-inset-bottom))] transition-opacity duration-200 sm:ps-[max(0.85rem,env(safe-area-inset-left))] sm:pe-[max(0.85rem,env(safe-area-inset-right))] sm:pb-[max(0.55rem,env(safe-area-inset-bottom))] ${
              hudVisible || activeMenu !== 'none'
                ? 'opacity-100'
                : 'pointer-events-none opacity-0'
            }`}
          >
            {/* Interactive Seek / Progress Bar */}
            {effectiveSourceType === 'video' && effectiveUrl && (
              <div className="relative mb-1.5 flex h-5 w-full items-center">
                <div className="pointer-events-none relative h-1 w-full overflow-hidden rounded-full bg-white/20">
                  <div
                    className="absolute inset-y-0 left-0 bg-white/35 transition-[width] duration-150"
                    style={{ width: `${bufferedPct}%` }}
                  />
                  <div
                    className="absolute inset-y-0 left-0 bg-white"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <input
                  type="range"
                  aria-label={t(lang, 'شريط التقديم', 'Seek')}
                  min={0}
                  max={durationDisplay > 0 ? durationDisplay : 100}
                  step={0.1}
                  disabled={durationDisplay <= 0 || sessionStatus === 'expired'}
                  value={
                    durationDisplay > 0
                      ? Math.min(currentTimeDisplay, durationDisplay)
                      : 0
                  }
                  onChange={(e) => {
                    const nextT = parseFloat(e.target.value);
                    const v = videoRef.current;
                    if (v && Number.isFinite(nextT)) {
                      v.currentTime = nextT;
                      setCurrentTimeDisplay(nextT);
                      lastKnownPlaybackTimeRef.current = nextT;
                    }
                    wakeHud();
                  }}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                />
              </div>
            )}

            {/* Compact Single-Row Control Strip (fits 390px cleanly) */}
            <div className="flex items-center justify-between gap-1 text-white sm:gap-2">
              {/* Left Cluster: Play/Pause, Volume, Time */}
              <div className="flex min-w-0 items-center gap-0.5 sm:gap-1.5">
                {effectiveSourceType === 'video' && effectiveUrl && (
                  <>
                    <button
                      type="button"
                      onClick={toggleVideoPlayPause}
                      aria-label={isPlaying ? t(lang, 'إيقاف مؤقت', 'Pause') : t(lang, 'تشغيل', 'Play')}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-white transition hover:bg-white/15"
                    >
                      {isPlaying ? (
                        <Pause className="h-4 w-4 fill-current" />
                      ) : (
                        <Play className="h-4 w-4 fill-current ps-0.5" />
                      )}
                    </button>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          const v = videoRef.current;
                          const nextMuted = !isMuted;
                          setIsMuted(nextMuted);
                          if (v) {
                            v.muted = nextMuted;
                            if (!nextMuted && v.volume === 0) {
                              v.volume = 0.8;
                              setVolume(0.8);
                            }
                          }
                          wakeHud();
                        }}
                        aria-label={isMuted ? t(lang, 'إلغاء الكتم', 'Unmute') : t(lang, 'كتم الصوت', 'Mute')}
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-white transition hover:bg-white/15"
                      >
                        {isMuted || volume === 0 ? (
                          <VolumeX className="h-4 w-4" />
                        ) : volume < 0.5 ? (
                          <Volume1 className="h-4 w-4" />
                        ) : (
                          <Volume2 className="h-4 w-4" />
                        )}
                      </button>

                      <input
                        type="range"
                        aria-label={t(lang, 'مستوى الصوت', 'Volume')}
                        min={0}
                        max={1}
                        step={0.05}
                        value={isMuted ? 0 : volume}
                        onChange={(e) => {
                          const val = parseFloat(e.target.value);
                          setVolume(val);
                          setIsMuted(val === 0);
                          if (videoRef.current) {
                            videoRef.current.volume = val;
                            videoRef.current.muted = val === 0;
                          }
                          wakeHud();
                        }}
                        className="hidden h-1 w-14 cursor-pointer accent-white sm:block"
                      />
                    </div>

                    <span className="ms-1 truncate font-mono-tabular text-[11px] text-zinc-200">
                      {formatPlaybackTime(currentTimeDisplay)}
                      {durationDisplay > 0 ? ` / ${formatPlaybackTime(durationDisplay)}` : ''}
                    </span>
                  </>
                )}

                {effectiveSourceType !== 'video' && (
                  <span className="px-1.5 text-[11px] font-medium text-zinc-300 truncate">
                    {episodeBadge || title}
                  </span>
                )}
              </div>

              {/* Right Cluster: Sources/Quality, Speed, Subtitles, Single Fullscreen */}
              <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
                {/* Sources & Quality Picker */}
                {(webSources.length > 0 || onSearchSources) && (
                  <div className="relative">
                    <button
                      type="button"
                      disabled={sessionStatus === 'expired'}
                      onClick={() =>
                        setActiveMenu((m) => (m === 'sources' ? 'none' : 'sources'))
                      }
                      aria-label={t(lang, 'المصادر والجودة', 'Sources & Quality')}
                      title={t(lang, 'المصادر والجودة', 'Sources & Quality')}
                      className={`inline-flex h-9 items-center gap-1 rounded-lg px-2 text-[11px] font-semibold transition disabled:cursor-not-allowed ${
                        showSourceMenu
                          ? 'bg-white text-black'
                          : 'text-zinc-100 hover:bg-white/15'
                      }`}
                    >
                      {isSearchingSources ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <SlidersHorizontal className="h-3.5 w-3.5" />
                      )}
                      <span className="max-w-[54px] truncate sm:max-w-[72px]">{shortQualityLabel}</span>
                    </button>

                    {showSourceMenu && sessionStatus !== 'expired' && (
                      <div
                        dir={lang === 'ar' ? 'rtl' : 'ltr'}
                        className={`${
                          isFullscreenActive
                            ? 'absolute bottom-11 end-0 z-50 w-[min(320px,calc(100vw-1.5rem))] max-h-[min(55dvh,320px)]'
                            : 'fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-50 max-h-[65dvh] sm:absolute sm:inset-x-auto sm:bottom-full sm:end-0 sm:mb-2 sm:w-[300px] sm:max-h-[min(55vh,320px)]'
                        } overflow-y-auto overscroll-contain space-y-2 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)]/95 p-3 shadow-2xl backdrop-blur-xl`}
                      >
                        <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                          <span className="text-xs font-bold text-white">
                            {t(lang, 'المصادر وجودة البث', 'Sources & Quality')}
                          </span>
                          <button
                            type="button"
                            onClick={() => setActiveMenu('none')}
                            aria-label={t(lang, 'إغلاق', 'Close')}
                            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 hover:bg-white/10 hover:text-white"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        {webSources.length > 0 ? (
                          <div className="space-y-1.5">
                            {webSources.map((src, idx) => {
                              const isCurrent = src.url === effectiveUrl;
                              return (
                                <button
                                  key={`${src.url}_${idx}`}
                                  type="button"
                                  onClick={() => {
                                    onChangeSource(src.url, src.sourceType);
                                    setActiveMenu('none');
                                  }}
                                  className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-start text-xs font-semibold transition ${
                                    isCurrent
                                      ? 'border-white bg-white text-black'
                                      : 'border-zinc-800 bg-black/80 text-zinc-200 hover:border-zinc-500'
                                  }`}
                                >
                                  <span className="truncate">
                                    {translateSubtitleMetaToken(src.title, lang)}
                                  </span>
                                  {isCurrent && <Check className="h-3.5 w-3.5 shrink-0" />}
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <p className="text-[11px] text-zinc-400">
                            {isSearchingSources
                              ? t(lang, 'جاري البحث عن المصادر...', 'Searching for sources...')
                              : t(lang, 'لا توجد مصادر إضافية حالياً.', 'No additional sources available.')}
                          </p>
                        )}

                        {onSearchSources && (
                          <button
                            type="button"
                            disabled={isSearchingSources}
                            onClick={() => {
                              onSearchSources();
                              setActiveMenu('none');
                            }}
                            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-black px-3 py-2 text-[11px] font-semibold text-zinc-200 transition hover:border-white hover:text-white disabled:opacity-60"
                          >
                            <RefreshCw className={`h-3.5 w-3.5 ${isSearchingSources ? 'animate-spin' : ''}`} />
                            <span>{t(lang, 'تحديث المصادر البديلة', 'Refresh Sources')}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Playback Speed Picker */}
                {effectiveSourceType === 'video' && effectiveUrl && (
                  <div className="relative">
                    <button
                      type="button"
                      disabled={sessionStatus === 'expired'}
                      onClick={() =>
                        setActiveMenu((m) => (m === 'speed' ? 'none' : 'speed'))
                      }
                      aria-label={t(lang, 'سرعة التشغيل', 'Playback Speed')}
                      title={t(lang, 'سرعة التشغيل', 'Playback Speed')}
                      className={`inline-flex h-9 items-center gap-1 rounded-lg px-2 font-mono-tabular text-[11px] font-semibold transition disabled:cursor-not-allowed ${
                        showSpeedMenu
                          ? 'bg-white text-black'
                          : 'text-zinc-100 hover:bg-white/15'
                      }`}
                    >
                      <Gauge className="hidden h-3.5 w-3.5 sm:inline" />
                      <span>{playbackRate}x</span>
                    </button>

                    {showSpeedMenu && sessionStatus !== 'expired' && (
                      <div
                        dir="ltr"
                        className="absolute bottom-11 end-0 z-50 grid w-36 max-h-[min(55dvh,220px)] grid-cols-2 gap-1 overflow-y-auto rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)]/95 p-1.5 shadow-2xl backdrop-blur-xl"
                      >
                        {PLAYBACK_RATES.map((rate) => (
                          <button
                            key={rate}
                            type="button"
                            onClick={() => {
                              setPlaybackRate(rate);
                              showOsd(`${t(lang, 'السرعة', 'Speed')} ${rate}x`);
                              setActiveMenu('none');
                            }}
                            className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 font-mono-tabular text-xs font-semibold transition ${
                              playbackRate === rate
                                ? 'bg-white text-black'
                                : 'text-zinc-200 hover:bg-white/10'
                            }`}
                          >
                            <span>{rate}x</span>
                            {playbackRate === rate && <Check className="h-3 w-3" />}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Subtitles Picker & Sync Status */}
                {(!isArabicOrigin || availableSubtitles.length > 0 || cues.length > 0) && (
                  <div className="relative">
                    <button
                      type="button"
                      disabled={sessionStatus === 'expired'}
                      onClick={() =>
                        setActiveMenu((m) => (m === 'subs' ? 'none' : 'subs'))
                      }
                      aria-label={t(lang, 'الترجمة', 'Subtitles')}
                      title={t(lang, 'الترجمة', 'Subtitles')}
                      className={`inline-flex h-9 items-center gap-1 rounded-lg px-2 text-[11px] font-semibold transition disabled:cursor-not-allowed ${
                        showSubMenu
                          ? 'bg-white text-black'
                          : subEnabled && cues.length > 0
                          ? 'bg-white/20 text-white hover:bg-white/30'
                          : 'text-zinc-200 hover:bg-white/15'
                      }`}
                    >
                      <Subtitles className="h-4 w-4" />
                      {availableSubtitles.length > 1 && (
                        <span className="hidden font-mono-tabular text-[10px] text-zinc-300 sm:inline">
                          {availableSubtitles.length}
                        </span>
                      )}
                    </button>

                    {showSubMenu && sessionStatus !== 'expired' && (
                      <div
                        dir={lang === 'ar' ? 'rtl' : 'ltr'}
                        className={`${
                          isFullscreenActive
                            ? 'absolute inset-x-auto end-0 bottom-11 z-50 w-[min(360px,calc(100vw-1.5rem))] max-h-[min(68dvh,380px)]'
                            : 'fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-50 max-h-[72dvh] sm:absolute sm:inset-x-auto sm:bottom-full sm:end-0 sm:z-40 sm:mb-2 sm:w-[min(390px,calc(100vw-2rem))] sm:max-h-[min(68vh,460px)]'
                        } overflow-y-auto overscroll-contain space-y-2.5 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)]/95 p-3.5 shadow-2xl backdrop-blur-xl`}
                      >
                        <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
                          <div className="min-w-0 space-y-0.5">
                            <span className="block text-xs font-bold text-white">
                              {t(lang, 'الترجمات المتاحة والمزامنة', 'Subtitles & Sync')}
                            </span>
                            <span className="block text-[10px] text-zinc-400">
                              {autoSyncStatus.kind === 'working'
                                ? t(
                                    lang,
                                    'جاري ضبط الترجمة تلقائياً...',
                                    'Aligning subtitles automatically...'
                                  )
                                : autoSyncStatus.kind === 'done'
                                ? autoSyncStatus.switched
                                  ? t(
                                      lang,
                                      'متزامن تلقائياً · تم اختيار ترجمة متوافقة',
                                      'Auto-synced · matched to this source'
                                    )
                                  : t(
                                      lang,
                                      `متزامن تلقائياً · انحراف ±${autoSyncStatus.residualSec.toFixed(1)} ث`,
                                      `Auto-synced · drift ±${autoSyncStatus.residualSec.toFixed(1)}s`
                                    )
                                : autoSyncStatus.kind === 'failed'
                                ? t(
                                    lang,
                                    'تعذّر ضبط الترجمة لهذا المصدر',
                                    'Could not align subtitles for this source'
                                  )
                                : t(
                                    lang,
                                    'اختر من أشهر الترجمات أو اضبط التوقيت',
                                    'Choose top tracks or fine-tune offset'
                                  )}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                answeredSubEpisodesRef.current.add(episodeSessionKey);
                                setSubPromptAnswered(true);
                                subPromptAnsweredRef.current = true;
                                setSubEnabled((v) => {
                                  const next = !v;
                                  sessionSubChoiceRef.current = { title, enabled: next };
                                  return next;
                                });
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
                              onClick={() => setActiveMenu('none')}
                              aria-label={t(lang, 'إغلاق', 'Close')}
                              className="flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-700 bg-black text-zinc-300 transition hover:border-white hover:text-white"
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
                                      userPickedSubThisSessionRef.current = true;
                                      hasAutoSwitchedRef.current = true;
                                      setSubTrackError('');
                                      saveChosenSubtitleTrack(effectiveMediaKey, sourceKey, sub);
                                      setSelectedRemoteSubUrl(sub.vttUrl);
                                      setSubEnabled(true);
                                      answeredSubEpisodesRef.current.add(episodeSessionKey);
                                      sessionSubChoiceRef.current = { title, enabled: true };
                                      setSubPromptAnswered(true);
                                      subPromptAnsweredRef.current = true;
                                      if (!sub.isNaturalAlt) {
                                        onAutoSwitchSubtitleRef.current?.(sub);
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
                            {/* Fine Timing Offset Controls */}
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
                      </div>
                    )}
                  </div>
                )}

                {/* Single Fullscreen Control (fixed position in normal & fullscreen states) */}
                <button
                  type="button"
                  disabled={sessionStatus === 'expired'}
                  onClick={() => {
                    void toggleFullscreen();
                  }}
                  aria-label={isFullscreenActive ? t(lang, 'تصغير', 'Exit Fullscreen') : t(lang, 'ملء الشاشة', 'Fullscreen')}
                  title={isFullscreenActive ? t(lang, 'تصغير (F)', 'Exit Fullscreen (F)') : t(lang, 'ملء الشاشة (F)', 'Fullscreen (F)')}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-white transition hover:bg-white/15 disabled:cursor-not-allowed"
                >
                  {isFullscreenActive ? (
                    <Minimize2 className="h-4 w-4" />
                  ) : (
                    <Maximize2 className="h-4 w-4" />
                  )}
                </button>
              </div>
            </div>
          </div>
          )}
          </div>

          {/* Pre-Playback Arabic Subtitle Confirmation Prompt — rendered INSIDE playerWrapperRef (so it stays visible in fullscreen)
              but OUTSIDE the inert video subtree (so buttons remain clickable on desktop & mobile). */}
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
              className={`${
                isFullscreenActive ? 'absolute' : 'fixed'
              } inset-0 z-[70] flex items-center justify-center overflow-y-auto overscroll-contain bg-black/80 p-3 backdrop-blur-sm focus:outline-none sm:p-4`}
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
    </div>
  );
}
