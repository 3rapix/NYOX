import {
  ArrowLeft,
  ArrowRight,
  Check,
  Clock,
  Film,
  Info,
  ListChecks,
  Play,
  Plus,
  RefreshCw,
  Upload,
} from 'lucide-react';
import type { LibraryMedia, WatchStatus } from '../types/media';
import { mediaTypeLabelTranslated, t, type AppLang } from '../lib/i18n';
import {
  computeDashboardMetrics,
  estimateItemProgressMetrics,
  formatItemProgressSummary,
} from '../lib/watchlist';
import { MediaPoster } from './MediaPoster';

export type WatchlistFilter = 'all' | WatchStatus;

interface DashboardViewProps {
  library: LibraryMedia[];
  loading: boolean;
  error: { code: string; message: string } | null;
  isRetrying: boolean;
  lang: AppLang;
  onRetry: () => void;
  onWatchMedia: (item: LibraryMedia) => void;
  onOpenDetails: (item: LibraryMedia) => void;
  onQuickToggleCompleted: (item: LibraryMedia) => void;
  onOpenWatchlist: (filter: WatchlistFilter) => void;
  onOpenAddModal: () => void;
  onOpenBulkImport: () => void;
}

export function DashboardView({
  library,
  loading,
  error,
  isRetrying,
  lang,
  onRetry,
  onWatchMedia,
  onOpenDetails,
  onQuickToggleCompleted,
  onOpenWatchlist,
  onOpenAddModal,
  onOpenBulkImport,
}: DashboardViewProps) {
  const metrics = computeDashboardMetrics(library);
  const {
    orderedItems,
    totalCount,
    completedCount,
    watchingCount,
    unwatchedCount,
    hoursWatched,
    hoursRemaining,
    nextUp,
    continueList,
  } = metrics;

  const nextUpPosition = nextUp
    ? nextUp.order ?? orderedItems.findIndex((i) => i.id === nextUp.id) + 1
    : 0;

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="h-[320px] animate-pulse rounded-[22px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)]" />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <div
              key={i}
              className="h-24 animate-pulse rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)]"
            />
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="flex flex-col items-center justify-center gap-4 rounded-[22px] border border-red-500/35 bg-[color:var(--nyxo-surface)] px-6 py-16 text-center"
      >
        <p className="text-base font-bold text-[color:var(--nyxo-text)]">
          {t(lang, 'تعذر تحميل لوحة المتابعة', 'Could not load dashboard')}
        </p>
        <p className="max-w-md text-xs text-[color:var(--nyxo-text-muted)]">
          {error.message}
        </p>
        <button
          type="button"
          onClick={onRetry}
          disabled={isRetrying}
          className="nyxo-ease inline-flex min-h-[42px] items-center gap-2 rounded-full bg-[color:var(--nyxo-accent)] px-6 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)] disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 ${isRetrying ? 'animate-spin' : ''}`} />
          <span>{t(lang, 'إعادة المحاولة', 'Retry')}</span>
        </button>
      </div>
    );
  }

  const completionPct =
    totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  const ArrowForward = lang === 'ar' ? ArrowLeft : ArrowRight;

  return (
    <div className="space-y-8">
      {/* 1. Hero / Largest Element: التالي في القائمة (Strictly 1 Title) */}
      <section aria-labelledby="dashboard-next-up-heading">
        {nextUp ? (
          <div className="relative overflow-hidden rounded-[24px] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] shadow-[0_24px_70px_rgba(0,0,0,0.65)]">
            {(nextUp.backdropUrl || nextUp.posterUrl) && (
              <div className="pointer-events-none absolute inset-0">
                <img
                  src={nextUp.backdropUrl || nextUp.posterUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover object-center opacity-35"
                />
                <div
                  className={
                    lang === 'ar'
                      ? 'absolute inset-0 bg-gradient-to-l from-[color:var(--nyxo-bg)] via-[color:var(--nyxo-bg)]/85 to-[color:var(--nyxo-bg)]/35'
                      : 'absolute inset-0 bg-gradient-to-r from-[color:var(--nyxo-bg)] via-[color:var(--nyxo-bg)]/85 to-[color:var(--nyxo-bg)]/35'
                  }
                />
                <div className="absolute inset-0 bg-gradient-to-t from-[color:var(--nyxo-surface)] via-transparent to-[color:var(--nyxo-bg)]/40" />
              </div>
            )}

            <div className="relative z-10 grid grid-cols-1 items-center gap-6 p-5 sm:gap-8 sm:p-10 lg:min-h-[340px] lg:grid-cols-12">
              <div className="min-w-0 space-y-4 sm:space-y-5 lg:col-span-9">
                <div className="flex flex-wrap items-center gap-3">
                  <span
                    id="dashboard-next-up-heading"
                    className="text-xs font-extrabold tracking-wide text-[color:var(--nyxo-text)] uppercase"
                  >
                    {t(lang, 'التالي في القائمة', 'Next in Queue')}
                  </span>
                  <span aria-hidden="true" className="text-[color:var(--nyxo-text-subtle)]">
                    ·
                  </span>
                  <span className="font-mono-tabular text-xs font-bold text-[color:var(--nyxo-text-muted)]">
                    #{nextUpPosition}
                  </span>
                </div>

                <div className="space-y-2.5">
                  <h1 className="break-words text-2xl font-black tracking-tight text-[color:var(--nyxo-text)] sm:text-4xl lg:text-5xl text-balance">
                    {nextUp.title}
                  </h1>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[color:var(--nyxo-text-muted)] sm:text-sm">
                    <span className="font-semibold text-[color:var(--nyxo-text)]">
                      {mediaTypeLabelTranslated(nextUp.mediaType, lang)}
                    </span>
                    {nextUp.year > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-tabular">{nextUp.year}</span>
                      </>
                    )}
                    {nextUp.mediaType !== 'movie' && nextUp.totalEpisodes > 1 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono-tabular">
                          {nextUp.totalEpisodes} {t(lang, 'حلقة', 'eps')}
                        </span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>{t(lang, 'لم يُشاهد', 'Unwatched')}</span>
                  </div>
                </div>

                {nextUp.synopsis && (
                  <p className="line-clamp-2 max-w-2xl text-xs leading-relaxed text-[color:var(--nyxo-text-muted)] sm:text-sm">
                    {nextUp.synopsis}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2.5 pt-1 sm:gap-3">
                  <button
                    type="button"
                    onClick={() => onWatchMedia(nextUp)}
                    className="nyxo-ease inline-flex min-h-[48px] w-full items-center justify-center gap-2.5 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-6 py-3 text-sm font-extrabold text-[color:var(--nyxo-accent-fg)] shadow-xl transition duration-200 hover:bg-[color:var(--nyxo-accent-hover)] whitespace-nowrap sm:w-auto sm:px-7"
                  >
                    <Play className="h-4 w-4 fill-current" />
                    <span>{t(lang, 'ابدأ المشاهدة', 'Start Watching')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onQuickToggleCompleted(nextUp)}
                    className="nyxo-ease inline-flex min-h-[46px] flex-1 items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] px-4 py-3 text-xs font-bold text-[color:var(--nyxo-text)] transition duration-200 hover:bg-[color:var(--nyxo-surface-hover)] whitespace-nowrap sm:min-h-[48px] sm:flex-none sm:px-5"
                  >
                    <Check className="h-4 w-4" />
                    <span>{t(lang, 'خلصت', 'Done')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onOpenDetails(nextUp)}
                    className="nyxo-ease inline-flex min-h-[46px] flex-1 items-center justify-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)]/60 px-4 py-3 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition duration-200 hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] whitespace-nowrap sm:min-h-[48px] sm:flex-none"
                  >
                    <Info className="h-4 w-4" />
                    <span>{t(lang, 'التفاصيل', 'Details')}</span>
                  </button>
                </div>
              </div>

              <div className="hidden lg:col-span-3 lg:block">
                <div className="mx-auto w-full max-w-[190px] overflow-hidden rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] shadow-2xl">
                  <div className="aspect-[2/3] w-full">
                    <MediaPoster
                      src={nextUp.posterUrl}
                      alt={nextUp.title}
                      mediaType={nextUp.mediaType}
                      lang={lang}
                      className="h-full w-full object-cover"
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-5 rounded-[24px] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] px-6 py-16 text-center lg:min-h-[300px]">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-text)]">
              {totalCount > 0 ? <ListChecks className="h-6 w-6" /> : <Film className="h-6 w-6" />}
            </div>
            <div className="max-w-lg space-y-2">
              <p
                id="dashboard-next-up-heading"
                className="text-xs font-bold tracking-wide text-[color:var(--nyxo-text-muted)] uppercase"
              >
                {t(lang, 'التالي في القائمة', 'Next in Queue')}
              </p>
              <h1 className="text-2xl font-black text-[color:var(--nyxo-text)] sm:text-3xl">
                {totalCount > 0
                  ? t(lang, 'لا توجد أعمال غير مشاهدة في قائمتك حالياً', 'All queued titles have been started or completed')
                  : t(lang, 'ابدأ ببناء قائمة المشاهدة الخاصة بك', 'Start building your watchlist')}
              </h1>
              <p className="text-xs leading-relaxed text-[color:var(--nyxo-text-muted)] sm:text-sm">
                {totalCount > 0
                  ? t(
                      lang,
                      'أضف أعمالاً جديدة أو استعرض القائمة الكاملة لتعديل الحالات.',
                      'Add more titles or review your full watchlist.'
                    )
                  : t(
                      lang,
                      'يمكنك إضافة عمل واحد أو لصق قائمتك كاملة دفعة واحدة بصيغة "الاسم (السنة)".',
                      'Add a single title or paste your entire list at once as "Title (Year)".'
                    )}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={onOpenAddModal}
                className="nyxo-ease inline-flex min-h-[44px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-6 py-2.5 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)]"
              >
                <Plus className="h-4 w-4" />
                <span>{t(lang, 'أضف للمكتبة', 'Add to Library')}</span>
              </button>
              <button
                type="button"
                onClick={onOpenBulkImport}
                className="nyxo-ease inline-flex min-h-[44px] items-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] px-5 py-2.5 text-xs font-semibold text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-hover)]"
              >
                <Upload className="h-4 w-4" />
                <span>{t(lang, 'استيراد قائمة', 'Bulk Import')}</span>
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 2. Numbers (3 Metrics) + Three Shortcuts into Full Watchlist */}
      <section className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] p-5">
            <p className="text-xs font-semibold text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'عدد المشاهد من الإجمالي', 'Watched of Total')}
            </p>
            <div className="mt-2 flex items-baseline justify-between gap-2">
              <p className="font-mono-tabular text-2xl font-black text-[color:var(--nyxo-text)] sm:text-3xl">
                {completedCount} <span className="text-base font-semibold text-[color:var(--nyxo-text-subtle)]">/ {totalCount}</span>
              </p>
              <span className="font-mono-tabular text-xs font-semibold text-[color:var(--nyxo-text-muted)]">
                {completionPct}%
              </span>
            </div>
            <div className="mt-3 h-1 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-[color:var(--nyxo-accent)] transition-all duration-300"
                style={{ width: `${completionPct}%` }}
              />
            </div>
          </div>

          <div className="rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] p-5">
            <p className="text-xs font-semibold text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'ساعات اتفرجت', 'Hours Watched')}
            </p>
            <p className="mt-2 font-mono-tabular text-2xl font-black text-[color:var(--nyxo-text)] sm:text-3xl">
              {hoursWatched}{' '}
              <span className="text-sm font-semibold text-[color:var(--nyxo-text-subtle)]">
                {t(lang, 'ساعة', 'hrs')}
              </span>
            </p>
            <p className="mt-3 text-[11px] text-[color:var(--nyxo-text-subtle)]">
              {t(lang, 'تُحسب من التقدم والأعمال المكتملة', 'Calculated from progress & completed titles')}
            </p>
          </div>

          <div className="rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] p-5">
            <p className="text-xs font-semibold text-[color:var(--nyxo-text-muted)]">
              {t(lang, 'ساعات فاضلة', 'Hours Remaining')}
            </p>
            <p className="mt-2 font-mono-tabular text-2xl font-black text-[color:var(--nyxo-text)] sm:text-3xl">
              {hoursRemaining}{' '}
              <span className="text-sm font-semibold text-[color:var(--nyxo-text-subtle)]">
                {t(lang, 'ساعة', 'hrs')}
              </span>
            </p>
            <p className="mt-3 text-[11px] text-[color:var(--nyxo-text-subtle)]">
              {t(lang, 'بناءً على المدة المتوقعة لما تبقى', 'Estimated remaining runtime')}
            </p>
          </div>
        </div>

        {/* Three shortcuts into full list: الكل / لسه ما شفتوش / خلصتهم */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {(
            [
              {
                filter: 'all' as const,
                label: t(lang, 'الكل', 'All'),
                count: totalCount,
              },
              {
                filter: 'unwatched' as const,
                label: t(lang, 'لسه ما شفتوش', 'Unwatched'),
                count: unwatchedCount,
              },
              {
                filter: 'completed' as const,
                label: t(lang, 'خلصتهم', 'Completed'),
                count: completedCount,
              },
            ] as const
          ).map((shortcut) => (
            <button
              key={shortcut.filter}
              type="button"
              onClick={() => onOpenWatchlist(shortcut.filter)}
              className="nyxo-ease group flex min-h-[52px] items-center justify-between gap-3 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-4 py-3 text-start transition duration-150 hover:border-[color:var(--nyxo-border-strong)] hover:bg-[color:var(--nyxo-surface-2)]"
            >
              <div className="flex items-center gap-2.5">
                <span className="text-sm font-bold text-[color:var(--nyxo-text)]">
                  {shortcut.label}
                </span>
                <span className="font-mono-tabular text-xs font-semibold text-[color:var(--nyxo-text-subtle)]">
                  ({shortcut.count})
                </span>
              </div>
              <ArrowForward className="h-4 w-4 text-[color:var(--nyxo-text-subtle)] transition group-hover:text-[color:var(--nyxo-text)]" />
            </button>
          ))}
        </div>
      </section>

      {/* 3. كمّل اللي بدأته (Up to 5 titles with status جاري) */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--nyxo-border)] pb-3">
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-lg font-extrabold text-[color:var(--nyxo-text)] sm:text-xl">
              {t(lang, 'كمّل اللي بدأته', 'Continue Where You Left Off')}
            </h2>
            <span className="font-mono-tabular text-xs text-[color:var(--nyxo-text-subtle)]">
              ({watchingCount})
            </span>
          </div>

          {watchingCount > 5 && (
            <button
              type="button"
              onClick={() => onOpenWatchlist('watching')}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition hover:text-[color:var(--nyxo-text)]"
            >
              <span>{t(lang, 'عرض الكل', 'View all')}</span>
              <ArrowForward className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {continueList.length === 0 ? (
          <div className="flex items-center justify-between gap-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-5 py-6">
            <div className="flex items-center gap-3">
              <Clock className="h-5 w-5 shrink-0 text-[color:var(--nyxo-text-subtle)]" />
              <p className="text-xs text-[color:var(--nyxo-text-muted)]">
                {t(
                  lang,
                  'لا توجد أعمال قيد المشاهدة حالياً. ابدأ بمشاهدة أي عمل وسيظهر هنا للمتابعة.',
                  'No titles currently in progress. Start watching anything and it will appear here.'
                )}
              </p>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {continueList.map((item) => {
              const itemMetrics = estimateItemProgressMetrics(item);
              const posOrder =
                item.order ?? orderedItems.findIndex((x) => x.id === item.id) + 1;
              return (
                <div
                  key={item.id}
                  className="flex flex-col justify-between gap-4 rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] p-4 transition duration-150 hover:border-[color:var(--nyxo-border-strong)]"
                >
                  <div className="flex gap-3.5">
                    <button
                      type="button"
                      onClick={() => onOpenDetails(item)}
                      className="relative aspect-[2/3] w-16 shrink-0 overflow-hidden rounded-[10px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface-2)]"
                    >
                      <MediaPoster
                        src={item.posterUrl}
                        alt={item.title}
                        mediaType={item.mediaType}
                        lang={lang}
                        className="h-full w-full object-cover"
                      />
                    </button>

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono-tabular text-[11px] font-bold text-[color:var(--nyxo-text-subtle)]">
                          #{posOrder}
                        </span>
                        <span className="text-[11px] font-medium text-[color:var(--nyxo-text-muted)]">
                          {mediaTypeLabelTranslated(item.mediaType, lang)}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenDetails(item)}
                        className="line-clamp-2 block w-full break-words text-start text-sm leading-snug font-bold text-[color:var(--nyxo-text)] hover:underline"
                      >
                        {item.title}
                      </button>
                      <p className="font-mono-tabular text-xs font-medium text-[color:var(--nyxo-text-muted)]">
                        {formatItemProgressSummary(item, lang)}
                      </p>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-[color:var(--nyxo-accent)]"
                          style={{ width: `${Math.max(4, itemMetrics.progressPercent)}%` }}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-[color:var(--nyxo-border)] pt-3">
                    <button
                      type="button"
                      onClick={() => onWatchMedia(item)}
                      className="nyxo-ease inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] sm:min-h-[38px]"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" />
                      <span>{t(lang, 'متابعة', 'Resume')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onQuickToggleCompleted(item)}
                      className="nyxo-ease inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface-2)] px-3.5 py-2 text-xs font-semibold text-[color:var(--nyxo-text-muted)] transition hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] sm:min-h-[38px]"
                    >
                      <Check className="h-3.5 w-3.5" />
                      <span>{t(lang, 'خلصت', 'Done')}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
