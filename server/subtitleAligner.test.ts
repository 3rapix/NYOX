import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ALIGN_RESIDUAL_THRESHOLD_SEC,
  ALIGN_SCORE_THRESHOLD,
  alignEnvelopeWithCues,
  buildEnvelopeFromWindowRms,
  clearAlignmentCacheForTests,
  computeSpeechMaskFromRmsFrames,
  correlateWindow50ms,
  FRAME_SEC,
  getResyncJobStatus,
  runAudioAlignmentPipeline,
  startOrAwaitResyncJob,
  validateStreamUrlForAlignment,
  type CueInterval,
  type StreamSpeechEnvelope,
} from './subtitleAligner.ts';

function buildSyntheticWindowedFixture(params: {
  mediaDurationSec: number;
  trueScale: number;
  trueOffsetSec: number;
  includeWin2?: boolean;
}): { envelope: StreamSpeechEnvelope; cues: CueInterval[] } {
  const win1Dur = Math.min(600, params.mediaDurationSec);
  const win1Frames = Math.round(win1Dur / FRAME_SEC);
  const win1Rms = new Float32Array(win1Frames);
  win1Rms.fill(0.002); // low room noise floor

  const win2Start = params.includeWin2 !== false && params.mediaDurationSec >= 900
    ? params.mediaDurationSec * 0.7
    : 0;
  const win2Dur = win2Start > 0 ? Math.min(600, Math.max(300, params.mediaDurationSec * 0.1)) : 0;
  const win2Frames = win2Dur > 0 ? Math.round(win2Dur / FRAME_SEC) : 0;
  const win2Rms = win2Frames > 0 ? new Float32Array(win2Frames).fill(0.002) : null;

  const cues: CueInterval[] = [];
  let t = 8;
  let step = 0;
  while (t < params.mediaDurationSec - 12) {
    const dur = 2.1 + (step % 4) * 0.55;
    const gap = 3.1 + (step % 5) * 1.1;

    // Populate speech RMS inside Window 1
    if (t < win1Dur) {
      const f0 = Math.max(0, Math.floor(t / FRAME_SEC));
      const f1 = Math.min(win1Frames, Math.ceil((t + dur) / FRAME_SEC));
      for (let f = f0; f < f1; f++) win1Rms[f] = 0.085;
    }

    // Populate speech RMS inside Window 2
    if (win2Rms && t + dur > win2Start && t < win2Start + win2Dur) {
      const f0 = Math.max(0, Math.floor((t - win2Start) / FRAME_SEC));
      const f1 = Math.min(win2Frames, Math.ceil((t + dur - win2Start) / FRAME_SEC));
      for (let f = f0; f < f1; f++) win2Rms[f] = 0.085;
    }

    cues.push({
      start: Number((t * params.trueScale + params.trueOffsetSec).toFixed(2)),
      end: Number(((t + dur) * params.trueScale + params.trueOffsetSec).toFixed(2)),
    });

    t += dur + gap;
    step += 1;
  }

  const envelope = buildEnvelopeFromWindowRms({
    win1StartSec: 0,
    win1Rms,
    win2StartSec: win2Start > 0 ? win2Start : undefined,
    win2Rms,
    mediaDurationSec: params.mediaDurationSec,
  });
  if (!envelope) {
    throw new Error('Failed to build synthetic stream envelope fixture');
  }
  return { envelope, cues };
}

describe('server subtitleAligner (16kHz 50ms PCM envelope & cross-correlation)', () => {
  const testCacheFile = path.join(os.tmpdir(), `nyxo-align-v2-test-${process.pid}.json`);

  beforeEach(() => {
    clearAlignmentCacheForTests();
    for (const f of [testCacheFile, testCacheFile.replace(/\.json$/, '.env.json')]) {
      try {
        fs.unlinkSync(f);
      } catch {
        // ignore missing file
      }
    }
  });

  it('rejects private/unsafe stream URLs against SSRF', async () => {
    expect(await validateStreamUrlForAlignment('http://127.0.0.1/video.mp4', { skipDnsCheck: true })).toBeNull();
    expect(await validateStreamUrlForAlignment('http://169.254.169.254/latest', { skipDnsCheck: true })).toBeNull();
    expect(await validateStreamUrlForAlignment('file:///etc/passwd', { skipDnsCheck: true })).toBeNull();
    expect(
      await validateStreamUrlForAlignment('/api/stream/hls?url=http%3A%2F%2F10.0.0.1%2Fa.m3u8', {
        skipDnsCheck: true,
      })
    ).toBeNull();

    const valid = await validateStreamUrlForAlignment(
      '/api/stream/hls?url=https%3A%2F%2Fvidzee.wtf%2Fstream%2Fmaster.m3u8&ref=https%3A%2F%2Fplayer.vidzee.wtf%2F',
      { skipDnsCheck: true }
    );
    expect(valid).not.toBeNull();
    expect(valid?.kind).toBe('hls');
  });

  it('computes adaptive noise-floor 50ms speech masks from RMS frames', () => {
    const frames = new Float32Array(200).fill(0.002);
    // Insert two clean dialogue phrases separated by silence
    for (let i = 20; i < 60; i++) frames[i] = 0.08;
    for (let i = 110; i < 150; i++) frames[i] = 0.09;
    // Isolated single-frame click at i=180 should be filtered out
    frames[180] = 0.08;

    const { mask, activeFrames, threshold } = computeSpeechMaskFromRmsFrames(frames);
    expect(threshold).toBeGreaterThan(0.003);
    expect(threshold).toBeLessThan(0.05);
    expect(activeFrames).toBe(80);
    expect(mask[30]).toBe(1);
    expect(mask[120]).toBe(1);
    expect(mask[180]).toBe(0);
    expect(mask[90]).toBe(0);
  });

  it('correlates shifted + framerate-stretched cues across Window 1 & Window 2 within threshold', () => {
    const { envelope, cues } = buildSyntheticWindowedFixture({
      mediaDurationSec: 5400, // 90 min film
      trueScale: 25 / 23.976, // ~1.0427
      trueOffsetSec: -14.2,
    });

    const aligned = alignEnvelopeWithCues(envelope, cues);
    expect(aligned).not.toBeNull();
    expect(aligned!.anchors).toHaveLength(2);
    expect(aligned!.scale).toBeCloseTo(25 / 23.976, 3);
    expect(aligned!.offsetSec).toBeCloseTo(-14.2, 0.3);
    expect(aligned!.score1).toBeGreaterThanOrEqual(ALIGN_SCORE_THRESHOLD);
    expect(aligned!.residualSec).toBeLessThanOrEqual(ALIGN_RESIDUAL_THRESHOLD_SEC);
  });

  it('falls back to offset-only alignment (scale = 1) when Window 2 is unavailable', () => {
    const { envelope, cues } = buildSyntheticWindowedFixture({
      mediaDurationSec: 720, // 12 min short clip -> win2 null
      trueScale: 1.0,
      trueOffsetSec: 27.5,
      includeWin2: false,
    });
    expect(envelope.win2).toBeNull();

    const corr = correlateWindow50ms(envelope.win1.mask, 0, cues);
    expect(corr.shiftSec).toBeCloseTo(27.5, 1);
    expect(corr.score).toBeGreaterThan(0.6);

    const aligned = alignEnvelopeWithCues(envelope, cues);
    expect(aligned).not.toBeNull();
    expect(aligned!.scale).toBe(1);
    expect(aligned!.anchors).toHaveLength(1);
    expect(aligned!.offsetSec).toBeCloseTo(27.5, 0.2);
    expect(aligned!.score1).toBeGreaterThanOrEqual(ALIGN_SCORE_THRESHOLD);
    expect(aligned!.residualSec).toBeLessThanOrEqual(ALIGN_RESIDUAL_THRESHOLD_SEC);
  });

  it('automatically switches to a matching subtitle track when primary fails, without re-extracting audio', async () => {
    const { envelope, cues: goodCues } = buildSyntheticWindowedFixture({
      mediaDurationSec: 2400,
      trueScale: 1.001,
      trueOffsetSec: 4.5,
    });

    // Unrelated wrong-episode cues that fail correlation against the stream envelope
    const badCues: CueInterval[] = Array.from({ length: 120 }, (_, idx) => ({
      start: idx * 17.3 + 2.0,
      end: idx * 17.3 + 3.2,
    }));

    let extractCalls = 0;
    const goodTrack = {
      id: 'good_bluray',
      lang: 'ar',
      label: 'Arabic Subtitles',
      rawUrl: 'https://example.com/good.srt',
      vttUrl: '/api/subtitles/vtt?url=https%3A%2F%2Fexample.com%2Fgood.srt',
      releaseName: 'Movie.1080p.BluRay',
    };
    const stillBadTrack = {
      id: 'cam_bad',
      lang: 'ar',
      label: 'Arabic Subtitles',
      rawUrl: 'https://example.com/cam.srt',
      vttUrl: '/api/subtitles/vtt?url=https%3A%2F%2Fexample.com%2Fcam.srt',
      releaseName: 'Movie.CAM',
    };

    const req = {
      uid: 'u1',
      subtitleId: 'bad_primary',
      vttUrl: '/api/subtitles/vtt?url=https%3A%2F%2Fexample.com%2Fbad.srt',
      streamUrl: 'https://vidzee.wtf/movie/stream.mp4',
      cueIntervals: badCues,
      candidateSubtitles: [stillBadTrack, goodTrack],
      allowSwitch: true,
      hasManualAlignment: false,
      skipDnsCheck: true,
      cacheFile: testCacheFile,
    };

    const deps = {
      extractEnvelopeFn: async () => {
        extractCalls += 1;
        return envelope;
      },
      fetchCuesFn: async (url: string) => {
        if (url.includes('good.srt')) return goodCues;
        return badCues;
      },
    };

    const res = await runAudioAlignmentPipeline(req, deps);
    expect(extractCalls).toBe(1);
    expect(res.status).toBe('done');
    if (res.status === 'done') {
      expect(res.action).toBe('switched');
      expect(res.switchedSubtitle).toBe(true);
      expect(res.subtitle?.id).toBe('good_bluray');
      expect(res.residualSec).toBeLessThanOrEqual(ALIGN_RESIDUAL_THRESHOLD_SEC);
      expect(res.score1).toBeGreaterThanOrEqual(ALIGN_SCORE_THRESHOLD);
      expect(res.message).toBe('تم اختيار ترجمة متوافقة مع هذا المصدر');
    }

    // Subsequent call uses persistent alignment cache (zero extra audio extraction)
    const cachedRes = await runAudioAlignmentPipeline(req, deps);
    expect(extractCalls).toBe(1);
    expect(cachedRes.status).toBe('done');
    if (cachedRes.status === 'done') {
      expect(cachedRes.cached).toBe(true);
    }

    // If user manually nudged (hasManualAlignment=true), never switch or overwrite
    clearAlignmentCacheForTests();
    const manualLocked = await runAudioAlignmentPipeline(
      { ...req, hasManualAlignment: true },
      deps
    );
    expect(manualLocked.status).toBe('error');
    if (manualLocked.status === 'error') {
      expect(manualLocked.subtitle).toBeUndefined();
      expect(manualLocked.message).toBe('تعذّر ضبط الترجمة لهذا المصدر');
    }
  });

  it('queues long jobs (>5s) and exposes job status scoped to uid', async () => {
    const { envelope, cues } = buildSyntheticWindowedFixture({
      mediaDurationSec: 2000,
      trueScale: 1.0,
      trueOffsetSec: -5.2,
    });

    const resp = await startOrAwaitResyncJob(
      {
        uid: 'owner_uid',
        subtitleId: 'sub_slow',
        streamUrl: 'https://vidzee.wtf/slow/video.mp4',
        cueIntervals: cues,
        skipDnsCheck: true,
        cacheFile: testCacheFile,
      },
      {
        syncWaitMs: 25,
        extractEnvelopeFn: async () => {
          await new Promise((r) => setTimeout(r, 80));
          return envelope;
        },
      }
    );

    expect(resp.status).toBe('pending');
    if (resp.status !== 'pending') return;

    expect(getResyncJobStatus(resp.jobId, 'other_uid')).toEqual({ status: 'not_found' });

    await new Promise((r) => setTimeout(r, 120));
    const finished = getResyncJobStatus(resp.jobId, 'owner_uid');
    expect(finished.status).toBe('done');
    if (finished.status === 'done') {
      expect(finished.offsetSec).toBeCloseTo(-5.2, 0.2);
      expect(finished.residualSec).toBeLessThanOrEqual(ALIGN_RESIDUAL_THRESHOLD_SEC);
    }
  });
});
