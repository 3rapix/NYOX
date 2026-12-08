import { describe, expect, it } from 'vitest';
import type { LibraryMedia } from '../types/media';
import {
  computeAutoWatchStatus,
  computeDashboardMetrics,
  getEffectiveWatchStatus,
  getNextAppendOrder,
  parseBulkTitleYearLines,
  sortByManualOrder,
} from './watchlist';

function makeMedia(overrides: Partial<LibraryMedia> & { id: string }): LibraryMedia {
  return {
    ownerId: 'user_1',
    title: 'Sample Title',
    mediaType: 'movie',
    year: 2020,
    totalEpisodes: 1,
    totalSeasons: 1,
    loadedSeasonsCount: 1,
    subtitleLanguage: 'مترجم للعربية',
    hasMoreSeasons: false,
    lastWatchedSeason: 1,
    lastWatchedEpisode: 1,
    lastPositionSeconds: 0,
    lastDurationSeconds: 7200,
    ...overrides,
  };
}

describe('watchlist helpers', () => {
  it('parses Title (Year) bulk lines and reports exact failures without discarding order', () => {
    const input = [
      'Inception (2010)',
      '   ',
      'الفيل الأزرق (2014)',
      '1917 (2019)',
      'Missing Year Line',
      'Broken Year (abcd)',
      'Way Too Old (1750)',
      'Spider-Man: Into the Spider-Verse (2018)',
    ].join('\n');

    const res = parseBulkTitleYearLines(input);
    expect(res.parsed).toHaveLength(4);
    expect(res.parsed.map((p) => `${p.title} (${p.year})`)).toEqual([
      'Inception (2010)',
      'الفيل الأزرق (2014)',
      '1917 (2019)',
      'Spider-Man: Into the Spider-Verse (2018)',
    ]);
    expect(res.failed).toHaveLength(3);
    expect(res.failed.map((f) => ({ line: f.lineNumber, raw: f.rawLine, reason: f.reason }))).toEqual([
      { line: 5, raw: 'Missing Year Line', reason: 'invalid_format' },
      { line: 6, raw: 'Broken Year (abcd)', reason: 'invalid_format' },
      { line: 7, raw: 'Way Too Old (1750)', reason: 'invalid_year' },
    ]);
  });

  it('auto-transitions status for movies and series across thresholds', () => {
    expect(
      computeAutoWatchStatus({
        currentStatus: 'unwatched',
        mediaType: 'movie',
        seasonNumber: 1,
        episodeNumber: 1,
        positionSeconds: 120,
        durationSeconds: 7200,
      })
    ).toBe('watching');

    expect(
      computeAutoWatchStatus({
        currentStatus: 'watching',
        mediaType: 'movie',
        seasonNumber: 1,
        episodeNumber: 1,
        positionSeconds: 6500,
        durationSeconds: 7200,
      })
    ).toBe('completed');

    expect(
      computeAutoWatchStatus({
        currentStatus: 'watching',
        mediaType: 'movie',
        seasonNumber: 1,
        episodeNumber: 1,
        positionSeconds: 7100,
        durationSeconds: 7200,
      })
    ).toBe('completed');

    expect(
      computeAutoWatchStatus({
        currentStatus: 'watching',
        mediaType: 'series',
        seasonNumber: 2,
        episodeNumber: 10,
        positionSeconds: 2600,
        durationSeconds: 2700,
        isFinalEpisode: false,
      })
    ).toBe('watching');

    expect(
      computeAutoWatchStatus({
        currentStatus: 'watching',
        mediaType: 'series',
        seasonNumber: 2,
        episodeNumber: 10,
        positionSeconds: 2600,
        durationSeconds: 2700,
        isFinalEpisode: true,
      })
    ).toBe('completed');
  });

  it('strictly preserves manual order instead of sorting by year or title', () => {
    const items = [
      makeMedia({ id: 'c', title: 'A Movie', year: 2024, order: 3 }),
      makeMedia({ id: 'a', title: 'Z Movie', year: 1995, order: 1 }),
      makeMedia({ id: 'b', title: 'M Movie', year: 2010, order: 2 }),
    ];

    const sorted = sortByManualOrder(items);
    expect(sorted.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(getNextAppendOrder(items)).toBe(4);
  });

  it('computes dashboard metrics: strictly 1 nextUp, up to 5 continueList, and hours watched/remaining', () => {
    const items = [
      makeMedia({ id: '1', order: 1, watchStatus: 'completed', lastDurationSeconds: 7200 }),
      makeMedia({ id: '2', order: 2, watchStatus: 'watching', lastPositionSeconds: 3600, lastDurationSeconds: 7200, updatedAt: 500 }),
      makeMedia({ id: '3', order: 3, watchStatus: 'watching', lastPositionSeconds: 1800, lastDurationSeconds: 7200, updatedAt: 400 }),
      makeMedia({ id: '4', order: 4, watchStatus: 'watching', lastPositionSeconds: 1800, lastDurationSeconds: 7200, updatedAt: 300 }),
      makeMedia({ id: '5', order: 5, watchStatus: 'watching', lastPositionSeconds: 1800, lastDurationSeconds: 7200, updatedAt: 200 }),
      makeMedia({ id: '6', order: 6, watchStatus: 'watching', lastPositionSeconds: 1800, lastDurationSeconds: 7200, updatedAt: 100 }),
      makeMedia({ id: '7', order: 7, watchStatus: 'watching', lastPositionSeconds: 1800, lastDurationSeconds: 7200, updatedAt: 50 }),
      makeMedia({ id: '8', order: 8, watchStatus: 'unwatched', lastDurationSeconds: 3600 }),
      makeMedia({ id: '9', order: 9, watchStatus: 'unwatched', lastDurationSeconds: 3600 }),
    ];

    const metrics = computeDashboardMetrics(items);
    expect(metrics.totalCount).toBe(9);
    expect(metrics.completedCount).toBe(1);
    expect(metrics.watchingCount).toBe(6);
    expect(metrics.unwatchedCount).toBe(2);
    expect(metrics.nextUp?.id).toBe('8');
    expect(metrics.continueList).toHaveLength(5);
    expect(metrics.continueList.map((i) => i.id)).toEqual(['2', '3', '4', '5', '6']);
    expect(metrics.hoursWatched).toBe(5.5);
    expect(metrics.hoursRemaining).toBe(10.5);
    expect(getEffectiveWatchStatus(makeMedia({ id: 'legacy', lastPositionSeconds: 300 }))).toBe('watching');
  });
});
