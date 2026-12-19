import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  ArrowLeft,
  Play,
  Search,
  X,
  RefreshCw,
  BookOpen,
  AlertTriangle,
  ChevronDown,
  Layers,
  Clock
} from 'lucide-react';
import type { Batch, ContentItem, FirestoreBatchDetail, FirestoreLectureItem } from '../types.ts';
import {
  fetchBatchDetail,
  fetchBatchLectures,
  formatFirestoreError,
  getRefreshCooldownRemainingMs
} from '../lib/firestoreData.ts';
import { usePullToRefresh } from '../hooks/usePullToRefresh.ts';
import { extractDirectImageUrl, formatDateTime } from '../utils/helpers.ts';

interface CourseViewProps {
  batch: Batch;
  userId?: string;
  sessionId?: string;
  onBackToHome: () => void;
  onOpenLogin?: () => void;
  onPlayVideo: (videoItem: ContentItem, playlist: ContentItem[]) => void;
  onOpenPdf: (pdfUrl: string, title: string) => void;
}

export const CourseView: React.FC<CourseViewProps> = ({
  batch,
  onBackToHome,
  onPlayVideo
}) => {
  const batchId = String(batch.id);
  const [detail, setDetail] = useState<FirestoreBatchDetail | null>(null);
  const [lectures, setLectures] = useState<FirestoreLectureItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSubject, setSelectedSubject] = useState<string>('All');
  const [imgStage, setImgStage] = useState<'primary' | 'direct' | 'failed'>('primary');

  const loadBatchData = useCallback(
    async (options: { forceRefresh?: boolean } = {}) => {
      const { forceRefresh = false } = options;
      if (forceRefresh) {
        const remainingMs = getRefreshCooldownRemainingMs(`lectures_${batchId}`);
        if (remainingMs > 0) {
          const secs = Math.ceil(remainingMs / 1000);
          setRefreshNotice(`Please wait ${secs}s before refreshing again.`);
          setTimeout(() => setRefreshNotice(null), 2500);
          return;
        }
      }

      setLoading(true);
      setError(null);
      setLoadMoreError(null);

      try {
        const [detailRes, lecRes] = await Promise.all([
          fetchBatchDetail(batchId, { forceRefresh }).catch(() => null),
          fetchBatchLectures(batchId, { forceRefresh })
        ]);
        if (detailRes) setDetail(detailRes);
        setLectures(lecRes.lectures);
        setHasMore(lecRes.hasMore);

        if (lecRes.cooldownRemainingMs > 0) {
          const secs = Math.ceil(lecRes.cooldownRemainingMs / 1000);
          setRefreshNotice(`Please wait ${secs}s before refreshing again.`);
          setTimeout(() => setRefreshNotice(null), 2500);
        } else if (forceRefresh && !lecRes.fromCache) {
          setRefreshNotice('Lectures refreshed.');
          setTimeout(() => setRefreshNotice(null), 2000);
        }
      } catch (err: unknown) {
        setError(formatFirestoreError(err));
      } finally {
        setLoading(false);
      }
    },
    [batchId]
  );

  useEffect(() => {
    setDetail(null);
    setLectures([]);
    setHasMore(false);
    setSearchQuery('');
    setSelectedSubject('All');
    setImgStage('primary');
    void loadBatchData();
  }, [batchId, loadBatchData]);

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await fetchBatchLectures(batchId, { loadMore: true });
      setLectures(res.lectures);
      setHasMore(res.hasMore);
    } catch (err: unknown) {
      setLoadMoreError(formatFirestoreError(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const { pullDistance, isPullRefreshing } = usePullToRefresh({
    onRefresh: () => loadBatchData({ forceRefresh: true }),
    disabled: loading || loadingMore
  });

  const displayName = detail?.name || batch.title;
  const displayCategory = detail?.category || batch.category || 'General';
  const displayThumb = detail?.thumbnail || batch.thumbnail;
  const directThumbUrl = extractDirectImageUrl(displayThumb);
  const activeThumbSrc = imgStage === 'direct' ? directThumbUrl || '' : displayThumb;
  const displayDescription = detail?.description || batch.summary || '';
  const displayIsFree = detail?.isFree ?? Boolean(batch.isFree || batch.access === 'free');

  const subjects = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const lec of lectures) {
      const s = lec.subject || 'General';
      if (!seen.has(s)) {
        seen.add(s);
        list.push(s);
      }
    }
    return list;
  }, [lectures]);

  const filteredLectures = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return lectures.filter((lec) => {
      if (selectedSubject !== 'All' && (lec.subject || 'General') !== selectedSubject) {
        return false;
      }
      if (!q) return true;
      return (
        lec.title.toLowerCase().includes(q) ||
        (lec.subject || '').toLowerCase().includes(q)
      );
    });
  }, [lectures, selectedSubject, searchQuery]);

  // Group filtered lectures by subject
  const groupedBySubject = useMemo(() => {
    const groups = new Map<string, FirestoreLectureItem[]>();
    for (const lec of filteredLectures) {
      const key = lec.subject || 'General';
      const arr = groups.get(key) || [];
      arr.push(lec);
      groups.set(key, arr);
    }
    return Array.from(groups.entries());
  }, [filteredLectures]);

  const playlistItems: ContentItem[] = useMemo(
    () =>
      filteredLectures.map((lec) => ({
        id: lec.id,
        course_id: batchId,
        title: lec.title,
        Title: lec.title,
        material_type: 'VIDEO',
        type: 'VIDEO',
        videoUrl: lec.videoUrl,
        subject: lec.subject,
        order: lec.order,
        event_date: lec.createdAt
      })),
    [filteredLectures, batchId]
  );

  const handleOpenLecture = (lec: FirestoreLectureItem) => {
    const target = playlistItems.find((p) => p.id === lec.id);
    if (!target) return;
    onPlayVideo(target, playlistItems);
  };

  return (
    <div className="w-full max-w-full overflow-x-clip min-h-screen bg-[#06070a]">
      {/* Sticky Top Header */}
      <header className="sticky top-0 z-40 w-full nav-glass">
        <div className="max-w-4xl mx-auto px-3 sm:px-4 h-14 flex items-center justify-between gap-2 sm:gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={onBackToHome}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-200 hover:text-white hover:bg-white/[0.06] transition-colors shrink-0"
              aria-label="Back to batches"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <h1 className="text-sm sm:text-base font-semibold text-white truncate">
              {displayName}
            </h1>
          </div>

          <button
            type="button"
            onClick={() => void loadBatchData({ forceRefresh: true })}
            disabled={loading || isPullRefreshing}
            className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/[0.06] disabled:opacity-50 transition-colors shrink-0"
            title="Refresh lectures (1 min cooldown)"
            aria-label="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${loading || isPullRefreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      {/* Pull-to-refresh indicator */}
      {(pullDistance > 0 || isPullRefreshing) && (
        <div
          className="flex items-center justify-center text-xs text-blue-400 font-medium transition-all overflow-hidden"
          style={{ height: isPullRefreshing ? 40 : Math.min(pullDistance, 52) }}
        >
          <RefreshCw className={`w-3.5 h-3.5 mr-2 ${isPullRefreshing ? 'animate-spin' : ''}`} />
          <span>{isPullRefreshing ? 'Refreshing lectures...' : 'Release to refresh'}</span>
        </div>
      )}

      <div className="max-w-4xl mx-auto px-3 sm:px-4 pt-4 pb-24 w-full min-w-0">
        {refreshNotice && (
          <div className="mb-3 px-3.5 py-2 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-300 text-xs flex items-center gap-2">
            <Clock className="w-3.5 h-3.5 shrink-0" />
            <span>{refreshNotice}</span>
          </div>
        )}

        {/* Compact Batch Info Card */}
        <div className="bg-[#0d0f15] border border-white/[0.07] rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row gap-3.5 mb-5">
          {activeThumbSrc && imgStage !== 'failed' && (
            <img
              src={activeThumbSrc}
              alt={displayName}
              loading="lazy"
              decoding="async"
              width={240}
              height={135}
              referrerPolicy="no-referrer"
              onError={() => {
                if (imgStage === 'primary' && directThumbUrl) {
                  setImgStage('direct');
                } else {
                  setImgStage('failed');
                }
              }}
              className="w-full sm:w-44 aspect-video rounded-xl object-cover bg-white/5 shrink-0"
            />
          )}
          <div className="min-w-0 flex-1 flex flex-col justify-center">
            <div className="flex flex-wrap items-center gap-2 mb-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                {displayCategory}
              </span>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                  displayIsFree
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-blue-500/15 text-blue-300'
                }`}
              >
                {displayIsFree ? 'FREE' : 'BATCH'}
              </span>
            </div>
            <h2 className="text-base sm:text-lg font-bold text-white leading-snug">
              {displayName}
            </h2>
            {displayDescription && (
              <p className="text-xs text-zinc-400 mt-1.5 line-clamp-3 leading-relaxed">
                {displayDescription}
              </p>
            )}
          </div>
        </div>

        {/* Search & Subject Filter (device-side only) */}
        {lectures.length > 0 && (
          <div className="space-y-3 mb-5">
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-zinc-500">
                <Search className="w-4 h-4" />
              </div>
              <input
                type="text"
                placeholder="Search loaded lectures..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-[#0d0f15] border border-white/[0.08] text-white text-xs sm:text-sm rounded-xl pl-10 pr-9 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute inset-y-0 right-0 pr-3 flex items-center text-zinc-500 hover:text-white"
                  aria-label="Clear search"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {subjects.length > 1 && (
              <div className="flex items-center gap-2 overflow-x-auto hide-scroll pb-1">
                <button
                  type="button"
                  onClick={() => setSelectedSubject('All')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                    selectedSubject === 'All'
                      ? 'bg-white text-[#07080c] font-semibold'
                      : 'bg-[#0d0f15] text-zinc-400 border border-white/[0.06] hover:text-white'
                  }`}
                >
                  All Subjects ({lectures.length})
                </button>
                {subjects.map((sub) => (
                  <button
                    key={sub}
                    type="button"
                    onClick={() => setSelectedSubject(sub)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                      selectedSubject === sub
                        ? 'bg-white text-[#07080c] font-semibold'
                        : 'bg-[#0d0f15] text-zinc-400 border border-white/[0.06] hover:text-white'
                    }`}
                  >
                    {sub}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Loading State */}
        {loading && (
          <div className="space-y-3">
            {[1, 2, 3, 4, 5].map((n) => (
              <div
                key={n}
                className="h-[76px] rounded-2xl bg-[#0d0f15] border border-white/[0.05] skel"
              />
            ))}
          </div>
        )}

        {/* Error State */}
        {error && !loading && (
          <div className="flex flex-col items-center justify-center py-14 text-center bg-[#0d0f15] rounded-2xl border border-rose-500/20 p-6">
            <AlertTriangle className="w-8 h-8 text-rose-400 mb-3" />
            <h3 className="text-white font-semibold text-base mb-1">Could Not Load Lectures</h3>
            <p className="text-zinc-400 text-xs max-w-sm mb-4">{error}</p>
            <button
              type="button"
              onClick={() => void loadBatchData({ forceRefresh: true })}
              className="px-5 py-2.5 rounded-xl bg-white text-[#07080c] text-xs font-bold inline-flex items-center gap-2"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Retry
            </button>
          </div>
        )}

        {/* Empty State */}
        {!loading && !error && groupedBySubject.length === 0 && (
          <div className="flex flex-col items-center justify-center py-16 text-center bg-[#0d0f15] rounded-2xl border border-white/[0.06] p-6">
            <BookOpen className="w-8 h-8 text-zinc-500 mb-3" />
            <h3 className="text-white font-semibold text-base mb-1">
              {searchQuery ? 'No Matching Lectures' : 'No Lectures Added Yet'}
            </h3>
            <p className="text-zinc-400 text-xs max-w-sm mb-4">
              {searchQuery
                ? `No loaded lectures match "${searchQuery}".`
                : `Add lecture documents under batches/${batchId}/lectures in Firebase Console (title, videoUrl, subject, order, createdAt).`}
            </p>
            {searchQuery ? (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="text-xs text-white font-semibold hover:underline"
              >
                Clear Search
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void loadBatchData({ forceRefresh: true })}
                className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-200 border border-white/10 text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Refresh
              </button>
            )}
          </div>
        )}

        {/* Subject-Grouped Lectures */}
        {!loading && !error && groupedBySubject.length > 0 && (
          <div className="space-y-6">
            {groupedBySubject.map(([subjectName, items]) => (
              <section key={subjectName}>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <Layers className="w-4 h-4 text-blue-400" />
                  <h3 className="text-sm font-semibold text-zinc-200 truncate">
                    {subjectName} ({items.length})
                  </h3>
                </div>

                <div className="space-y-2.5">
                  {items.map((lec) => {
                    const hasUrl = Boolean(lec.videoUrl);
                    return (
                      <div
                        key={lec.id}
                        onClick={() => hasUrl && handleOpenLecture(lec)}
                        className={`bg-[#0d0f15] hover:bg-[#131620] border border-white/[0.06] rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3 transition-colors ${
                          hasUrl ? 'cursor-pointer' : 'opacity-70'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <div className="w-10 h-10 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center shrink-0 text-blue-400">
                            <Play className="w-4 h-4 fill-current ml-0.5" />
                          </div>
                          <div className="min-w-0">
                            <h4 className="text-sm font-semibold text-white line-clamp-2 leading-snug">
                              {lec.title}
                            </h4>
                            <p className="text-[11px] text-zinc-400 mt-0.5">
                              {[
                                lec.order > 0 ? `#${lec.order}` : '',
                                lec.createdAt ? formatDateTime(lec.createdAt) : '',
                                !hasUrl ? 'No video link yet' : ''
                              ]
                                .filter(Boolean)
                                .join(' · ') || subjectName}
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          disabled={!hasUrl}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (hasUrl) handleOpenLecture(lec);
                          }}
                          className="px-3.5 py-2 rounded-xl bg-white hover:bg-zinc-100 disabled:bg-white/10 disabled:text-zinc-500 text-[#07080c] text-xs font-bold shrink-0 inline-flex items-center gap-1.5 transition-transform active:scale-[0.97]"
                        >
                          <Play className="w-3.5 h-3.5 fill-current" />
                          <span>Watch</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}

            {/* Pagination: Load More (20 per page) */}
            {hasMore && (
              <div className="flex flex-col items-center gap-2 pt-2">
                {loadMoreError && (
                  <p className="text-xs text-rose-400 text-center">{loadMoreError}</p>
                )}
                <button
                  type="button"
                  onClick={() => void handleLoadMore()}
                  disabled={loadingMore}
                  className="px-6 py-3 rounded-xl bg-[#12151f] hover:bg-[#1a1f2e] border border-white/10 text-white text-xs font-bold inline-flex items-center gap-2 disabled:opacity-60 transition-colors"
                >
                  {loadingMore ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <ChevronDown className="w-4 h-4" />
                  )}
                  <span>{loadingMore ? 'Loading more lectures...' : 'Load more'}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
