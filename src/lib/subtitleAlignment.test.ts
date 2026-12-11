import { describe, expect, it } from 'vitest';
import {
  buildAlignmentStorageKey,
  buildFirestoreAlignmentDocId,
  carryOverAlignmentForSourceSwitch,
  computeSourceKey,
  computeSubHash,
  createDefaultAlignment,
  editAlignmentOffsetOnly,
  fitLinearCalibration,
  mapMediaToCueTime,
  rebaseAlignmentForTrackSwitch,
  shouldAutoApplyServerAlignment,
  type SubtitleAlignment,
} from './subtitleAlignment';
import {
  filterAdvertCuesPreservingOthers,
  isSubtitlePromoOrAdBlock,
} from './subtitleSanitizer';

describe('subtitleAlignment model & automatic guardrails', () => {
  it('computes stable content hashes independent of proxy URLs', () => {
    const cues = Array.from({ length: 250 }, (_, i) => ({ start: i * 3.5 + 1.25 }));
    const hashA = computeSubHash(cues);
    const cuesModifiedLate = cues.map((c, idx) => (idx === 220 ? { start: 9999 } : c));
    expect(computeSubHash(cuesModifiedLate)).toBe(hashA);

    const cuesModifiedEarly = cues.map((c, idx) => (idx === 10 ? { start: 999 } : c));
    expect(computeSubHash(cuesModifiedEarly)).not.toBe(hashA);

    const k1 = computeSourceKey('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2F4k.m3u8&ref=none&hg=abc123');
    const k2 = computeSourceKey('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2F4k.m3u8&ref=none&hg=xyz999');
    const k3 = computeSourceKey('/api/stream/hls?url=https%3A%2F%2Fcdn.example%2F1080p.m3u8&ref=none');
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);

    expect(buildAlignmentStorageKey('movie_1', hashA, k1)).toBe(
      `nyxo_sub_align::movie_1::${hashA}::${k1}`
    );
    expect(buildFirestoreAlignmentDocId('movie_1::s1e1', hashA, k1)).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
  });

  it('fits linear scale and offset accurately from 2 window anchors across full runtime', () => {
    const trueScale = 1.0427;
    const trueOffset = -12.5;
    const fit = fitLinearCalibration([
      { media: 300, cue: 300 * trueScale + trueOffset },
      { media: 4500, cue: 4500 * trueScale + trueOffset },
    ]);

    expect(fit.scale).toBeCloseTo(trueScale, 4);
    expect(fit.offsetSec).toBeCloseTo(trueOffset, 2);

    const aligned: SubtitleAlignment = {
      offsetSec: fit.offsetSec,
      scale: fit.scale,
      anchors: fit.anchors,
      source: 'auto',
      confidence: 0.9,
      residualSec: 0.1,
    };

    for (const m of [600, 1800, 3600, 6000]) {
      const expectedCue = m * trueScale + trueOffset;
      expect(Math.abs(mapMediaToCueTime(m, aligned) - expectedCue)).toBeLessThan(0.1);
    }

    const fit3 = fitLinearCalibration([
      { media: 0, cue: 2 },
      { media: 1000, cue: 1003 },
      { media: 2000, cue: 2004 },
    ]);
    expect(fit3.scale).toBeCloseTo(1.001, 5);
    expect(fit3.offsetSec).toBeCloseTo(2, 3);
    expect(fit3.residualSec).toBe(0);
  });

  it('edits offsetSec without wiping anchors and shifts mapped times accurately', () => {
    const autoAligned: SubtitleAlignment = {
      offsetSec: 1.4,
      scale: 1.0005,
      anchors: [
        { media: 300, cue: 301.55 },
        { media: 4500, cue: 4503.65 },
      ],
      source: 'auto',
      confidence: 0.92,
      residualSec: 0.1,
    };
    const nudged = editAlignmentOffsetOnly(autoAligned, autoAligned.offsetSec + 0.5);
    expect(nudged.anchors).toHaveLength(2);
    expect(nudged.scale).toBe(1.0005);
    expect(nudged.offsetSec).toBe(1.9);
    expect(nudged.source).toBe('manual');

    expect(mapMediaToCueTime(2400, nudged)).toBeCloseTo(2400 * 1.0005 + 1.9, 2);
    expect(mapMediaToCueTime(7000, nudged)).toBeCloseTo(7000 * 1.0005 + 1.9, 2);
  });

  it('enforces score1 >= 0.35, residual <= 0.4, session nudge protection, and source carry-over', () => {
    const manual: SubtitleAlignment = {
      offsetSec: 2.0,
      scale: 1.001,
      anchors: [
        { media: 200, cue: 202.2 },
        { media: 3200, cue: 3205.2 },
      ],
      source: 'manual',
      confidence: 0.99,
      residualSec: 0.05,
    };

    const serverCandidate = {
      anchors: [{ media: 200, cue: 202.2 }],
      residualSec: 0.2,
      score1: 0.72,
    };

    // Never overwrite manual nudge in session
    expect(shouldAutoApplyServerAlignment(serverCandidate, manual, true)).toBe(false);
    expect(shouldAutoApplyServerAlignment(serverCandidate, manual, false)).toBe(false);

    // Check thresholds on fresh default state
    const fresh = createDefaultAlignment();
    expect(
      shouldAutoApplyServerAlignment({ anchors: serverCandidate.anchors, residualSec: 0.45, score1: 0.7 }, fresh)
    ).toBe(false);
    expect(
      shouldAutoApplyServerAlignment({ anchors: serverCandidate.anchors, residualSec: 0.2, score1: 0.3 }, fresh)
    ).toBe(false);
    expect(
      shouldAutoApplyServerAlignment({ anchors: [], residualSec: 0.1, score1: 0.8 }, fresh)
    ).toBe(false);
    expect(
      shouldAutoApplyServerAlignment({ anchors: serverCandidate.anchors, residualSec: 0.35, score1: 0.36 }, fresh)
    ).toBe(true);

    // Re-base on track switch keeps alignment at current media time
    const carriedTrack = rebaseAlignmentForTrackSwitch(manual, 1000);
    expect(carriedTrack.offsetSec).toBeCloseTo(3.0, 1);
    expect(carriedTrack.source).toBe('auto');

    // Carry-over on stream source switch preserves full alignment
    const carriedSource = carryOverAlignmentForSourceSwitch(manual);
    expect(carriedSource).toEqual(manual);
  });
});

describe('subtitleSanitizer advert cue hygiene', () => {
  it('drops advert cues and the empty cue following them while leaving normal cues byte-identical', () => {
    const input = [
      'WEBVTT',
      '',
      '1',
      '00:00:01.000 --> 00:00:04.000',
      'اشترك معنا على getray.app',
      '',
      '2',
      '00:00:04.000 --> 00:00:05.000',
      '   ',
      '',
      '3',
      '00:00:06.123 --> 00:00:09.456',
      'مرحباً بك يا صديقي',
      'كيف حالك اليوم؟',
      '',
      '4',
      '00:00:10.000 --> 00:00:12.000',
      'Downloaded from OpenSubtitles',
      '',
      '5',
      '00:00:13.000 --> 00:00:15.000',
      'تابعنا للمزيد',
      '',
      '6',
      '00:00:15.500 --> 00:00:16.000',
      '',
      '',
      '7',
      '00:00:17.000 --> 00:00:19.000',
      'https://spam.example/subs',
      '',
      '8',
      '00:00:20.000 --> 00:00:23.000',
      'المشهد الأخير هنا.',
    ].join('\n');

    const cleaned = filterAdvertCuesPreservingOthers(input);
    expect(cleaned).toBe(
      [
        'WEBVTT',
        '',
        '3',
        '00:00:06.123 --> 00:00:09.456',
        'مرحباً بك يا صديقي',
        'كيف حالك اليوم؟',
        '',
        '8',
        '00:00:20.000 --> 00:00:23.000',
        'المشهد الأخير هنا.',
      ].join('\n')
    );

    expect(isSubtitlePromoOrAdBlock('Subscene.com - Arabic')).toBe(true);
    expect(isSubtitlePromoOrAdBlock('مرحباً بك في نيويورك')).toBe(false);
  });
});
