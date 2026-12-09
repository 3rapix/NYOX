import { useEffect, useState } from 'react';
import { Clapperboard, Film, Tv } from 'lucide-react';
import type { MediaType } from '../types/media';
import { mediaTypeLabelTranslated, type AppLang } from '../lib/i18n';

interface MediaPosterProps {
  src?: string;
  alt: string;
  mediaType: MediaType;
  className?: string;
  lang?: AppLang;
}

export function MediaPoster({ src, alt, mediaType, className = '', lang }: MediaPosterProps) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const isFallback = !src || failed;

  if (isFallback) {
    const activeLang: AppLang =
      lang ||
      (typeof document !== 'undefined' && document.documentElement.lang === 'en' ? 'en' : 'ar');
    const TypeIcon =
      mediaType === 'anime' || mediaType === 'cartoon'
        ? Clapperboard
        : mediaType === 'series'
        ? Tv
        : Film;

    return (
      <div
        role="img"
        aria-label={alt}
        className={`${className} relative flex flex-col items-center justify-center overflow-hidden bg-[color:var(--nyxo-surface)] p-5 text-center select-none`}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            backgroundImage:
              'radial-gradient(circle at 50% 20%, rgba(255,255,255,0.06), transparent 60%), linear-gradient(to bottom, transparent 45%, rgba(0,0,0,0.6))',
          }}
        />
        <div className="relative z-10 flex flex-col items-center gap-2.5">
          <div className="flex h-11 w-11 items-center justify-center rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-text-muted)]">
            <TypeIcon className="h-5 w-5" />
          </div>
          <span className="text-[11px] font-medium text-[color:var(--nyxo-text-subtle)]">
            {mediaTypeLabelTranslated(mediaType, activeLang)}
          </span>
          <span className="line-clamp-3 max-w-[92%] text-xs font-bold leading-snug text-[color:var(--nyxo-text)] text-balance">
            {alt}
          </span>
        </div>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => {
        if (!failed) setFailed(true);
      }}
      className={className}
    />
  );
}
