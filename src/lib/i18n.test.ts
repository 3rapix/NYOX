import { describe, expect, it } from 'vitest';
import {
  toFriendlyErrorMessage,
  translateResyncMessage,
  translateSubtitleLanguageLabel,
  translateSubtitleMetaToken,
} from './i18n';
import { formatMinutesLabel } from './formatTime';

const HAS_ARABIC = /[\u0600-\u06FF]/;

describe('i18n translation leak prevention', () => {
  it('translates Arabic server errors cleanly in English mode and never leaks Arabic', () => {
    const serverErrors = [
      'نعتذر، لم يتم العثور على الفيلم أو المسلسل الذي تبحث عنه.',
      'هذا الحساب موقوف من قِبل الإدارة.',
      'طلب غير مصرح به.',
      'كود التحقق يجب أن يكون 6 أرقام بالضبط.',
      'الكود غير صحيح. متبقي 2 محاولة قبل حرق الكود.',
      'طلبات كثيرة جداً. يرجى الانتظار 25 ثانية قبل المحاولة مرة أخرى.',
      'رسالة عربية غير متوقعة من الخادم',
    ];

    for (const msg of serverErrors) {
      const en = toFriendlyErrorMessage(msg, 'en');
      expect(en).not.toMatch(HAS_ARABIC);
      expect(en.length).toBeGreaterThan(4);

      const ar = toFriendlyErrorMessage(msg, 'ar');
      expect(ar).toBe(msg);
    }
  });

  it('translates subtitle language labels and metadata tokens into English', () => {
    expect(translateSubtitleLanguageLabel('مترجم للعربية', 'en')).toBe('Arabic Subtitles');
    expect(translateSubtitleLanguageLabel('النسخة الأصلية (عربي)', 'en')).toBe(
      'Original (Arabic)'
    );
    expect(translateSubtitleLanguageLabel('النسخة الأصلية', 'en')).toBe('Original');

    expect(translateSubtitleMetaToken('موثّقة', 'en')).toBe('Verified');
    expect(translateSubtitleMetaToken('مضبوطة تلقائياً', 'en')).toBe('Auto-synced');
    expect(translateSubtitleMetaToken('متطابقة زمنياً', 'en')).toBe('Time-matched');
    expect(translateSubtitleMetaToken('المصدر الأفضل · 1080p', 'en')).toBe(
      'Best Source · 1080p'
    );
    expect(translateSubtitleMetaToken('مصدر بديل · 720p (دبلجة إنجليزية)', 'en')).toBe(
      'Backup Source · 720p (English Dub)'
    );
    expect(translateSubtitleMetaToken('مصدر بديل 2 · 1080p (دبلجة إنجليزية)', 'en')).toBe(
      'Backup Source 2 · 1080p (English Dub)'
    );
    expect(translateSubtitleMetaToken('مصدر بديل 3 · 1080p (دبلجة فرنسية)', 'en')).toBe(
      'Backup Source 3 · 1080p (French Dub)'
    );
    expect(translateSubtitleMetaToken('مصدر بديل 4 · 480p (دبلجة)', 'en')).toBe(
      'Backup Source 4 · 480p (Dub)'
    );
    expect(translateSubtitleMetaToken('المصدر الأفضل · 720p (تصوير سينما)', 'en')).toBe(
      'Best Source · 720p (CAM)'
    );
    expect(translateSubtitleMetaToken('ترجمة موثّقة #2', 'en')).toBe(
      'Verified Subtitle #2'
    );
  });

  it('translates subtitle resync status messages into English without Arabic leftovers', () => {
    const resyncMessages = [
      'جاري ضبط الترجمة تلقائياً...',
      'متزامن تلقائياً · انحراف ±0.2 ث',
      'متزامن تلقائياً · تم اختيار ترجمة متوافقة',
      'تم اختيار ترجمة متوافقة مع هذا المصدر',
      'تعذّر ضبط الترجمة لهذا المصدر',
      'ملف الترجمة لا يحتوي على أسطر كافية لمحاذاتها مع الصوت.',
      'تعذر استخراج بصمة صوتية واضحة للمحاذاة، تم الإبقاء على التوقيت كما هو.',
    ];

    for (const msg of resyncMessages) {
      const en = translateResyncMessage(msg, 'en');
      expect(en).not.toMatch(HAS_ARABIC);
    }
  });

  it('formats minutes label in active language', () => {
    expect(formatMinutesLabel(45, 'ar')).toBe('الثانية 45');
    expect(formatMinutesLabel(45, 'en')).toBe('45s');
    expect(formatMinutesLabel(125, 'en')).toBe('2:05');
  });
});
