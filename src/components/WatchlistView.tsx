import { useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ListOrdered,
  Play,
  Plus,
  Search,
  Upload,
  X,
} from 'lucide-react';
import type { LibraryMedia, WatchStatus } from '../types/media';
import { mediaTypeLabelTranslated, t, type AppLang } from '../lib/i18n';
import {
  formatItemProgressSummary,
  getEffectiveWatchStatus,
  sortByManualOrder,
  watchStatusLabel,
} from '../lib/watchlist';
import type { WatchlistFilter } from './DashboardView';
import { MediaPoster } from './MediaPoster';

interface WatchlistViewProps {
  library: LibraryMedia[];
  loading: boolean;
  lang: AppLang;
  activeFilter: WatchlistFilter;
  onChangeFilter: (filter: WatchlistFilter) => void;
  onWatchMedia: (item: LibraryMedia) => void;
  onOpenDetails: (item: LibraryMedia) => void;
  onToggleDoneOneTap: (item: LibraryMedia) => void;
  onSetStatus: (item: LibraryMedia, status: WatchStatus) => void;
  onMoveOrder: (item: LibraryMedia, direction: 'up' | 'down', orderedItems: LibraryMedia[]) => void;
  onOpenAddModal: () => void;
  onOpenBulkImport: () => void;
}

export function WatchlistView({
  library,
  loading,
  lang,
  activeFilter,
  onChangeFilter,
  onWatchMedia,
  onOpenDetails,
  onToggleDoneOneTap,
  onSetStatus,
  onMoveOrder,
  onOpenAddModal,
  onOpenBulkImport,
}: WatchlistViewProps) {
  const [searchQuery, setSearchQuery] = useState('');

  const orderedItems = useMemo(() => sortByManualOrder(library), [library]);

  const positionById = useMemo(() => {
    const map = new Map<string, number>();
    orderedItems.forEach((item, idx) => {
      map.set(item.id, typeof item.order === 'number' && item.order > 0 ? item.order : idx + 1);
    });
    return map;
  }, [orderedItems]);

  const counts = useMemo(() => {
    const res = {
      all: orderedItems.length,
      unwatched: 0,
      watching: 0,
      completed: 0,
    };
    for (const item of orderedItems) {
      const s = getEffectiveWatchStatus(item);
      res[s] += 1;
    }
    return res;
  }, [orderedItems]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return orderedItems.filter((item) => {
      const status = getEffectiveWatchStatus(item);
      const matchesStatus = activeFilter === 'all' || status === activeFilter;
      const matchesQuery =
        !q ||
        item.title.toLowerCase().includes(q) ||
        (item.originalTitle || '').toLowerCase().includes(q) ||
        String(item.year || '').includes(q);
      return matchesStatus && matchesQuery;
    });
  }, [orderedItems, activeFilter, searchQuery]);

  const canReorder = activeFilter === 'all' && searchQuery.trim().length === 0;

  return (
    <div className="space-y-6">
      {/* Header & Actions */}
      <section className="space-y-4 border-b border-[color:var(--nyxo-border)] pb-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-baseline gap-3">
            <h1 className="text-xl font-extrabold tracking-tight text-[color:var(--nyxo-text)] sm:text-2xl">
              {t(lang, 'قائمة المشاهدة', 'Watchlist')}
            </h1>
            <span className="font-mono-tabular text-xs text-[color:var(--nyxo-text-subtle)]">
              {filteredItems.length} / {orderedItems.length}{' '}
              {t(lang, 'عمل', orderedItems.length === 1 ? 'title' : 'titles')}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onOpenBulkImport}
              className="nyxo-ease inline-flex min-h-[40px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface)] px-4 py-2 text-xs font-semibold text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-2)] whitespace-nowrap"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>{t(lang, 'استيراد قائمة', 'Bulk Import')}</span>
            </button>
            <button
              type="button"
              onClick={onOpenAddModal}
              className="nyxo-ease inline-flex min-h-[40px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-4 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)] whitespace-nowrap"
            >
              <Plus className="h-4 w-4" />
              <span>{t(lang, 'أضف للمكتبة', 'Add to Library')}</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          {/* Status Filter Tabs */}
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all' as const, label: t(lang, 'الكل', 'All') },
                { id: 'unwatched' as const, label: t(lang, 'لسه ما شفتوش', 'Unwatched') },
                { id: 'watching' as const, label: t(lang, 'جاري', 'In Progress') },
                { id: 'completed' as const, label: t(lang, 'خلصتهم', 'Completed') },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => onChangeFilter(tab.id)}
                className={`nyxo-ease inline-flex min-h-[42px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] px-3.5 py-1.5 text-xs font-semibold transition duration-150 whitespace-nowrap sm:min-h-[36px] ${
                  activeFilter === tab.id
                    ? 'bg-[color:var(--nyxo-text)] text-[color:var(--nyxo-bg)]'
                    : 'bg-[color:var(--nyxo-surface)] text-[color:var(--nyxo-text-muted)] hover:bg-[color:var(--nyxo-surface-2)] hover:text-[color:var(--nyxo-text)]'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`font-mono-tabular text-[11px] ${
                    activeFilter === tab.id
                      ? 'text-neutral-600'
                      : 'text-[color:var(--nyxo-text-subtle)]'
                  }`}
                >
                  {counts[tab.id]}
                </span>
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-80">
            <Search
              className={`pointer-events-none absolute top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--nyxo-text-subtle)] ${
                lang === 'ar' ? 'right-3.5' : 'left-3.5'
              }`}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t(lang, 'ابحث في قائمة المشاهدة...', 'Search watchlist...')}
              className={`min-h-[40px] w-full rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] py-2 text-xs text-[color:var(--nyxo-text)] placeholder:text-[color:var(--nyxo-text-subtle)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none ${
                lang === 'ar' ? 'pr-10 pl-9' : 'pl-10 pr-9'
              }`}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={t(lang, 'مسح البحث', 'Clear search')}
                className={`absolute top-1/2 -translate-y-1/2 rounded p-1 text-[color:var(--nyxo-text-subtle)] transition hover:text-[color:var(--nyxo-text)] ${
                  lang === 'ar' ? 'left-3' : 'right-3'
                }`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Ordered List */}
      {loading ? (
        <div className="space-y-2.5">
          {Array.from({ length: 6 }).map((_, i) => (
            <div
              key={i}
              className="h-20 animate-pulse rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)]"
            />
          ))}
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-4 rounded-[22px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)] px-6 py-16 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-text)]">
            <ListOrdered className="h-6 w-6" />
          </div>
          <div className="max-w-md space-y-1.5">
            <h2 className="text-base font-bold text-[color:var(--nyxo-text)]">
              {orderedItems.length === 0
                ? t(lang, 'قائمة المشاهدة فارغة', 'Your watchlist is empty')
                : t(lang, 'لا توجد أعمال في هذا التصنيف', 'No titles match this filter')}
            </h2>
            <p className="text-xs leading-relaxed text-[color:var(--nyxo-text-muted)]">
              {orderedItems.length === 0
                ? t(
                    lang,
                    'أضف عملاً بالبحث أو يدوياً، أو استورد قائمتك كاملة دفعة واحدة.',
                    'Add a title via search or manually, or bulk import your list at once.'
                  )
                : t(
                    lang,
                    'جرّب اختيار تبويب آخر أو مسح نص البحث.',
                    'Try selecting another tab or clearing the search box.'
                  )}
            </p>
          </div>
          {orderedItems.length === 0 && (
            <div className="flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={onOpenAddModal}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] bg-[color:var(--nyxo-accent)] px-5 py-2 text-xs font-bold text-[color:var(--nyxo-accent-fg)] transition hover:bg-[color:var(--nyxo-accent-hover)]"
              >
                <Plus className="h-4 w-4" />
                <span>{t(lang, 'أضف للمكتبة', 'Add to Library')}</span>
              </button>
              <button
                type="button"
                onClick={onOpenBulkImport}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] px-4 py-2 text-xs font-semibold text-[color:var(--nyxo-text)] transition hover:bg-[color:var(--nyxo-surface-hover)]"
              >
                <Upload className="h-4 w-4" />
                <span>{t(lang, 'استيراد قائمة', 'Bulk Import')}</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="divide-y divide-[color:var(--nyxo-border)] overflow-hidden rounded-[var(--nyxo-radius-card)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface)]">
          {filteredItems.map((item, visibleIdx) => {
            const status = getEffectiveWatchStatus(item);
            const isCompleted = status === 'completed';
            const posNumber = positionById.get(item.id) ?? visibleIdx + 1;
            const globalIndex = orderedItems.findIndex((x) => x.id === item.id);

            return (
              <div
                key={item.id}
                className={`flex flex-col gap-3 px-3.5 py-3.5 transition duration-150 hover:bg-[color:var(--nyxo-surface-2)]/70 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4 ${
                  isCompleted ? 'opacity-75' : ''
                }`}
              >
                {/* Left / Start: #Position + Reorder + Poster + Title & Meta */}
                <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3">
                  <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
                    <span className="w-7 text-center font-mono-tabular text-xs font-extrabold text-[color:var(--nyxo-text-muted)] sm:w-10">
                      #{posNumber}
                    </span>

                    {canReorder && (
                      <div className="flex flex-col gap-1 sm:gap-0.5">
                        <button
                          type="button"
                          disabled={globalIndex <= 0}
                          onClick={() => onMoveOrder(item, 'up', orderedItems)}
                          aria-label={t(lang, 'تحريك لأعلى', 'Move up')}
                          className="flex h-8 w-8 items-center justify-center rounded border border-[color:var(--nyxo-border)] text-[color:var(--nyxo-text-subtle)] transition hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] disabled:opacity-25 sm:h-6 sm:w-6"
                        >
                          <ArrowUp className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
                        </button>
                        <button
                          type="button"
                          disabled={globalIndex < 0 || globalIndex >= orderedItems.length - 1}
                          onClick={() => onMoveOrder(item, 'down', orderedItems)}
                          aria-label={t(lang, 'تحريك لأسفل', 'Move down')}
                          className="flex h-8 w-8 items-center justify-center rounded border border-[color:var(--nyxo-border)] text-[color:var(--nyxo-text-subtle)] transition hover:border-[color:var(--nyxo-border-strong)] hover:text-[color:var(--nyxo-text)] disabled:opacity-25 sm:h-6 sm:w-6"
                        >
                          <ArrowDown className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
                        </button>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => onOpenDetails(item)}
                    className="relative h-14 w-10 shrink-0 overflow-hidden rounded-[8px] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-surface-2)]"
                  >
                    <MediaPoster
                      src={item.posterUrl}
                      alt={item.title}
                      mediaType={item.mediaType}
                      lang={lang}
                      className="h-full w-full object-cover"
                    />
                  </button>

                  <div className="min-w-0 flex-1 space-y-1">
                    <button
                      type="button"
                      onClick={() => onOpenDetails(item)}
                      className={`line-clamp-2 block max-w-full break-words text-start text-sm leading-snug font-bold transition hover:underline ${
                        isCompleted
                          ? 'text-[color:var(--nyxo-text-muted)] line-through decoration-white/30'
                          : 'text-[color:var(--nyxo-text)]'
                      }`}
                    >
                      {item.title}
                    </button>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[color:var(--nyxo-text-muted)]">
                      <span>{mediaTypeLabelTranslated(item.mediaType, lang)}</span>
                      {item.year > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono-tabular">{item.year}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="font-medium text-[color:var(--nyxo-text)]">
                        {watchStatusLabel(status, lang)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">
                        {formatItemProgressSummary(item, lang)}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Right / End: Manual status select + One-tap "خلصت" + Play */}
                <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-2 sm:w-auto">
                  <select
                    aria-label={`${t(lang, 'حالة', 'Status')}: ${item.title}`}
                    value={status}
                    onChange={(e) => onSetStatus(item, e.target.value as WatchStatus)}
                    className="min-h-[44px] flex-1 rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] px-2.5 py-1 text-xs font-medium text-[color:var(--nyxo-text-muted)] focus:border-[color:var(--nyxo-border-strong)] focus:outline-none sm:min-h-[36px] sm:flex-none"
                  >
                    <option value="unwatched">{t(lang, 'لم يُشاهد', 'Unwatched')}</option>
                    <option value="watching">{t(lang, 'جاري', 'In Progress')}</option>
                    <option value="completed">{t(lang, 'مكتمل', 'Completed')}</option>
                  </select>

                  <button
                    type="button"
                    onClick={() => onToggleDoneOneTap(item)}
                    aria-pressed={isCompleted}
                    className={`nyxo-ease inline-flex min-h-[44px] items-center gap-1.5 rounded-[var(--nyxo-radius-control)] px-3.5 py-1.5 text-xs font-bold transition whitespace-nowrap sm:min-h-[36px] ${
                      isCompleted
                        ? 'bg-[color:var(--nyxo-accent)] text-[color:var(--nyxo-accent-fg)] hover:bg-[color:var(--nyxo-accent-hover)]'
                        : 'border border-[color:var(--nyxo-border-strong)] bg-[color:var(--nyxo-surface-2)] text-[color:var(--nyxo-text)] hover:bg-[color:var(--nyxo-surface-hover)]'
                    }`}
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>{t(lang, 'خلصت', 'Done')}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onWatchMedia(item)}
                    aria-label={`${t(lang, 'مشاهدة', 'Watch')} ${item.title}`}
                    className="nyxo-ease inline-flex h-11 w-11 items-center justify-center rounded-[var(--nyxo-radius-control)] border border-[color:var(--nyxo-border)] bg-[color:var(--nyxo-bg)] text-[color:var(--nyxo-text)] transition hover:border-[color:var(--nyxo-border-strong)] hover:bg-[color:var(--nyxo-accent)] hover:text-[color:var(--nyxo-accent-fg)] sm:h-[36px] sm:w-[36px]"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
