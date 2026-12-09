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
  formatCalibrationSummary,
  mapMediaToCueTime,
  rebaseAlignmentForTrackSwitch,
  recordCalibrationPoint,
  shouldAutoApplyServerAlignment,
  type SubtitleAlignment,
} from './subtitleAlignment';
import {
  filterAdvertCuesPreservingOthers,
  isSubtitlePromoOrAdBlock,
} from './subtitleSanitizer';

describe('subtitleAlignment model & calibration', () => {
  it('computes stable content hashes independent of proxy URLs', () => {
    const cues = Array.from({ length: 250 }, (_, i) => ({ start: i * 3.5 + 1.25 }));
    const hashA = computeSubHash(cues);
    // Changing cue #220 (past first 200) does not change hash of first 200 cue starts
    const cuesModifiedLate = cues.map((c, idx) => (idx === 220 ? { start: 9999 } : c));
    expect(computeSubHash(cuesModifiedLate)).toBe(hashA);

    // Changing cue #10 changes hash
    const cuesModifiedEarly = cues.map((c, idx) => (idx === 10 ? { start: 999 } : c));
    expect(computeSubHash(cuesModifiedEarly)).not.toBe(hashA);

    // Canonicalizes proxy URLs regardless of transient hg grant param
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

  it('rejects second calibration point < 10 minutes apart and calibrates when >= 10 minutes apart', () => {
    const start = createDefaultAlignment();
    const trueScale = 1.0004;
    const trueOffset = 1.4;
    const step1 = recordCalibrationPoint(start, { media: 600, cue: 600 * trueScale + trueOffset });
    expect(step1.status).toBe('first_anchor');

    const tooClose = recordCalibrationPoint(step1.alignment, { media: 900, cue: 901.7 });
    expect(tooClose.status).toBe('need_ten_minutes');
    if (tooClose.status === 'need_ten_minutes') {
      expect(tooClose.remainingSec).toBe(300);
    }

    // Two points: 10m (600s) and 90m (5400s) with true scale = 1.0004 and offset = +1.4s
    const step2 = recordCalibrationPoint(step1.alignment, {
      media: 5400,
      cue: 5400 * trueScale + trueOffset,
    });
    expect(step2.status).toBe('calibrated');
    if (step2.status === 'calibrated') {
      expect(step2.alignment.source).toBe('manual');
      expect(step2.alignment.scale).toBeCloseTo(trueScale, 5);
      expect(step2.alignment.offsetSec).toBeCloseTo(trueOffset, 2);

      // Verify drift stays under 0.5s at 30m, 60m, 120m
      for (const m of [1800, 3600, 7200]) {
        const expectedCue = m * trueScale + trueOffset;
        expect(Math.abs(mapMediaToCueTime(m, step2.alignment) - expectedCue)).toBeLessThan(0.5);
      }

      expect(formatCalibrationSummary(step2.alignment, 'ar')).toBe('معايرة: +1.4 ث · تمدد 0.04%');
    }
  });

  it('fits least squares on 3+ calibration points and maps piecewise cleanly', () => {
    const a0 = createDefaultAlignment();
    const s1 = recordCalibrationPoint(a0, { media: 100, cue: 102.0 }).alignment;
    const s2 = recordCalibrationPoint(s1, { media: 1900, cue: 1903.8 }).alignment;
    const s3 = recordCalibrationPoint(s2, { media: 3700, cue: 3705.6 });
    expect(s3.status).toBe('calibrated');
    if (s3.status === 'calibrated') {
      expect(s3.pointCount).toBe(3);
      expect(s3.alignment.scale).toBeCloseTo(1.001, 4);
      expect(s3.alignment.offsetSec).toBeCloseTo(1.9, 1);
      expect(s3.alignment.residualSec).toBeLessThan(0.05);
    }

    const fit = fitLinearCalibration([
      { media: 0, cue: 2 },
      { media: 1000, cue: 1003 },
      { media: 2000, cue: 2004 },
    ]);
    expect(fit.scale).toBeCloseTo(1.001, 5);
    expect(fit.offsetSec).toBeCloseTo(2, 3);
    expect(fit.residualSec).toBe(0);
  });

  it('edits offsetSec without wiping anchors and shifts mapped times accurately', () => {
    const calibrated: SubtitleAlignment = {
      offsetSec: 1.4,
      scale: 1.0005,
      anchors: [
        { media: 600, cue: 601.7 },
        { media: 5400, cue: 5404.1 },
      ],
      source: 'manual',
      confidence: 0.98,
      residualSec: 0,
    };
    const nudged = editAlignmentOffsetOnly(calibrated, calibrated.offsetSec + 0.5);
    expect(nudged.anchors).toHaveLength(2);
    expect(nudged.scale).toBe(1.0005);
    expect(nudged.offsetSec).toBe(1.9);

    // Midpoint (3000s): 3000 * 1.0005 + 1.4 + 0.5 = 3003.4
    expect(mapMediaToCueTime(3000, nudged)).toBeCloseTo(3003.4, 2);
    // Outside range (7000s): extrapolated continuously with scale & delta
    expect(mapMediaToCueTime(7000, nudged)).toBeCloseTo(7000 * 1.0005 + 1.9, 2);
  });

  it('enforces guardrails and preserves/re-bases alignments across switches', () => {
    const manual: SubtitleAlignment = {
      offsetSec: 2.0,
      scale: 1.001,
      anchors: [
        { media: 0, cue: 2 },
        { media: 300, cue: 302.3 },
        { media: 600, cue: 602.6 },
        { media: 900, cue: 902.9 },
        { media: 1200, cue: 1203.2 },
      ],
      source: 'manual',
      confidence: 0.99,
      residualSec: 0.05,
    };

    const serverCandidate: SubtitleAlignment = {
      ...manual,
      source: 'auto',
      residualSec: 0.2,
    };

    // Never overwrite manual alignment
    expect(shouldAutoApplyServerAlignment(serverCandidate, manual)).toBe(false);

    // Reject auto-apply if residual > 0.4 or anchors < 5
    const fresh = createDefaultAlignment();
    expect(shouldAutoApplyServerAlignment({ anchors: serverCandidate.anchors, residualSec: 0.45 }, fresh)).toBe(false);
    expect(shouldAutoApplyServerAlignment({ anchors: serverCandidate.anchors.slice(0, 4), residualSec: 0.1 }, fresh)).toBe(false);
    expect(shouldAutoApplyServerAlignment({ anchors: serverCandidate.anchors, residualSec: 0.35 }, fresh)).toBe(true);

    // Re-base on track switch keeps alignment at current media time instead of resetting to 0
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
