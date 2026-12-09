export function formatPlaybackTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatMinutesLabel(seconds: number, lang: 'ar' | 'en' = 'ar'): string {
  const mins = Math.floor(Math.max(0, seconds) / 60);
  const secs = Math.floor(Math.max(0, seconds) % 60);
  if (lang === 'en') {
    if (mins === 0) return `${secs}s`;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }
  if (mins === 0) return `الثانية ${secs}`;
  return `الدقيقة ${mins}:${String(secs).padStart(2, '0')}`;
}

export function mediaTypeLabel(type: string): string {
  switch (type) {
    case 'anime':
      return 'أنمي';
    case 'series':
      return 'مسلسل';
    case 'cartoon':
      return 'كرتون';
    case 'movie':
      return 'فيلم';
    default:
      return 'محتوى';
  }
}

export function normalizeVideoSource(rawUrl: string): {
  url: string;
  sourceType: 'video' | 'embed';
} {
  const trimmed = rawUrl.trim();
  if (
    /\/api\/stream\/(?:hls|mp4)/i.test(trimmed) ||
    /\.(mp4|webm|ogg|m3u8|mkv|mov)(\?.*)?$/i.test(trimmed) ||
    /[?&](mime|type)=video/i.test(trimmed) ||
    /\/playlist\.m3u8/i.test(trimmed) ||
    trimmed.startsWith('blob:')
  ) {
    return { url: trimmed, sourceType: 'video' };
  }
  return { url: trimmed, sourceType: 'embed' };
}
