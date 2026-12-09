import { useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  Loader2,
  Upload,
  X,
} from 'lucide-react';
import type { MediaType } from '../types/media';
import { t, type AppLang } from '../lib/i18n';
import {
  parseBulkTitleYearLines,
  type FailedBulkLine,
  type ParsedBulkLine,
} from '../lib/watchlist';

interface BulkImportModalProps {
  isOpen: boolean;
  lang: AppLang;
  onClose: () => void;
  onImportEntries: (
    entries: ParsedBulkLine[],
    mediaType: MediaType
  ) => Promise<{ addedCount: number; failedLines: FailedBulkLine[] }>;
  onGoToWatchlist: () => void;
}

export function BulkImportModal({
  isOpen,
  lang,
  onClose,
  onImportEntries,
  onGoToWatchlist,
}: BulkImportModalProps) {
  const [rawText, setRawText] = useState('');
  const [defaultType, setDefaultType] = useState<MediaType>('movie');
  const [isImporting, setIsImporting] = useState(false);
  const [importResult, setImportResult] = useState<{
    addedCount: number;
    failedLines: FailedBulkLine[];
  } | null>(null);
  const [submitError, setSubmitError] = useState('');

  const preview = useMemo(() => parseBulkTitleYearLines(rawText), [rawText]);

  if (!isOpen) return null;

  const formatFailureReason = (reason: FailedBulkLine['reason']) => {
    switch (reason) {
      case 'invalid_format':
        return t(lang, 'صيغة غير مطابقة لـ "الاسم (السنة)"', 'Does not match "Title (Year)"');
      case 'invalid_year':
        return t(lang, 'سنة غير صالحة (1880–2100)', 'Invalid year (1880–2100)');
      case 'title_too_long':
        return t(lang, 'اسم العمل طويل جداً', 'Title is too long');
      case 'write_failed':
        return t(lang, 'فشل الحفظ في قاعدة البيانات', 'Failed to write to database');
    }
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isImporting) return;
    setSubmitError('');
    setImportResult(null);

    const { parsed, failed } = parseBulkTitleYearLines(rawText);
    if (parsed.length === 0 && failed.length === 0) {
      setSubmitError(
        t(lang, 'الصق سطراً واحداً على الأقل بصيغة "الاسم (السنة)".', 'Paste at least one line in "Title (Year)" format.')
      );
      return;
    }

    if (parsed.length === 0) {
      setImportResult({
        addedCount: 0,
        failedLines: failed,
      });
      return;
    }

    setIsImporting(true);
    try {
      const writeOutcome = await onImportEntries(parsed, defaultType);
      const combinedFailed = [...failed, ...writeOutcome.failedLines].sort(
        (a, b) => a.lineNumber - b.lineNumber
      );
      setImportResult({
        addedCount: writeOutcome.addedCount,
        failedLines: combinedFailed,
      });
      if (writeOutcome.addedCount > 0 && combinedFailed.length === 0) {
        setRawText('');
      }
    } catch {
      setSubmitError(
        t(lang, 'تعذر استيراد القائمة حالياً. حاول مرة أخرى.', 'Could not import list right now. Please try again.')
      );
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bulk-import-title"
      onClick={onClose}
    >
      <div
        className="relative max-h-[calc(100dvh-1.5rem)] w-full max-w-2xl overflow-y-auto rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] p-4 shadow-2xl sm:max-h-[90vh] sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between gap-4 border-b border-[color:var(--nyxo-border)] pb-4">
          <div className="min-w-0">
            <h2
              id="bulk-import-title"
              className="text-lg font-extrabold text-[color:var(--nyxo-text)]"
            >
              {t(lang, 'استيراد قائمة كاملة دفعة واحدة', 'Bulk Import Watchlist')}
            </h2>
            <p className="mt-0.5 text-xs text-[color:var(--nyxo-text-muted)]">
              {t(
                lang,
                'الصق كل عمل في سطر مستقل بصيغة «الاسم (السنة)» وسيُحفظ بنفس الترتيب بالضبط.',
                'Paste one entry per line as "Title (Year)" to append them in that exact order.'
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] text-[color:var(--nyxo-text-muted)] transition hover:bg-[color:var(--nyxo-surface-2)] hover:text-[color:var(--nyxo-text)] sm:h-9 sm:w-9"
            aria-label={t(lang, 'إغلاق', 'Close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form noValidate onSubmit={handleImport} className="space-y-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <label htmlFor="bulk-import-textarea" className="font-semibold text-[color:var(--nyxo-text)]">
                {t(lang, 'السطور (عمل واحد في كل سطر)', 'Lines (one title per line)')}
              </label>
              <span className="font-mono-tabular text-[11px] text-[color:var(--nyxo-text-muted)]">
                {t(lang, 'صالح:', 'Valid:')} {preview.parsed.length}
                {preview.failed.length > 0 &&
                  ` · ${t(lang, 'غير مطابق:', 'Invalid:')} ${preview.failed.length}`}
              </span>
            </div>
            <textarea
              id="bulk-import-textarea"
              rows={9}
              value={rawText}
              onChange={(e) => {
                setRawText(e.target.value);
                setSubmitError('');
              }}
              placeholder={t(
                lang,
                'Inception (2010)\nThe Dark Knight (2008)\nالفيل الأزرق (2014)',
                'Inception (2010)\nThe Dark Knight (2008)\nInterstellar (2014)'
              )}
              dir="auto"
              className="w-full rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] p-3.5 font-mono text-xs leading-relaxed text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)]/70 px-3.5 py-2.5">
            <span className="text-xs text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'النوع الافتراضي للدفعة:', 'Default media type:')}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'movie', ar: 'فيلم', en: 'Movie' },
                  { id: 'series', ar: 'مسلسل', en: 'Series' },
                  { id: 'anime', ar: 'أنمي', en: 'Anime' },
                  { id: 'cartoon', ar: 'كرتون', en: 'Cartoon' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setDefaultType(opt.id)}
                  className={`min-h-[38px] rounded-[8px] px-3 py-1 text-[11px] font-semibold transition sm:min-h-0 ${
                    defaultType === opt.id
                      ? 'bg-[color:var(--nyxo-text)] text-[color:var(--nyxo-bg)]'
                      : 'border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:text-[color:var(--nyxo-text)]'
                  }`}
                >
                  {t(lang, opt.ar, opt.en)}
                </button>
              ))}
            </div>
          </div>

          {submitError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-[var(--nyxo-radius-control)] border border-red-500/35 bg-red-950/35 px-4 py-3 text-xs text-red-200"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{submitError}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] px-4 py-2 text-xs font-medium text-[color:var(--nyxo-text-muted)] hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] sm:min-h-[40px]"
            >
              {t(lang, 'إغلاق', 'Close')}
            </button>
            <button
              type="submit"
              disabled={isImporting}
              className="nyxo-ease inline-flex min-h-[44px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-50 sm:min-h-[40px]"
            >
              {isImporting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{t(lang, 'جاري الاستيراد...', 'Importing...')}</span>
                </>
              ) : (
                <>
                  <Upload className="h-4 w-4" />
                  <span>
                    {t(lang, 'استيراد في القائمة', 'Import to Watchlist')}
                    {preview.parsed.length > 0 ? ` (${preview.parsed.length})` : ''}
                  </span>
                </>
              )}
            </button>
          </div>
        </form>

        {/* Import Outcome Report */}
        {importResult && (
          <div className="mt-5 space-y-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-bg)] p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm font-bold text-[color:var(--nyxo-text)]">
                <Check className="h-4 w-4 text-[color:var(--nyxo-accent)]" />
                <span className="font-mono-tabular">
                  {t(
                    lang,
                    `تمت إضافة ${importResult.addedCount} عمل بنجاح.`,
                    `Added ${importResult.addedCount} ${importResult.addedCount === 1 ? 'title' : 'titles'}.`
                  )}
                </span>
              </div>

              {importResult.addedCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onGoToWatchlist();
                  }}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-3.5 py-1.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)]"
                >
                  <span>{t(lang, 'عرض قائمة المشاهدة', 'Go to Watchlist')}</span>
                </button>
              )}
            </div>

            {importResult.failedLines.length > 0 && (
              <div className="space-y-2 border-t border-[color:var(--nyxo-border)] pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-bold text-red-300">
                    {t(
                      lang,
                      `السطور التي فشل استيرادها (${importResult.failedLines.length}):`,
                      `Failed lines (${importResult.failedLines.length}):`
                    )}
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      setRawText(importResult.failedLines.map((f) => f.rawLine).join('\n'))
                    }
                    className="text-[11px] font-semibold text-[color:var(--nyxo-text-muted)] underline hover:text-[color:var(--nyxo-text)]"
                  >
                    {t(lang, 'إبقاء السطور الفاشلة فقط للتصحيح', 'Keep only failed lines to fix')}
                  </button>
                </div>

                <ul className="max-h-44 space-y-1.5 overflow-y-auto text-xs">
                  {importResult.failedLines.map((item) => (
                    <li
                      key={`${item.lineNumber}_${item.rawLine}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-red-500/25 bg-red-950/20 px-3 py-2"
                    >
                      <span className="truncate font-mono text-[11px] text-[color:var(--nyxo-text)]">
                        <span className="text-[color:var(--nyxo-text-subtle)]">
                          #{item.lineNumber}{' '}
                        </span>
                        {item.rawLine}
                      </span>
                      <span className="text-[11px] text-red-300">
                        {formatFailureReason(item.reason)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
