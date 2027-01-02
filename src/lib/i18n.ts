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

const ARABIC_CHAR_RE = /[\u0600-\u06FF]/;

const EXACT_AR_TO_EN_MESSAGES: Record<string, string> = {
  'طلب غير مصرح به.': 'Unauthorized request.',
  'الجلسة غير مفعلة أو الجهاز غير موثوق. يرجى تسجيل الدخول أو التحقق من الكود.':
    'Session inactive or untrusted device. Please sign in or verify OTP.',
  'تم رفض الطلب لعدم صلاحية البيانات المرسلة.': 'Invalid request payload.',
  'تم رفض الطلب لعدم صلاحية المعاملات.': 'Invalid request parameters.',
  'اسم المستخدم يحتوي على رموز غير مسموح بها.': 'Username contains disallowed characters.',
  'اسم المستخدم يجب ألا يقل عن 3 أحرف.': 'Username must be at least 3 characters.',
  'معرّف الجهاز غير صالح.': 'Invalid device identifier.',
  'تعذر التحقق من بصمة الجهاز.': 'Could not verify device fingerprint.',
  'تعذر التحقق من جلسة المصادقة.': 'Could not verify authentication session.',
  'تعذر التحقق من الحساب.': 'Could not verify account.',
  'هذا الحساب موقوف من قِبل الإدارة.': 'This account has been suspended by the Admin.',
  'هذا الحساب موقوف.': 'This account is suspended.',
  'حساب الإدارة يجب أن يسجل من بوابة (انا الادمن وانتو لا).':
    'Admin account must sign in via the Admin portal.',
  'بيانات غير صالحة.': 'Invalid data.',
  'بيانات التحقق غير صالحة.': 'Invalid verification data.',
  'كود التحقق يجب أن يكون 6 أرقام بالضبط.': 'Verification code must be 6 digits.',
  'انتهت جلسة الحساب. أعد المحاولة.': 'Account session expired. Please try again.',
  'طلب التحقق غير موجود أو تم استبداله.': 'Verification request not found or replaced.',
  'تم استخدام أو حرق هذا الكود بالفعل. اطلب كود جديد.':
    'This code was already used or burned. Request a new code.',
  'انتهت صلاحية الكود (90 ثانية). اطلب كوداً جديداً من الأدمن.':
    'Code expired (90s). Request a new code from Admin.',
  'تم استنفاد المحاولات وحرق الكود لأسباب أمنية. اطلب كود جديد.':
    'Max attempts reached; code burned for security. Request a new code.',
  'الحساب غير مسموح له بالدخول حالياً.': 'Account is not allowed to sign in right now.',
  'الحساب موقوف أو غير مسجل.': 'Account is suspended or not registered.',
  'تعذر طلب كود جديد.': 'Could not request a new code.',
  'حساب Google هذا غير مخوّل للإدارة.': 'This Google account is not authorized for Admin.',
  'غير مصرح بإعداد PIN الإدارة.': 'Not authorized to set Admin PIN.',
  'PIN الإدارة مُعد بالفعل.': 'Admin PIN is already configured.',
  'الـ PIN يجب أن يكون بين 4 و 32 حرفاً أو رقماً.':
    'PIN must be between 4 and 32 characters.',
  'PIN غير صالح.': 'Invalid PIN.',
  'لم يتم إعداد PIN الإدارة بعد.': 'Admin PIN has not been set up yet.',
  'رقم الـ PIN غير صحيح.': 'Incorrect PIN.',
  'هذا الإجراء متاح للأدمن فقط.': 'Admin access required.',
  'تم حذف هذا الحساب من قِبل الإدارة.': 'This account has been deleted by Admin.',
  'تم إلغاء توثيق هذا الجهاز.': 'This device authorization has been revoked.',
  'حالة المستخدم المطلوبة غير صالحة.': 'Invalid user status.',
  'لا يمكن تغيير حالة حساب الأدمن الحالي.': 'Cannot change status of the current admin account.',
  'تم حذف هذا المستخدم بالفعل.': 'This user has already been deleted.',
  'لا يمكن تعديل حالة حساب الإدارة.': 'Cannot change status of an admin account.',
  'المستخدم غير موجود.': 'User not found.',
  'معرّف المستخدم والجهاز مطلوبان.': 'User ID and device ID are required.',
  'لا يمكن سحب جهاز حساب الأدمن الحالي.': 'Cannot revoke a device from the current admin account.',
  'لا يمكن سحب جهاز حساب الإدارة.': 'Cannot revoke a device from an admin account.',
  'معرّف المستخدم غير صالح.': 'Invalid user ID.',
  'لا يمكن حذف حساب الأدمن الحالي.': 'Cannot delete the current admin account.',
  'لا يمكن حذف حساب الإدارة.': 'Cannot delete an admin account.',
  'صيغة Telegram Bot Token غير صالحة.': 'Invalid Telegram Bot Token format.',
  'صيغة Telegram Chat ID غير صالحة.': 'Invalid Telegram Chat ID format.',
  'الطلب غير موجود.': 'Request not found.',
  'يرجى كتابة اسم الفيلم أو المسلسل أو الأنمي أو لصق الرابط.':
    'Enter a movie, series, or anime title or paste a URL.',
  'نعتذر، لم يتم العثور على الفيلم أو المسلسل الذي تبحث عنه.':
    'Sorry, we could not find the movie or series you searched for.',
  'تعذر البحث عن المحتوى حالياً. حاول مرة أخرى.':
    'Could not search right now. Please try again.',
  'تعذر جلب باقي المواسم حالياً.': 'Could not load remaining seasons right now.',
  'تعذر الاتصال بمزود المصادر.': 'Could not reach stream providers.',
  'رابط ملف الترجمة غير صالح.': 'Invalid subtitle URL.',
  'تعذر تجهيز الترجمة الطبيعية حالياً.': 'Could not prepare natural subtitles right now.',
  'تعذر فحص مزامنة الترجمة حالياً. حاول مجدداً.':
    'Could not check subtitle sync right now. Please try again.',
  'صيغة البيانات المرسلة غير صالحة.': 'Invalid JSON payload.',
  'حجم الطلب يتجاوز الحد المسموح.': 'Request size exceeds limit.',
  'حدث خطأ غير متوقع في الخادم.': 'Unexpected server error.',
  'تجهيز الترجمة الطبيعية البديلة يتطلب توفر مفتاح GEMINI_API_KEY في إعدادات الخادم. تم الإبقاء على الترجمة الحالية.':
    'Natural subtitle rewrite requires GEMINI_API_KEY on the server. Kept current track.',
  'تعذر تحميل ملف المصدر لتجهيز الترجمة الطبيعية حالياً. تم الإبقاء على الترجمة الحالية.':
    'Could not download source file for natural rewrite. Kept current track.',
  'ملف المصدر لا يحتوي على أسطر حوار كافية للصياغة البديلة.':
    'Source file does not have enough dialogue lines for natural rewrite.',
  'تم الوصول للحد اليومي المجاني لميزة الصياغة الذكية (Gemini API). يمكنك اختيار أي ملف ترجمة آخر من القائمة بالأسفل.':
    'Daily Gemini API quota reached for smart rewrite. Pick another subtitle track below.',
  'لا توجد ملفات ترجمة بديلة متاحة لهذه الحلقة حالياً.':
    'No alternative subtitle tracks available for this episode right now.',
  'الترجمة مضبوطة بالفعل على أدق توقيت متزامن مع الصوت.':
    'Subtitles are already aligned to the closest audio timing.',
  'تم التبديل تلقائياً لنسخة ترجمة أكثر دقة في التوقيت.':
    'Switched automatically to a better-timed subtitle track.',
  'تعذر الوصول إلى صوت البث من المصدر الحالي، تم الإبقاء على التوقيت كما هو.':
    'Could not reach stream audio from the current source; timing left unchanged.',
  'ملف الترجمة لا يحتوي على أسطر كافية لمحاذاتها مع الصوت.':
    'Subtitle file does not have enough dialogue lines to align with audio.',
  'تعذر استخراج بصمة صوتية واضحة للمحاذاة، تم الإبقاء على التوقيت كما هو.':
    'Could not extract a clear speech signature; timing left unchanged.',
  'جاري ضبط الترجمة تلقائياً...': 'Aligning subtitles automatically...',
  'متزامن تلقائياً · تم اختيار ترجمة متوافقة': 'Auto-synced · matched to this source',
  'تم اختيار ترجمة متوافقة مع هذا المصدر': 'Picked a subtitle that matches this source',
  'تعذّر ضبط الترجمة لهذا المصدر': 'Could not align subtitles for this source',
  'طلب المزامنة غير موجود أو انتهت صلاحيته.':
    'Alignment job not found or expired.',
};

function translateArabicServerTextToEnglish(text: string): string | null {
  if (EXACT_AR_TO_EN_MESSAGES[text]) {
    return EXACT_AR_TO_EN_MESSAGES[text];
  }
  const rateWait = text.match(/يرجى الانتظار\s+(\d+)\s+ثانية/);
  if (rateWait) {
    return `Too many requests. Please wait ${rateWait[1]}s before trying again.`;
  }
  const banWait = text.match(/حاول بعد\s+(\d+)\s+ثانية/);
  if (banWait) {
    return `Temporarily blocked for protection. Try again in ${banWait[1]}s.`;
  }
  const otpAttempts = text.match(/متبقي\s+(\d+)\s+محاولة/);
  if (otpAttempts) {
    return `Incorrect code. ${otpAttempts[1]} attempt(s) left before code burns.`;
  }
  const timelineSync = text.match(
    /تم تحليل الإطار الزمني للصوت وضبط المزامنة\s*\(\s*([-+]?\d+(?:\.\d+)?)\s*ث\s*\)/
  );
  if (timelineSync) {
    return `Audio timeline analyzed & synced (${timelineSync[1]}s)`;
  }
  const autoSync = text.match(
    /تم ضبط المزامنة تلقائياً\s*\(\s*([-+]?\d+(?:\.\d+)?)\s*ث\s*\)/
  );
  if (autoSync) {
    return `Timing auto-synced (${autoSync[1]}s)`;
  }
  const alignedResidual = text.match(
    /تمت محاذاة الترجمة مع الصوت\s*\(انحراف\s*±?([\d.]+)\s*ث\)/
  );
  if (alignedResidual) {
    return `Subtitles aligned with audio (residual ±${alignedResidual[1]}s)`;
  }
  const autoSyncedDrift = text.match(
    /متزامن تلقائياً\s*·\s*انحراف\s*±?([\d.]+)\s*ث/
  );
  if (autoSyncedDrift) {
    return `Auto-synced · drift ±${autoSyncedDrift[1]}s`;
  }
  if (/Telegram API HTTP \d+/i.test(text) || /فشل الاتصال بـ Telegram/i.test(text)) {
    return 'Could not connect to Telegram Bot API. Verify Bot Token and Chat ID.';
  }
  return null;
}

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
  if (lang === 'en' && ARABIC_CHAR_RE.test(trimmed)) {
    return translateArabicServerTextToEnglish(trimmed) || fallbackEn;
  }
  return trimmed;
}

export function translateSubtitleLanguageLabel(
  raw: string | undefined,
  lang: AppLang
): string {
  const val = (raw || '').trim();
  if (!val) {
    return t(lang, 'مترجم للعربية', 'Arabic Subtitles');
  }
  if (lang === 'en') {
    if (val === 'مترجم للعربية' || val === 'Arabic Subtitles' || val === 'Subtitled (AR)') {
      return 'Arabic Subtitles';
    }
    if (val === 'النسخة الأصلية (عربي)' || /^Original\s*\(Arabic\)$/i.test(val)) {
      return 'Original (Arabic)';
    }
    if (val === 'النسخة الأصلية' || /^Original$/i.test(val)) {
      return 'Original';
    }
    if (val === 'حسب المصدر') {
      return 'Source Dependent';
    }
    if (val === 'غير محدد') {
      return 'Unspecified';
    }
    if (ARABIC_CHAR_RE.test(val)) {
      return val.includes('أصل') ? 'Original' : 'Arabic Subtitles';
    }
    return val;
  }
  if (/^Arabic Subtitles$|^Subtitled \(AR\)$/i.test(val)) {
    return 'مترجم للعربية';
  }
  if (/^Original\s*\(Arabic\)$/i.test(val)) {
    return 'النسخة الأصلية (عربي)';
  }
  if (/^Original$/i.test(val)) {
    return 'النسخة الأصلية';
  }
  return val;
}

export function translateSubtitleMetaToken(
  raw: string | undefined,
  lang: AppLang
): string {
  const val = (raw || '').trim();
  if (!val) return '';
  if (lang === 'en') {
    const exactMap: Record<string, string> = {
      'موثّقة': 'Verified',
      'مضبوطة تلقائياً': 'Auto-synced',
      'متطابقة زمنياً': 'Time-matched',
      'جاهزة ومتزامنة': 'Ready & Synced',
      'صياغة ذكية عند الاختيار': 'Smart Rewrite on Select',
      'ملف بديل محسّن': 'Enhanced Alt File',
      'ترجمة عربية طبيعية بالسياق (غير حرفية)': 'Natural Context-Aware Arabic Subtitles',
      'صياغة احترافية من النص الأصلي': 'Crafted from Original Script',
      'إعادة صياغة طبيعية للحوار': 'Natural Dialogue Rewrite',
      'العربية (صياغة طبيعية)': 'Arabic (Natural)',
      'العربية': 'Arabic',
      'الإنجليزية': 'English',
    };
    if (exactMap[val]) return exactMap[val];
    const verifiedNum = val.match(/^ترجمة موثّقة\s*#(\d+)$/);
    if (verifiedNum) return `Verified Subtitle #${verifiedNum[1]}`;
    const replaceSourceTags = (text: string) =>
      text
        .replace(/\(دبلجة إنجليزية\)/g, '(English Dub)')
        .replace(/\(دبلجة فرنسية\)/g, '(French Dub)')
        .replace(/\(دبلجة إسبانية\)/g, '(Spanish Dub)')
        .replace(/\(دبلجة هندية\)/g, '(Hindi Dub)')
        .replace(/\(دبلجة ألمانية\)/g, '(German Dub)')
        .replace(/\(دبلجة إيطالية\)/g, '(Italian Dub)')
        .replace(/\(دبلجة برتغالية\)/g, '(Portuguese Dub)')
        .replace(/\(دبلجة روسية\)/g, '(Russian Dub)')
        .replace(/\(دبلجة تركية\)/g, '(Turkish Dub)')
        .replace(/\(دبلجة بولندية\)/g, '(Polish Dub)')
        .replace(/\(دبلجة\)/g, '(Dub)')
        .replace(/\(تصوير سينما\)/g, '(CAM)');
    const bestSrc = val.match(/^المصدر الأفضل\s*·\s*(.+)$/);
    if (bestSrc) {
      return `Best Source · ${replaceSourceTags(bestSrc[1])}`;
    }
    const backupSrc = val.match(/^مصدر بديل(?:\s+(\d+))?\s*·\s*(.+)$/);
    if (backupSrc) {
      const num = backupSrc[1] ? ` ${backupSrc[1]}` : '';
      return `Backup Source${num} · ${replaceSourceTags(backupSrc[2])}`;
    }
    const arabicSrc = val.match(/^المصدر العربي\s*·\s*(.+)$/);
    if (arabicSrc) {
      return `Arabic Source · ${replaceSourceTags(arabicSrc[1])}`;
    }
    if (ARABIC_CHAR_RE.test(val)) {
      return replaceSourceTags(val);
    }
    return val;
  }
  return val;
}

export function translateResyncMessage(
  raw: string | undefined,
  lang: AppLang
): string {
  return toFriendlyErrorMessage(
    raw,
    lang,
    'تم فحص ومزامنة الترجمة.',
    'Subtitle timing checked & synced.'
  );
}
