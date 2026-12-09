import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  alignSpeechToCues,
  clearAlignmentCacheForTests,
  getResyncJobStatus,
  parseSilenceDetectToSpeechSegments,
  runAudioAlignmentPipeline,
  startOrAwaitResyncJob,
  validateStreamUrlForAlignment,
  type CueInterval,
  type SpeechInterval,
} from './subtitleAligner.ts';

function buildSyntheticAlignedFixture(params: {
  durationSec: number;
  trueScale: number;
  trueOffsetSec: number;
}): { speech: SpeechInterval[]; cues: CueInterval[] } {
  const speech: SpeechInterval[] = [];
  const cues: CueInterval[] = [];
  let t = 8;
  let step = 0;
  while (t < params.durationSec - 10) {
    const dur = 2.0 + ((step % 4) * 0.55);
    const gap = 3.2 + ((step % 5) * 1.1);
    speech.push({ start: Number(t.toFixed(2)), end: Number((t + dur).toFixed(2)) });
    cues.push({
      start: Number((t * params.trueScale + params.trueOffsetSec).toFixed(2)),
      end: Number(((t + dur) * params.trueScale + params.trueOffsetSec).toFixed(2)),
    });
    t += dur + gap;
    step += 1;
  }
  return { speech, cues };
}

describe('server subtitleAligner', () => {
  const testCacheFile = path.join(os.tmpdir(), `nyxo-align-test-${process.pid}.json`);

  beforeEach(() => {
    clearAlignmentCacheForTests();
    try {
      fs.unlinkSync(testCacheFile);
    } catch {
      // ignore missing file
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

  it('parses ffmpeg silencedetect stderr into merged speech segments', () => {
    const stderr = [
      '[silencedetect @ 0x1] silence_start: 0',
      '[silencedetect @ 0x1] silence_end: 4.5 | silence_duration: 4.5',
      '[silencedetect @ 0x1] silence_start: 7.2',
      '[silencedetect @ 0x1] silence_end: 12.0 | silence_duration: 4.8',
      'size=N/A time=00:00:20.00 bitrate=N/A',
    ].join('\n');

    const speech = parseSilenceDetectToSpeechSegments(stderr, 20);
    expect(speech).toHaveLength(2);
    expect(speech[0].start).toBeCloseTo(4.5, 2);
    expect(speech[0].end).toBeCloseTo(7.2, 2);
    expect(speech[1].start).toBeCloseTo(12.0, 2);
    expect(speech[1].end).toBeCloseTo(20.0, 2);
  });

  it('aligns shifted + framerate-stretched cues monotonically with >= 5 anchors and residual <= 0.4s', () => {
    const { speech, cues } = buildSyntheticAlignedFixture({
      durationSec: 1200,
      trueScale: 1.0427, // 25fps vs 23.976fps
      trueOffsetSec: 3.6,
    });

    const aligned = alignSpeechToCues(speech, cues, 1200);
    expect(aligned).not.toBeNull();
    expect(aligned!.anchors.length).toBeGreaterThanOrEqual(5);
    expect(aligned!.scale).toBeCloseTo(1.0427, 3);
    expect(aligned!.offsetSec).toBeCloseTo(3.6, 1);
    expect(aligned!.residualSec).toBeLessThanOrEqual(0.4);
    expect(aligned!.confidence).toBeGreaterThan(0.65);

    // Monotonic anchors
    for (let i = 1; i < aligned!.anchors.length; i++) {
      expect(aligned!.anchors[i].media).toBeGreaterThan(aligned!.anchors[i - 1].media);
      expect(aligned!.anchors[i].cue).toBeGreaterThan(aligned!.anchors[i - 1].cue);
    }
  });

  it('caches alignment for 30 days and does not switch subtitle tracks by default', async () => {
    const { speech, cues } = buildSyntheticAlignedFixture({
      durationSec: 1200,
      trueScale: 1.001,
      trueOffsetSec: -2.4,
    });

    let extractCalls = 0;
    const deps = {
      extractSpeechFn: async () => {
        extractCalls += 1;
        return { ok: true, speech, analyzedDurationSec: 1200 };
      },
      allowSwitchResolver: async () => ({
        subtitle: {
          id: 'alt_track',
          lang: 'ar',
          label: 'Alt',
          rawUrl: 'https://example.com/alt.srt',
          vttUrl: '/api/subtitles/vtt?url=alt',
          releaseName: 'Alt.Release',
        },
        subtitles: [],
      }),
    };

    const req = {
      uid: 'u1',
      subtitleId: 'sub_1',
      streamUrl: 'https://vidzee.wtf/movie/stream.mp4',
      cueIntervals: cues,
      skipDnsCheck: true,
      cacheFile: testCacheFile,
    };

    const first = await runAudioAlignmentPipeline(req, deps);
    expect(first.status).toBe('done');
    if (first.status === 'done') {
      expect(first.cached).toBe(false);
      expect(first.subtitle).toBeUndefined();
      expect(first.residualSec).toBeLessThanOrEqual(0.4);
    }
    expect(extractCalls).toBe(1);

    // Second request hits persistent cache without calling ffmpeg/extractSpeechFn again
    const second = await runAudioAlignmentPipeline(req, deps);
    expect(second.status).toBe('done');
    if (second.status === 'done') {
      expect(second.cached).toBe(true);
    }
    expect(extractCalls).toBe(1);

    // allowSwitch=true with hasManualAlignment=true still never proposes switch
    clearAlignmentCacheForTests();
    try {
      fs.unlinkSync(testCacheFile);
    } catch {
      // ignore
    }
    const manualLocked = await runAudioAlignmentPipeline(
      { ...req, allowSwitch: true, hasManualAlignment: true },
      deps
    );
    expect(manualLocked.status).toBe('done');
    if (manualLocked.status === 'done') {
      expect(manualLocked.subtitle).toBeUndefined();
    }
  });

  it('queues long jobs (>5s) and exposes job status scoped to uid', async () => {
    const { speech, cues } = buildSyntheticAlignedFixture({
      durationSec: 1200,
      trueScale: 1.0,
      trueOffsetSec: 1.5,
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
        extractSpeechFn: async () => {
          await new Promise((r) => setTimeout(r, 80));
          return { ok: true, speech, analyzedDurationSec: 1200 };
        },
      }
    );

    expect(resp.status).toBe('pending');
    if (resp.status !== 'pending') return;

    // Another user cannot inspect the job
    expect(getResyncJobStatus(resp.jobId, 'other_uid')).toEqual({ status: 'not_found' });

    await new Promise((r) => setTimeout(r, 120));
    const finished = getResyncJobStatus(resp.jobId, 'owner_uid');
    expect(finished.status).toBe('done');
    if (finished.status === 'done') {
      expect(finished.offsetSec).toBeCloseTo(1.5, 1);
    }
  });
});
