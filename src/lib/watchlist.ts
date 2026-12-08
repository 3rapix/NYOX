import type { LibraryMedia, MediaType, WatchStatus } from '../types/media';
import type { AppLang } from './i18n';

export const DEFAULT_MOVIE_RUNTIME_SECONDS = 7200; // 2h estimate when runtime unknown
export const DEFAULT_SERIES_EPISODE_SECONDS = 2700; // 45m estimate
export const DEFAULT_ANIME_EPISODE_SECONDS = 1440; // 24m estimate

export const COMPLETION_PERCENT_THRESHOLD = 0.9;
export const COMPLETION_REMAINING_SECONDS_THRESHOLD = 120;

export function toTimestampMs(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof ts === 'object' && 'toMillis' in ts && typeof (ts as { toMillis?: unknown }).toMillis === 'function') {
    return (ts as { toMillis: () => number }).toMillis();
  }
  return 0;
}

export function isCompletionThresholdMet(
  positionSeconds: number,
  durationSeconds: number
): boolean {
  if (!Number.isFinite(positionSeconds) || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return false;
  }
  const ratio = positionSeconds / durationSeconds;
  const remaining = durationSeconds - positionSeconds;
  return (
    ratio >= COMPLETION_PERCENT_THRESHOLD ||
    (remaining <= COMPLETION_REMAINING_SECONDS_THRESHOLD && positionSeconds >= 60)
  );
}

export function getEffectiveWatchStatus(item: LibraryMedia): WatchStatus {
  if (
    item.watchStatus === 'unwatched' ||
    item.watchStatus === 'watching' ||
    item.watchStatus === 'completed'
  ) {
    return item.watchStatus;
  }
  const pos = Number(item.lastPositionSeconds || 0);
  const dur = Number(item.lastDurationSeconds || 0);
  if (item.mediaType === 'movie' && isCompletionThresholdMet(pos, dur)) {
    return 'completed';
  }
  if (pos > 5 || (item.lastWatchedEpisode || 1) > 1 || (item.lastWatchedSeason || 1) > 1) {
    return 'watching';
  }
  return 'unwatched';
}

export function computeAutoWatchStatus(params: {
  currentStatus: WatchStatus;
  mediaType: MediaType;
  seasonNumber: number;
  episodeNumber: number;
  positionSeconds: number;
  durationSeconds: number;
  isFinalEpisode?: boolean;
}): WatchStatus {
  const {
    currentStatus,
    mediaType,
    seasonNumber,
    episodeNumber,
    positionSeconds,
    durationSeconds,
    isFinalEpisode = false,
  } = params;

  const finishedNow = isCompletionThresholdMet(positionSeconds, durationSeconds);

  if (mediaType === 'movie') {
    if (finishedNow) return 'completed';
    if (currentStatus === 'completed') return 'completed';
    if (positionSeconds >= 5) return 'watching';
    return currentStatus;
  }

  if (isFinalEpisode && finishedNow) return 'completed';
  if (currentStatus === 'completed') return 'completed';
  if (positionSeconds >= 5 || episodeNumber > 1 || seasonNumber > 1) {
    return 'watching';
  }
  return currentStatus;
}

export function watchStatusLabel(status: WatchStatus, lang: AppLang): string {
  if (lang === 'en') {
    switch (status) {
      case 'unwatched':
        return 'Unwatched';
      case 'watching':
        return 'In Progress';
      case 'completed':
        return 'Completed';
    }
  }
  switch (status) {
    case 'unwatched':
      return 'لم يُشاهد';
    case 'watching':
      return 'جاري';
    case 'completed':
      return 'مكتمل';
  }
}

export function sortByManualOrder(items: LibraryMedia[]): LibraryMedia[] {
  return [...items].sort((a, b) => {
    const aHasOrder = typeof a.order === 'number' && Number.isFinite(a.order);
    const bHasOrder = typeof b.order === 'number' && Number.isFinite(b.order);
    if (aHasOrder && bHasOrder) {
      if ((a.order as number) !== (b.order as number)) {
        return (a.order as number) - (b.order as number);
      }
    } else if (aHasOrder !== bHasOrder) {
      // Legacy docs created prior to manual ordering appear in their original chronological slot before newly appended items
      return aHasOrder ? 1 : -1;
    }
    const timeDiff =
      toTimestampMs(a.addedAt || a.createdAt) - toTimestampMs(b.addedAt || b.createdAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

export function getNextAppendOrder(items: LibraryMedia[]): number {
  let maxOrder = items.length;
  for (const item of items) {
    if (typeof item.order === 'number' && Number.isFinite(item.order) && item.order > maxOrder) {
      maxOrder = item.order;
    }
  }
  return Math.floor(maxOrder) + 1;
}

export function estimateDefaultEpisodeSeconds(mediaType: MediaType): number {
  return mediaType === 'anime' || mediaType === 'cartoon'
    ? DEFAULT_ANIME_EPISODE_SECONDS
    : DEFAULT_SERIES_EPISODE_SECONDS;
}

export function estimateItemRuntimeSeconds(item: LibraryMedia): number {
  if (typeof item.runtimeSeconds === 'number' && Number.isFinite(item.runtimeSeconds) && item.runtimeSeconds > 0) {
    return item.runtimeSeconds;
  }
  if (item.mediaType === 'movie') {
    return item.lastDurationSeconds > 60 ? item.lastDurationSeconds : DEFAULT_MOVIE_RUNTIME_SECONDS;
  }
  const epDur =
    item.lastDurationSeconds > 60
      ? item.lastDurationSeconds
      : estimateDefaultEpisodeSeconds(item.mediaType);
  return Math.max(1, item.totalEpisodes || 1) * epDur;
}

export function estimateItemProgressMetrics(item: LibraryMedia): {
  status: WatchStatus;
  watchedSeconds: number;
  remainingSeconds: number;
  totalSeconds: number;
  progressPercent: number;
} {
  const status = getEffectiveWatchStatus(item);
  const totalSeconds = estimateItemRuntimeSeconds(item);

  if (status === 'completed') {
    return {
      status,
      watchedSeconds: totalSeconds,
      remainingSeconds: 0,
      totalSeconds,
      progressPercent: 100,
    };
  }

  if (status === 'unwatched') {
    return {
      status,
      watchedSeconds: 0,
      remainingSeconds: totalSeconds,
      totalSeconds,
      progressPercent: 0,
    };
  }

  if (item.mediaType === 'movie') {
    const watched = Math.min(totalSeconds, Math.max(0, Number(item.lastPositionSeconds || 0)));
    const remaining = Math.max(0, totalSeconds - watched);
    const pct = totalSeconds > 0 ? Math.min(99, Math.round((watched / totalSeconds) * 100)) : 0;
    return {
      status,
      watchedSeconds: watched,
      remainingSeconds: remaining,
      totalSeconds,
      progressPercent: pct,
    };
  }

  const avgEp =
    item.lastDurationSeconds > 60
      ? item.lastDurationSeconds
      : estimateDefaultEpisodeSeconds(item.mediaType);
  const totalEps = Math.max(1, item.totalEpisodes || 1);
  const totalSeasons = Math.max(1, item.totalSeasons || 1);
  const epsPerSeason = Math.max(1, Math.round(totalEps / totalSeasons));
  const currentSeason = Math.max(1, item.lastWatchedSeason || 1);
  const currentEpisode = Math.max(1, item.lastWatchedEpisode || 1);
  const estCumulativeEp = Math.min(
    totalEps,
    (currentSeason - 1) * epsPerSeason + currentEpisode
  );
  const priorEps = Math.max(0, estCumulativeEp - 1);
  const currentEpPos = Math.min(avgEp, Math.max(0, Number(item.lastPositionSeconds || 0)));
  const watched = Math.min(totalSeconds, priorEps * avgEp + currentEpPos);
  const remaining = Math.max(0, totalSeconds - watched);
  const pct = totalSeconds > 0 ? Math.min(99, Math.round((watched / totalSeconds) * 100)) : 0;
  return {
    status,
    watchedSeconds: watched,
    remainingSeconds: remaining,
    totalSeconds,
    progressPercent: pct,
  };
}

export function formatRemainingDurationLabel(remainingSeconds: number, lang: AppLang): string {
  const clamped = Math.max(0, Math.round(remainingSeconds));
  if (clamped < 60) {
    return lang === 'en' ? `${clamped}s left` : `متبقي ${clamped} ث`;
  }
  const totalMins = Math.round(clamped / 60);
  if (totalMins < 60) {
    return lang === 'en' ? `${totalMins}m left` : `متبقي ${totalMins} د`;
  }
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (lang === 'en') {
    return mins > 0 ? `${hours}h ${mins}m left` : `${hours}h left`;
  }
  return mins > 0 ? `متبقي ${hours} س ${mins} د` : `متبقي ${hours} ساعة`;
}

export function formatItemProgressSummary(item: LibraryMedia, lang: AppLang): string {
  const metrics = estimateItemProgressMetrics(item);
  if (metrics.status === 'completed') {
    return lang === 'en' ? 'Completed · 100%' : 'مكتمل · 100%';
  }
  if (metrics.status === 'unwatched') {
    return lang === 'en' ? 'Not started' : 'لم يُشاهد بعد';
  }
  if (item.mediaType === 'movie') {
    if (metrics.progressPercent > 0 && item.lastDurationSeconds > 0) {
      return `${metrics.progressPercent}% · ${formatRemainingDurationLabel(
        metrics.remainingSeconds,
        lang
      )}`;
    }
    const mins = Math.max(1, Math.round((item.lastPositionSeconds || 0) / 60));
    return lang === 'en' ? `${mins}m watched` : `شاهدت ${mins} دقيقة`;
  }
  const s = item.lastWatchedSeason || 1;
  const e = item.lastWatchedEpisode || 1;
  return lang === 'en' ? `Season ${s} · Episode ${e}` : `الموسم ${s} · الحلقة ${e}`;
}

export interface DashboardMetrics {
  orderedItems: LibraryMedia[];
  totalCount: number;
  completedCount: number;
  watchingCount: number;
  unwatchedCount: number;
  hoursWatched: number;
  hoursRemaining: number;
  nextUp: LibraryMedia | null;
  continueList: LibraryMedia[];
}

export function computeDashboardMetrics(items: LibraryMedia[]): DashboardMetrics {
  const orderedItems = sortByManualOrder(items);
  let completedCount = 0;
  let watchingCount = 0;
  let unwatchedCount = 0;
  let watchedSecondsTotal = 0;
  let remainingSecondsTotal = 0;
  let nextUp: LibraryMedia | null = null;
  const watchingItems: LibraryMedia[] = [];

  for (const item of orderedItems) {
    const metrics = estimateItemProgressMetrics(item);
    watchedSecondsTotal += metrics.watchedSeconds;
    remainingSecondsTotal += metrics.remainingSeconds;

    if (metrics.status === 'completed') {
      completedCount += 1;
    } else if (metrics.status === 'watching') {
      watchingCount += 1;
      watchingItems.push(item);
    } else {
      unwatchedCount += 1;
      if (!nextUp) {
        nextUp = item;
      }
    }
  }

  const continueList = [...watchingItems]
    .sort((a, b) => {
      const timeDiff = toTimestampMs(b.updatedAt) - toTimestampMs(a.updatedAt);
      if (timeDiff !== 0) return timeDiff;
      return (a.order ?? 0) - (b.order ?? 0);
    })
    .slice(0, 5);

  return {
    orderedItems,
    totalCount: orderedItems.length,
    completedCount,
    watchingCount,
    unwatchedCount,
    hoursWatched: Number((watchedSecondsTotal / 3600).toFixed(1)),
    hoursRemaining: Number((remainingSecondsTotal / 3600).toFixed(1)),
    nextUp,
    continueList,
  };
}

export interface ParsedBulkLine {
  lineNumber: number;
  title: string;
  year: number;
  rawLine: string;
}

export interface FailedBulkLine {
  lineNumber: number;
  rawLine: string;
  reason: 'invalid_format' | 'invalid_year' | 'title_too_long' | 'write_failed';
}

const TITLE_YEAR_LINE_RE = /^(.+?)\s*\((\d{4})\)\s*$/;

export function parseBulkTitleYearLines(rawText: string): {
  parsed: ParsedBulkLine[];
  failed: FailedBulkLine[];
} {
  const lines = String(rawText || '').split(/\r?\n/);
  const parsed: ParsedBulkLine[] = [];
  const failed: FailedBulkLine[] = [];

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const lineNumber = index + 1;
    const match = TITLE_YEAR_LINE_RE.exec(trimmed);
    if (!match) {
      failed.push({
        lineNumber,
        rawLine: trimmed,
        reason: 'invalid_format',
      });
      return;
    }

    const title = match[1].trim();
    const year = Number(match[2]);

    if (!title) {
      failed.push({
        lineNumber,
        rawLine: trimmed,
        reason: 'invalid_format',
      });
      return;
    }

    if (title.length > 200) {
      failed.push({
        lineNumber,
        rawLine: trimmed,
        reason: 'title_too_long',
      });
      return;
    }

    if (!Number.isInteger(year) || year < 1880 || year > 2100) {
      failed.push({
        lineNumber,
        rawLine: trimmed,
        reason: 'invalid_year',
      });
      return;
    }

    parsed.push({
      lineNumber,
      title,
      year,
      rawLine: trimmed,
    });
  });

  return { parsed, failed };
}
