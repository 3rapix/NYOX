export interface AlignmentAnchor {
  cue: number;
  media: number;
}

export type AlignmentSource = 'auto' | 'manual';

export interface SubtitleAlignment {
  offsetSec: number;
  scale: number;
  anchors: AlignmentAnchor[];
  source: AlignmentSource;
  confidence: number;
  residualSec?: number;
}

export interface StoredSubtitleAlignmentRecord {
  key: string;
  docId: string;
  mediaKey: string;
  subHash: string;
  sourceKey: string;
  alignment: SubtitleAlignment;
  updatedAtMs: number;
}

export const MIN_CALIBRATION_SPAN_SEC = 600; // 10 minutes
export const AUTO_APPLY_MAX_RESIDUAL_SEC = 0.4;
export const AUTO_APPLY_MIN_ANCHORS = 5;
export const SILENT_DRIFT_MIN_DELTA_SEC = 0.7;
export const DRIFT_RECHECK_INTERVAL_MS = 60_000;
const ALIGNMENT_STORAGE_INDEX_KEY = 'nyxo_sub_align_index_v1';

export function createDefaultAlignment(): SubtitleAlignment {
  return {
    offsetSec: 0,
    scale: 1,
    anchors: [],
    source: 'auto',
    confidence: 0,
  };
}

export function isNonTrivialAlignment(alignment: SubtitleAlignment | null | undefined): boolean {
  if (!alignment) return false;
  return (
    alignment.source === 'manual' ||
    alignment.anchors.length > 0 ||
    Math.abs(alignment.offsetSec) >= 0.05 ||
    Math.abs(alignment.scale - 1) >= 1e-5
  );
}

/**
 * Deterministic 64-bit FNV-1a dual-lane hash -> 16 lowercase hex chars.
 * Pure TypeScript so browser & Node share identical hashes.
 */
export function hashStringHex(input: string, length = 16): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c >>> 8) ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex =
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0');
  return hex.slice(0, Math.max(8, Math.min(16, length)));
}

export function computeSubHash(cues: ReadonlyArray<{ start: number }>): string {
  if (!cues || cues.length === 0) return 'empty';
  const sample = cues
    .slice(0, 200)
    .map((c) => Number(c.start).toFixed(3))
    .join(',');
  return hashStringHex(sample, 12);
}

export function canonicalizeStreamSourceForKey(streamUrl: string): string {
  const trimmed = (streamUrl || '').trim();
  if (!trimmed) return '';
  if (/^\/api\/stream\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed, 'http://127.0.0.1');
      const innerUrl = (parsed.searchParams.get('url') || '').trim();
      if (innerUrl) {
        return innerUrl.split('#')[0].trim();
      }
      parsed.searchParams.delete('hg');
      return `${parsed.pathname}?${parsed.searchParams.toString()}`;
    } catch {
      return trimmed.split('#')[0];
    }
  }
  return trimmed.split('#')[0];
}

export function computeSourceKey(streamUrl: string): string {
  const canonical = canonicalizeStreamSourceForKey(streamUrl);
  if (!canonical) return 'none';
  return hashStringHex(canonical, 12);
}

export function buildAlignmentStorageKey(
  mediaKey: string,
  subHash: string,
  sourceKey: string
): string {
  return `nyxo_sub_align::${mediaKey}::${subHash}::${sourceKey}`;
}

export function buildFirestoreAlignmentDocId(
  mediaKey: string,
  subHash: string,
  sourceKey: string
): string {
  const prefix = mediaKey
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40);
  const mediaHash = hashStringHex(mediaKey, 10);
  const cleanSub = subHash.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'sub';
  const cleanSrc = sourceKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'src';
  return `${prefix || 'media'}_${mediaHash}_${cleanSub}_${cleanSrc}`.slice(0, 120);
}

export function normalizeAnchors(anchors: ReadonlyArray<AlignmentAnchor>): AlignmentAnchor[] {
  const valid = anchors
    .filter(
      (a) =>
        a &&
        Number.isFinite(a.cue) &&
        Number.isFinite(a.media) &&
        a.cue >= 0 &&
        a.media >= 0
    )
    .map((a) => ({
      cue: Number(a.cue.toFixed(3)),
      media: Number(a.media.toFixed(3)),
    }))
    .sort((a, b) => a.media - b.media || a.cue - b.cue);

  const deduped: AlignmentAnchor[] = [];
  for (const item of valid) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(item.media - prev.media) < 0.05) {
      deduped[deduped.length - 1] = item;
    } else {
      deduped.push(item);
    }
  }
  return deduped;
}

export function medianNumber(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function clampScale(rawScale: number): number {
  if (!Number.isFinite(rawScale)) return 1;
  return Math.max(0.85, Math.min(1.18, rawScale));
}

export function fitLinearCalibration(anchorsInput: ReadonlyArray<AlignmentAnchor>): {
  scale: number;
  offsetSec: number;
  residualSec: number;
  anchors: AlignmentAnchor[];
} {
  const anchors = normalizeAnchors(anchorsInput);
  if (anchors.length === 0) {
    return { scale: 1, offsetSec: 0, residualSec: 0, anchors: [] };
  }
  if (anchors.length === 1) {
    const a = anchors[0];
    return {
      scale: 1,
      offsetSec: Number((a.cue - a.media).toFixed(3)),
      residualSec: 0,
      anchors,
    };
  }

  let scale = 1;
  let offsetSec = 0;

  if (anchors.length === 2) {
    const [a0, a1] = anchors;
    const dm = a1.media - a0.media;
    scale = dm > 0.001 ? clampScale((a1.cue - a0.cue) / dm) : 1;
    offsetSec = a0.cue - a0.media * scale;
  } else {
    const n = anchors.length;
    let sumM = 0;
    let sumC = 0;
    for (const a of anchors) {
      sumM += a.media;
      sumC += a.cue;
    }
    const meanM = sumM / n;
    const meanC = sumC / n;
    let num = 0;
    let den = 0;
    for (const a of anchors) {
      const dm = a.media - meanM;
      num += dm * (a.cue - meanC);
      den += dm * dm;
    }
    scale = den > 0.001 ? clampScale(num / den) : 1;
    offsetSec = meanC - scale * meanM;
  }

  const absErrors = anchors.map((a) => Math.abs(a.cue - (a.media * scale + offsetSec)));
  const residualSec = Number(medianNumber(absErrors).toFixed(3));

  return {
    scale: Number(scale.toFixed(6)),
    offsetSec: Number(offsetSec.toFixed(3)),
    residualSec,
    anchors,
  };
}

/**
 * Maps playback mediaTime -> cue lookup time through piecewise-linear anchors,
 * extrapolated by (scale, offsetSec) outside the anchor range,
 * or directly via (mediaTime * scale + offsetSec) when anchors is empty.
 * Editing offsetSec shifts the entire curve without wiping anchors.
 */
export function mapMediaToCueTime(
  mediaTime: number,
  alignment: SubtitleAlignment
): number {
  const safeMedia = Math.max(0, Number.isFinite(mediaTime) ? mediaTime : 0);
  const scale = Number.isFinite(alignment.scale) && alignment.scale > 0.5 && alignment.scale < 2
    ? alignment.scale
    : 1;
  const offsetSec = Number.isFinite(alignment.offsetSec) ? alignment.offsetSec : 0;
  const anchors = normalizeAnchors(alignment.anchors || []);

  if (anchors.length <= 1) {
    return Math.max(0, safeMedia * scale + offsetSec);
  }

  const fit = fitLinearCalibration(anchors);
  const fineDelta = offsetSec - fit.offsetSec;

  const first = anchors[0];
  if (safeMedia <= first.media) {
    return Math.max(0, first.cue + (safeMedia - first.media) * scale + fineDelta);
  }

  const last = anchors[anchors.length - 1];
  if (safeMedia >= last.media) {
    return Math.max(0, last.cue + (safeMedia - last.media) * scale + fineDelta);
  }

  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i];
    const b = anchors[i + 1];
    if (safeMedia >= a.media && safeMedia <= b.media) {
      const span = b.media - a.media;
      const frac = span > 1e-6 ? (safeMedia - a.media) / span : 0;
      return Math.max(0, a.cue + frac * (b.cue - a.cue) + fineDelta);
    }
  }

  return Math.max(0, safeMedia * scale + offsetSec);
}

export type CalibrationStepResult =
  | {
      status: 'first_anchor';
      alignment: SubtitleAlignment;
      anchor: AlignmentAnchor;
    }
  | {
      status: 'need_ten_minutes';
      alignment: SubtitleAlignment;
      remainingSec: number;
    }
  | {
      status: 'calibrated';
      alignment: SubtitleAlignment;
      pointCount: number;
    };

export function recordCalibrationPoint(
  prev: SubtitleAlignment,
  pointInput: AlignmentAnchor,
  minSpanSec = MIN_CALIBRATION_SPAN_SEC
): CalibrationStepResult {
  const point: AlignmentAnchor = {
    cue: Number(Math.max(0, pointInput.cue).toFixed(3)),
    media: Number(Math.max(0, pointInput.media).toFixed(3)),
  };

  const existing = normalizeAnchors(prev.source === 'manual' ? prev.anchors : []);

  if (existing.length === 0) {
    const nextAlignment: SubtitleAlignment = {
      offsetSec: Number((point.cue - point.media * (prev.scale || 1)).toFixed(3)),
      scale: prev.scale || 1,
      anchors: [point],
      source: 'manual',
      confidence: 0.5,
      residualSec: undefined,
    };
    return { status: 'first_anchor', alignment: nextAlignment, anchor: point };
  }

  if (existing.length === 1) {
    const first = existing[0];
    const gap = Math.abs(point.media - first.media);
    if (gap < 5) {
      const nextAlignment: SubtitleAlignment = {
        ...prev,
        offsetSec: Number((point.cue - point.media * (prev.scale || 1)).toFixed(3)),
        anchors: [point],
        source: 'manual',
      };
      return { status: 'first_anchor', alignment: nextAlignment, anchor: point };
    }
    if (gap < minSpanSec) {
      return {
        status: 'need_ten_minutes',
        alignment: {
          ...prev,
          anchors: existing,
          source: 'manual',
        },
        remainingSec: Math.ceil(minSpanSec - gap),
      };
    }
    const merged = normalizeAnchors([first, point]);
    const fit = fitLinearCalibration(merged);
    const calibrated: SubtitleAlignment = {
      offsetSec: fit.offsetSec,
      scale: fit.scale,
      anchors: fit.anchors,
      source: 'manual',
      confidence: 0.98,
      residualSec: fit.residualSec,
    };
    return {
      status: 'calibrated',
      alignment: calibrated,
      pointCount: calibrated.anchors.length,
    };
  }

  // 2+ anchors already recorded: replace nearby anchor (< 15s) or add 3rd+ anchor & run OLS
  const filtered = existing.filter((a) => Math.abs(a.media - point.media) >= 15);
  const merged = normalizeAnchors([...filtered, point]);
  const span =
    merged.length >= 2 ? merged[merged.length - 1].media - merged[0].media : 0;
  if (merged.length < 2 || span < minSpanSec) {
    return {
      status: 'need_ten_minutes',
      alignment: prev,
      remainingSec: Math.max(1, Math.ceil(minSpanSec - span)),
    };
  }

  const fit = fitLinearCalibration(merged);
  const calibrated: SubtitleAlignment = {
    offsetSec: fit.offsetSec,
    scale: fit.scale,
    anchors: fit.anchors,
    source: 'manual',
    confidence: 0.99,
    residualSec: fit.residualSec,
  };
  return {
    status: 'calibrated',
    alignment: calibrated,
    pointCount: calibrated.anchors.length,
  };
}

/**
 * Fine-tunes offsetSec only without wiping anchors or scale.
 */
export function editAlignmentOffsetOnly(
  prev: SubtitleAlignment,
  nextOffsetSec: number
): SubtitleAlignment {
  const clamped = Math.max(-120, Math.min(120, Math.round(nextOffsetSec * 10) / 10));
  const cleanOffset = Math.abs(clamped) < 0.05 && prev.anchors.length === 0 ? 0 : clamped;
  return {
    ...prev,
    offsetSec: cleanOffset,
    anchors: prev.anchors,
    source: 'manual',
  };
}

export function formatCalibrationSummary(
  alignment: SubtitleAlignment,
  lang: 'ar' | 'en'
): string {
  const off = alignment.offsetSec;
  const stretchPct = (alignment.scale - 1) * 100;
  const offStr = `${off >= 0 ? '+' : ''}${off.toFixed(1)}`;
  const pctStr = `${stretchPct < 0 ? '-' : ''}${Math.abs(stretchPct).toFixed(2)}%`;
  if (lang === 'en') {
    return `Calibrated: ${offStr}s · stretch ${pctStr}`;
  }
  return `معايرة: ${offStr} ث · تمدد ${pctStr}`;
}

export function rebaseAlignmentForTrackSwitch(
  prevAlignment: SubtitleAlignment,
  currentMediaTimeSec: number
): SubtitleAlignment {
  if (!isNonTrivialAlignment(prevAlignment)) {
    return createDefaultAlignment();
  }
  const safeMedia = Math.max(0, currentMediaTimeSec || 0);
  const mappedCue = mapMediaToCueTime(safeMedia, prevAlignment);
  const effectiveOffset = Number(
    Math.max(-120, Math.min(120, mappedCue - safeMedia)).toFixed(1)
  );
  return {
    offsetSec: Math.abs(effectiveOffset) < 0.05 ? 0 : effectiveOffset,
    scale: 1,
    anchors: [],
    source: 'auto',
    confidence: Math.min(0.75, prevAlignment.confidence || 0.6),
    residualSec: prevAlignment.residualSec,
  };
}

export function carryOverAlignmentForSourceSwitch(
  prevAlignment: SubtitleAlignment
): SubtitleAlignment {
  if (!isNonTrivialAlignment(prevAlignment)) {
    return createDefaultAlignment();
  }
  return {
    offsetSec: prevAlignment.offsetSec,
    scale: prevAlignment.scale,
    anchors: [...prevAlignment.anchors],
    source: prevAlignment.source,
    confidence: prevAlignment.confidence,
    residualSec: prevAlignment.residualSec,
  };
}

export function sanitizeStoredAlignment(raw: unknown): SubtitleAlignment | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<SubtitleAlignment>;
  const offsetSec = Number(obj.offsetSec);
  const scale = Number(obj.scale ?? 1);
  if (!Number.isFinite(offsetSec) || Math.abs(offsetSec) > 300) return null;
  if (!Number.isFinite(scale) || scale < 0.85 || scale > 1.18) return null;
  const anchors = Array.isArray(obj.anchors) ? normalizeAnchors(obj.anchors).slice(0, 64) : [];
  const source: AlignmentSource = obj.source === 'manual' ? 'manual' : 'auto';
  const confidenceRaw = Number(obj.confidence ?? 0);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.max(0, Math.min(1, confidenceRaw))
    : 0;
  const residualRaw = obj.residualSec !== undefined ? Number(obj.residualSec) : undefined;
  const residualSec =
    residualRaw !== undefined && Number.isFinite(residualRaw) && residualRaw >= 0
      ? Number(residualRaw.toFixed(3))
      : undefined;
  return {
    offsetSec: Number(offsetSec.toFixed(3)),
    scale: Number(scale.toFixed(6)),
    anchors,
    source,
    confidence,
    ...(residualSec !== undefined ? { residualSec } : {}),
  };
}

export function loadAlignmentFromLocalStorage(
  mediaKey: string,
  subHash: string,
  sourceKey: string
): SubtitleAlignment | null {
  if (typeof window === 'undefined' || !mediaKey || !subHash || subHash === 'empty') {
    return null;
  }
  const key = buildAlignmentStorageKey(mediaKey, subHash, sourceKey);
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSubtitleAlignmentRecord> | Partial<SubtitleAlignment>;
    const candidate =
      parsed && typeof parsed === 'object' && 'alignment' in parsed && parsed.alignment
        ? parsed.alignment
        : parsed;
    return sanitizeStoredAlignment(candidate);
  } catch {
    return null;
  }
}

export function saveAlignmentToLocalStorage(
  mediaKey: string,
  subHash: string,
  sourceKey: string,
  alignment: SubtitleAlignment
): void {
  if (typeof window === 'undefined' || !mediaKey || !subHash || subHash === 'empty') {
    return;
  }
  const key = buildAlignmentStorageKey(mediaKey, subHash, sourceKey);
  const docId = buildFirestoreAlignmentDocId(mediaKey, subHash, sourceKey);
  try {
    if (!isNonTrivialAlignment(alignment)) {
      window.localStorage.removeItem(key);
      return;
    }
    const payload: StoredSubtitleAlignmentRecord = {
      key,
      docId,
      mediaKey,
      subHash,
      sourceKey,
      alignment,
      updatedAtMs: Date.now(),
    };
    window.localStorage.setItem(key, JSON.stringify(payload));

    const indexRaw = window.localStorage.getItem(ALIGNMENT_STORAGE_INDEX_KEY);
    const indexList: string[] = indexRaw ? (JSON.parse(indexRaw) as string[]) : [];
    const nextIndex = [key, ...indexList.filter((k) => k !== key)].slice(0, 120);
    window.localStorage.setItem(ALIGNMENT_STORAGE_INDEX_KEY, JSON.stringify(nextIndex));
  } catch {
    // ignore storage quota errors
  }
}

export function shouldAutoApplyServerAlignment(
  result: Pick<SubtitleAlignment, 'residualSec' | 'anchors'>,
  existingAlignment: SubtitleAlignment
): boolean {
  if (existingAlignment.source === 'manual') return false;
  if (!result.anchors || result.anchors.length < AUTO_APPLY_MIN_ANCHORS) return false;
  if (
    typeof result.residualSec !== 'number' ||
    !Number.isFinite(result.residualSec) ||
    result.residualSec > AUTO_APPLY_MAX_RESIDUAL_SEC
  ) {
    return false;
  }
  return true;
}
