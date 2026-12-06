export type AppLang = 'ar' | 'en';

const LANG_STORAGE_KEY = 'nyxo_lang';

export function getSavedLang(): AppLang {
  try {
    const val = window.localStorage.getItem(LANG_STORAGE_KEY);
    if (val === 'en' || val === 'ar') return val;
  } catch {
    // ignore storage errors
  }
  return 'ar';
}

export function setSavedLang(lang: AppLang): void {
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // ignore storage errors
  }
  applyDocumentDirection(lang);
}

export function applyDocumentDirection(lang: AppLang): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
}

export function t(lang: AppLang, ar: string, en: string): string {
  return lang === 'en' ? en : ar;
}

export function mediaTypeLabelTranslated(type: string, lang: AppLang): string {
  if (lang === 'en') {
    switch (type) {
      case 'anime':
        return 'Anime';
      case 'series':
        return 'Series';
      case 'cartoon':
        return 'Cartoon';
      case 'movie':
        return 'Movie';
      default:
        return 'Media';
    }
  }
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

const TECHNICAL_ERROR_RE =
  /\{.*\}|Firestore Error|Missing or insufficient permissions|PERMISSION_DENIED|Firebase:|auth\/|TypeError|ReferenceError|SyntaxError|Unexpected token|Failed to fetch|NetworkError|ECONN|ETIMEDOUT|AbortError|<!doctype|<html|\bat\s+\S+\s*\(/i;

export function toFriendlyErrorMessage(
  err: unknown,
  lang: AppLang,
  fallbackAr = 'حصلت مشكلة، جرّب تاني.',
  fallbackEn = 'Something went wrong, please try again.'
): string {
  const raw =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message || '')
      : '';
  const trimmed = raw.trim();
  if (!trimmed || TECHNICAL_ERROR_RE.test(trimmed) || trimmed.length > 220) {
    return t(lang, fallbackAr, fallbackEn);
  }
  return trimmed;
}

