import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ArrowLeft,
  Play,
  Folder,
  FileText,
  Search,
  X,
  RefreshCw,
  Share2,
  Radio,
  Award,
  Calendar,
  ChevronRight,
  ChevronDown,
  ExternalLink,
  Send,
  AlertTriangle,
  Clock,
  Lock,
  Check
} from 'lucide-react';
import type {
  Batch,
  BreadcrumbItem,
  ContentItem,
  CourseExtrasResponse,
  CourseTestItem,
  FirestoreLectureItem
} from '../types.ts';
import {
  fetchBatchLectures,
  formatFirestoreError,
  getRefreshCooldownRemainingMs
} from '../lib/firestoreData.ts';
import { usePullToRefresh } from '../hooks/usePullToRefresh.ts';
import {
  extractDirectImageUrl,
  formatDateTime,
  formatDuration,
  TELEGRAM_URL
} from '../utils/helpers.ts';

interface CourseViewProps {
  batch: Batch;
  userId?: string;
  sessionId?: string;
  onBackToHome: () => void;
  onOpenLogin?: () => void;
  onPlayVideo: (videoItem: ContentItem, playlist: ContentItem[]) => void;
  onOpenPdf: (pdfUrl: string, title: string) => void;
}

type CourseTab = 'live' | 'content' | 'test';

const FOLDER_CACHE_PREFIX = 'rwa_folder_cache_v1_';
const EXTRAS_CACHE_PREFIX = 'rwa_extras_cache_v1_';
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

interface TimedEntry<T> {
  data: T;
  fetchedAt: number;
}

function readCache<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TimedEntry<T>;
    if (!parsed || typeof parsed.fetchedAt !== 'number') return null;
    if (Date.now() - parsed.fetchedAt > CACHE_TTL_MS) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

function writeCache<T>(key: string, data: T): void {
  try {
    const entry: TimedEntry<T> = { data, fetchedAt: Date.now() };
    localStorage.setItem(key, JSON.stringify(entry));
  } catch {
    // Ignore storage quota errors
  }
}

function getItemTitle(item: ContentItem): string {
  return String(item.Title || item.title || 'Untitled').trim() || 'Untitled';
}

function getItemType(item: ContentItem): 'FOLDER' | 'VIDEO' | 'PDF' {
  const mt = String(item.material_type || item.type || '').toUpperCase();
  if (mt === 'FOLDER' || mt === 'SUBJECT' || mt === 'CHAPTER' || mt === 'COURSE') {
    return 'FOLDER';
  }
  if (mt === 'PDF' || mt === 'NOTES' || mt === 'DOC' || mt === 'EBOOK') {
    return 'PDF';
  }
  if (item.pdf_link && !item.has_video && !item.file_link && !item.videoUrl && mt !== 'VIDEO') {
    return 'PDF';
  }
  return 'VIDEO';
}

function getPrimaryPdf(item: ContentItem): { url: string; title: string } | null {
  const title = getItemTitle(item);
  if (item.pdf_link && item.pdf_link.trim()) {
    return { url: item.pdf_link.trim(), title };
  }
  if (item.pdf_link2 && item.pdf_link2.trim()) {
    return { url: item.pdf_link2.trim(), title };
  }
  if (Array.isArray(item.class_pdfs) && item.class_pdfs.length > 0 && item.class_pdfs[0]?.pdf_link) {
    return {
      url: item.class_pdfs[0].pdf_link.trim(),
      title: item.class_pdfs[0].title || title
    };
  }
  return null;
}

const VideoThumbnail: React.FC<{
  src?: string;
  alt: string;
  duration?: string;
  locked?: boolean;
}> = ({ src, alt, duration, locked }) => {
  const [stage, setStage] = useState<'primary' | 'direct' | 'failed'>('primary');
  const direct = extractDirectImageUrl(src);
  const activeSrc = stage === 'direct' ? direct || '' : src || '';

  useEffect(() => {
    setStage('primary');
  }, [src]);

  return (
    <div className="relative w-28 sm:w-36 aspect-video rounded-xl overflow-hidden bg-[#141720] border border-white/[0.06] shrink-0 flex items-center justify-center">
      {activeSrc && stage !== 'failed' ? (
        <img
          src={activeSrc}
          alt={alt}
          loading="lazy"
          decoding="async"
          width={288}
          height={162}
          referrerPolicy="no-referrer"
          onError={() => {
            if (stage === 'primary' && direct) {
              setStage('direct');
            } else {
              setStage('failed');
            }
          }}
          className="w-full h-full object-cover"
        />
      ) : locked ? (
        <Lock className="w-6 h-6 text-zinc-500" />
      ) : (
        <Play className="w-6 h-6 text-blue-400 fill-current" />
      )}

      {duration && (
        <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-black/85 text-white text-[10px] font-semibold leading-none tracking-wide">
          {duration}
        </span>
      )}
    </div>
  );
};

export const CourseView: React.FC<CourseViewProps> = ({
  batch,
  userId,
  sessionId,
  onBackToHome,
  onPlayVideo,
  onOpenPdf
}) => {
  const batchId = String(batch.id);

  // Active tab: Live | Content | Test (default Content)
  const [activeTab, setActiveTab] = useState<CourseTab>('content');

  // Navigation breadcrumbs inside Content tab
  const [breadcrumbs, setBreadcrumbs] = useState<BreadcrumbItem[]>([
    { id: '-1', title: batch.title }
  ]);
  const currentFolderId = breadcrumbs[breadcrumbs.length - 1]?.id || '-1';
  const isAtRoot = breadcrumbs.length === 1;

  // Live folder contents (existing RWA folders, subjects, videos, PDFs)
  const [folderItems, setFolderItems] = useState<ContentItem[]>([]);
  const [folderLoading, setFolderLoading] = useState(true);
  const [folderError, setFolderError] = useState<string | null>(null);

  // Live & Test tab extras (/api/course_extras)
  const [extras, setExtras] = useState<CourseExtrasResponse>({ live: [], recent: [], tests: [] });
  const [extrasLoading, setExtrasLoading] = useState(false);

  // Firestore read-only lectures (batches/{batchId}/lectures)
  const [fsLectures, setFsLectures] = useState<FirestoreLectureItem[]>([]);
  const [fsHasMore, setFsHasMore] = useState(false);
  const [fsLoading, setFsLoading] = useState(true);
  const [fsLoadingMore, setFsLoadingMore] = useState(false);
  const [fsLoadMoreError, setFsLoadMoreError] = useState<string | null>(null);

  // UI feedback
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [copiedShare, setCopiedShare] = useState(false);
  const folderReqGenRef = useRef(0);

  // Load Firestore lectures (Spark-safe: 20/page, 30m cache, zero onSnapshot)
  const loadFirestoreLectures = useCallback(
    async (options: { forceRefresh?: boolean } = {}) => {
      const { forceRefresh = false } = options;
      setFsLoading(true);
      setFsLoadMoreError(null);
      try {
        const res = await fetchBatchLectures(batchId, { forceRefresh });
        setFsLectures(res.lectures);
        setFsHasMore(res.hasMore);
        return res;
      } catch {
        // Keep UI graceful if Firestore has no lecture docs or is temporarily unavailable
        return null;
      } finally {
        setFsLoading(false);
      }
    },
    [batchId]
  );

  // Load folder contents from backend API (cached 30 min per folder)
  const loadFolderContents = useCallback(
    async (parentId: string, options: { forceRefresh?: boolean } = {}) => {
      const { forceRefresh = false } = options;
      const gen = ++folderReqGenRef.current;
      const cacheKey = `${FOLDER_CACHE_PREFIX}${batchId}_${parentId}_${sessionId ? 'auth' : 'pub'}`;

      if (!forceRefresh) {
        const cached = readCache<ContentItem[]>(cacheKey);
        if (cached && cached.length > 0) {
          setFolderItems(cached);
          setFolderError(null);
          setFolderLoading(false);
          return;
        }
      }

      setFolderLoading(true);
      setFolderError(null);

      try {
        const params = new URLSearchParams({
          course_id: batchId,
          parent_id: parentId,
          start: '-1'
        });
        if (userId) params.set('user_id', userId);

        const headers: Record<string, string> = { Accept: 'application/json' };
        if (sessionId) headers['X-Session-Id'] = sessionId;

        const res = await fetch(`/api/folder_contents?${params.toString()}`, {
          headers,
          cache: forceRefresh ? 'no-store' : 'default'
        });

        if (gen !== folderReqGenRef.current) return;
        if (!res.ok) {
          throw new Error(`Could not load batch contents (HTTP ${res.status}).`);
        }

        const json = (await res.json()) as { data?: ContentItem[] };
        const items = Array.isArray(json.data) ? json.data : [];
        setFolderItems(items);
        if (items.length > 0) {
          writeCache(cacheKey, items);
        }
      } catch (err: unknown) {
        if (gen !== folderReqGenRef.current) return;
        const msg = err instanceof Error ? err.message : 'Unable to load content right now.';
        setFolderError(msg);
        setFolderItems([]);
      } finally {
        if (gen === folderReqGenRef.current) {
          setFolderLoading(false);
        }
      }
    },
    [batchId, sessionId, userId]
  );

  // Load Live & Test extras from backend API
  const loadCourseExtras = useCallback(
    async (options: { forceRefresh?: boolean } = {}) => {
      const { forceRefresh = false } = options;
      const cacheKey = `${EXTRAS_CACHE_PREFIX}${batchId}_${sessionId ? 'auth' : 'pub'}`;

      if (!forceRefresh) {
        const cached = readCache<CourseExtrasResponse>(cacheKey);
        if (cached) {
          setExtras(cached);
          return;
        }
      }

      setExtrasLoading(true);
      try {
        const params = new URLSearchParams({ course_id: batchId });
        if (userId) params.set('user_id', userId);
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (sessionId) headers['X-Session-Id'] = sessionId;

        const res = await fetch(`/api/course_extras?${params.toString()}`, {
          headers,
          cache: forceRefresh ? 'no-store' : 'default'
        });
        if (!res.ok) return;
        const json = (await res.json()) as Partial<CourseExtrasResponse>;
        const normalized: CourseExtrasResponse = {
          live: Array.isArray(json.live) ? json.live : [],
          recent: Array.isArray(json.recent) ? json.recent : [],
          tests: Array.isArray(json.tests) ? json.tests : []
        };
        setExtras(normalized);
        writeCache(cacheKey, normalized);
      } catch {
        // Ignore transient extras errors
      } finally {
        setExtrasLoading(false);
      }
    },
    [batchId, sessionId, userId]
  );

  // Reset on batch switch
  useEffect(() => {
    setActiveTab('content');
    setBreadcrumbs([{ id: '-1', title: batch.title }]);
    setFolderItems([]);
    setFolderError(null);
    setExtras({ live: [], recent: [], tests: [] });
    setFsLectures([]);
    setFsHasMore(false);
    setSearchQuery('');
    void loadFirestoreLectures();
  }, [batchId, batch.title, loadFirestoreLectures]);

  // Fetch folder contents when folder changes
  useEffect(() => {
    void loadFolderContents(currentFolderId);
  }, [currentFolderId, loadFolderContents]);

  // Lazy-fetch Live/Test extras when switching to those tabs
  useEffect(() => {
    if (activeTab === 'live' || activeTab === 'test') {
      void loadCourseExtras();
    }
  }, [activeTab, loadCourseExtras]);

  // Combined refresh (respects 1m cooldown for Firestore)
  const handleRefreshAll = useCallback(async () => {
    const remainingMs = getRefreshCooldownRemainingMs(`lectures_${batchId}`);
    const folderPromise = loadFolderContents(currentFolderId, { forceRefresh: true });
    const extrasPromise =
      activeTab === 'live' || activeTab === 'test'
        ? loadCourseExtras({ forceRefresh: true })
        : Promise.resolve();

    if (remainingMs > 0) {
      await Promise.all([folderPromise, extrasPromise]);
      setRefreshNotice('Content refreshed.');
      setTimeout(() => setRefreshNotice(null), 1800);
      return;
    }

    await Promise.all([
      folderPromise,
      extrasPromise,
      loadFirestoreLectures({ forceRefresh: true })
    ]);
    setRefreshNotice('Content refreshed.');
    setTimeout(() => setRefreshNotice(null), 1800);
  }, [batchId, currentFolderId, activeTab, loadFolderContents, loadCourseExtras, loadFirestoreLectures]);

  const handleLoadMoreFs = async () => {
    if (fsLoadingMore || !fsHasMore) return;
    setFsLoadingMore(true);
    setFsLoadMoreError(null);
    try {
      const res = await fetchBatchLectures(batchId, { loadMore: true });
      setFsLectures(res.lectures);
      setFsHasMore(res.hasMore);
    } catch (err: unknown) {
      setFsLoadMoreError(formatFirestoreError(err));
    } finally {
      setFsLoadingMore(false);
    }
  };

  const { pullDistance, isPullRefreshing } = usePullToRefresh({
    onRefresh: handleRefreshAll,
    disabled: folderLoading || extrasLoading || fsLoadingMore
  });

  const handleBackClick = () => {
    if (activeTab === 'content' && breadcrumbs.length > 1) {
      setBreadcrumbs((prev) => prev.slice(0, -1));
      setSearchQuery('');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      onBackToHome();
    }
  };

  const handleShare = async () => {
    const shareUrl = `${window.location.origin}${window.location.pathname}?id=${encodeURIComponent(batchId)}`;
    const shareData = {
      title: batch.title,
      text: `Check out ${batch.title} on Rojgar With Ankit`,
      url: shareUrl
    };
    try {
      if (navigator.share) {
        await navigator.share(shareData);
        return;
      }
    } catch {
      // User canceled share or unsupported
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedShare(true);
      setTimeout(() => setCopiedShare(false), 2000);
    } catch {}
  };

  const handleOpenFolder = (item: ContentItem) => {
    setBreadcrumbs((prev) => [...prev, { id: String(item.id), title: getItemTitle(item) }]);
    setSearchQuery('');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Device-side filtering of current folder items
  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return folderItems;
    return folderItems.filter((item) => {
      const title = getItemTitle(item).toLowerCase();
      const teacher = String(item.teacherName || '').toLowerCase();
      return title.includes(q) || teacher.includes(q);
    });
  }, [folderItems, searchQuery]);

  const folderList = useMemo(
    () => filteredItems.filter((item) => getItemType(item) === 'FOLDER'),
    [filteredItems]
  );

  const videoList = useMemo(
    () =>
      filteredItems
        .filter((item) => getItemType(item) === 'VIDEO')
        .map((item) => ({ ...item, course_id: item.course_id || batchId })),
    [filteredItems, batchId]
  );

  const pdfList = useMemo(
    () => filteredItems.filter((item) => getItemType(item) === 'PDF'),
    [filteredItems]
  );

  // Firestore lectures mapped into ContentItem for seamless visual consistency
  const filteredFsItems: ContentItem[] = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return fsLectures
      .filter((lec) => {
        if (!q) return true;
        return (
          lec.title.toLowerCase().includes(q) ||
          (lec.subject || '').toLowerCase().includes(q)
        );
      })
      .map((lec) => ({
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
      }));
  }, [fsLectures, searchQuery, batchId]);

  const renderVideoCard = (item: ContentItem, playlist: ContentItem[]) => {
    const title = getItemTitle(item);
    const pdfInfo = getPrimaryPdf(item);
    const durationStr = formatDuration(item.duration, item.duration_in_secs);
    const dateStr = formatDateTime(item.event_date || item.date_and_time);
    const isLocked = Boolean(item.locked);

    return (
      <article
        key={item.id}
        onClick={() => onPlayVideo({ ...item, course_id: item.course_id || batchId }, playlist)}
        className="row-card rounded-2xl p-3.5 sm:p-4 cursor-pointer"
      >
        <div className="flex items-start gap-3 sm:gap-3.5 min-w-0">
          <VideoThumbnail
            src={item.thumbnail}
            alt={title}
            duration={durationStr}
            locked={isLocked}
          />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm sm:text-[15px] font-semibold text-white line-clamp-2 leading-snug">
              {title}
            </h3>
            <div className="flex items-center gap-1.5 text-xs text-zinc-400 mt-1.5">
              <Calendar className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
              <span className="truncate">
                {item.teacherName ? `${item.teacherName} • ${dateStr}` : dateStr}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 mt-3">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPlayVideo({ ...item, course_id: item.course_id || batchId }, playlist);
            }}
            className="btn-click-effect px-4 py-2 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] text-xs font-bold inline-flex items-center gap-1.5"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            <span>Watch</span>
          </button>

          {pdfInfo && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenPdf(pdfInfo.url, `${pdfInfo.title} - Notes`);
              }}
              className="btn-click-effect px-4 py-2 rounded-xl bg-[#141720] hover:bg-[#1c202c] border border-white/10 text-blue-300 text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <FileText className="w-3.5 h-3.5" />
              <span>Notes</span>
            </button>
          )}
        </div>
      </article>
    );
  };

  const renderTestCard = (test: CourseTestItem) => (
    <div key={test.id} className="row-card rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3">
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <div className="w-11 h-11 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center shrink-0 text-blue-400">
          <Award className="w-5 h-5" />
        </div>
        <div className="min-w-0">
          <h4 className="text-sm font-semibold text-white line-clamp-2 leading-snug">
            {test.title}
          </h4>
          <p className="text-xs text-zinc-400 mt-0.5">
            {[
              test.questions > 0 ? `${test.questions} Qs` : '',
              test.marks > 0 ? `${test.marks} Marks` : '',
              test.durationMins > 0 ? `${test.durationMins} mins` : ''
            ]
              .filter(Boolean)
              .join(' • ') || 'Practice Test'}
          </p>
        </div>
      </div>
      <ChevronRight className="w-5 h-5 text-zinc-500 shrink-0" />
    </div>
  );

  const headerTitle =
    activeTab === 'content' && breadcrumbs.length > 1
      ? breadcrumbs[breadcrumbs.length - 1].title
      : batch.title;

  const isLoadingContent = folderLoading && folderItems.length === 0;
  const hasContentItems =
    folderList.length > 0 ||
    videoList.length > 0 ||
    pdfList.length > 0 ||
    (isAtRoot && filteredFsItems.length > 0);

  return (
    <div className="w-full max-w-full overflow-x-clip min-h-screen bg-[#06070a]">
      {/* Sticky Top Header (exact original layout: Back | Title | Share | Refresh) */}
      <header className="sticky top-0 z-40 w-full nav-glass">
        <div className="max-w-4xl mx-auto px-3 sm:px-4 h-14 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={handleBackClick}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-200 hover:text-white hover:bg-white/[0.06] transition-colors shrink-0"
              aria-label="Back"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <h1 className="text-sm sm:text-base font-semibold text-white truncate">
              {headerTitle}
            </h1>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => void handleShare()}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors"
              title={copiedShare ? 'Link copied!' : 'Share batch'}
              aria-label="Share"
            >
              {copiedShare ? (
                <Check className="w-4 h-4 text-emerald-400" />
              ) : (
                <Share2 className="w-4 h-4" />
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleRefreshAll()}
              disabled={folderLoading || extrasLoading || isPullRefreshing}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/[0.06] disabled:opacity-50 transition-colors"
              title="Refresh"
              aria-label="Refresh"
            >
              <RefreshCw
                className={`w-4 h-4 ${
                  folderLoading || extrasLoading || isPullRefreshing ? 'animate-spin' : ''
                }`}
              />
            </button>
          </div>
        </div>
      </header>

      {/* Pull-to-refresh indicator */}
      {(pullDistance > 0 || isPullRefreshing) && (
        <div
          className="flex items-center justify-center text-xs text-blue-400 font-medium transition-all overflow-hidden"
          style={{ height: isPullRefreshing ? 40 : Math.min(pullDistance, 52) }}
        >
          <RefreshCw className={`w-3.5 h-3.5 mr-2 ${isPullRefreshing ? 'animate-spin' : ''}`} />
          <span>{isPullRefreshing ? 'Refreshing...' : 'Release to refresh'}</span>
        </div>
      )}

      <div className="max-w-4xl mx-auto px-3 sm:px-4 pt-3.5 pb-24 w-full min-w-0">
        {refreshNotice && (
          <div className="mb-3 px-3.5 py-2 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-300 text-xs flex items-center gap-2">
            <Clock className="w-3.5 h-3.5 shrink-0" />
            <span>{refreshNotice}</span>
          </div>
        )}

        {/* 3-Tab Segmented Switcher (Live | Content | Test) — shown at root just like original */}
        {isAtRoot && (
          <div className="grid grid-cols-3 gap-1 p-1 mb-4 rounded-2xl bg-[#0d0f15] border border-white/[0.07]">
            <button
              type="button"
              onClick={() => setActiveTab('live')}
              className={`py-2.5 px-2 rounded-xl text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                activeTab === 'live'
                  ? 'bg-[#171a24] text-white border border-white/[0.08]'
                  : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
              }`}
            >
              <Radio className="w-4 h-4 text-rose-500" />
              <span>Live</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('content')}
              className={`py-2.5 px-2 rounded-xl text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                activeTab === 'content'
                  ? 'bg-[#171a24] text-white border border-white/[0.08]'
                  : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
              }`}
            >
              <Folder className="w-4 h-4 text-amber-400" />
              <span>Content</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('test')}
              className={`py-2.5 px-2 rounded-xl text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                activeTab === 'test'
                  ? 'bg-[#171a24] text-white border border-white/[0.08]'
                  : 'text-zinc-400 hover:text-zinc-200 border border-transparent'
              }`}
            >
              <Award className="w-4 h-4 text-blue-400" />
              <span>Test</span>
            </button>
          </div>
        )}

        {/* CONTENT TAB */}
        {activeTab === 'content' && (
          <div className="space-y-5">
            {/* Search input matching original placeholder */}
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-zinc-500">
                <Search className="w-4 h-4" />
              </div>
              <input
                type="text"
                placeholder="Search lectures, folders or notes..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-[#0d0f15] border border-white/[0.08] text-white text-xs sm:text-sm rounded-xl pl-10 pr-9 py-3 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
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

            {/* Loading skeletons */}
            {isLoadingContent && (
              <div className="space-y-3">
                {[1, 2, 3, 4, 5].map((n) => (
                  <div
                    key={n}
                    className="h-[74px] rounded-2xl bg-[#0d0f15] border border-white/[0.05] skel"
                  />
                ))}
              </div>
            )}

            {/* Folders Section */}
            {!isLoadingContent && folderList.length > 0 && (
              <section>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <Folder className="w-4 h-4 text-amber-400" />
                  <h2 className="text-sm font-semibold text-amber-400">
                    Folders ({folderList.length})
                  </h2>
                </div>

                <div className="space-y-2.5">
                  {folderList.map((item) => {
                    const title = getItemTitle(item);
                    const videosCount = Number(item.videos_count || 0);
                    const filesCount = Number(item.files_count || 0);
                    const subtitle =
                      [
                        videosCount > 0 ? `${videosCount} Video${videosCount === 1 ? '' : 's'}` : '',
                        filesCount > 0 ? `${filesCount} PDF${filesCount === 1 ? '' : 's'}` : ''
                      ]
                        .filter(Boolean)
                        .join(' • ') || 'Open Folder';

                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => handleOpenFolder(item)}
                        className="row-card w-full text-left rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3"
                      >
                        <div className="flex items-center gap-3.5 min-w-0 flex-1">
                          <div className="w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center shrink-0 text-amber-400">
                            <Folder className="w-5 h-5" />
                          </div>
                          <div className="min-w-0">
                            <h3 className="text-sm sm:text-[15px] font-semibold text-white line-clamp-2 leading-snug">
                              {title}
                            </h3>
                            <p className="text-xs text-zinc-400 mt-0.5">{subtitle}</p>
                          </div>
                        </div>
                        <ChevronRight className="w-5 h-5 text-zinc-500 shrink-0" />
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Videos Section */}
            {!isLoadingContent && videoList.length > 0 && (
              <section>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <Play className="w-4 h-4 text-blue-400" />
                  <h2 className="text-sm font-semibold text-white">
                    Videos ({videoList.length})
                  </h2>
                </div>

                <div className="space-y-3">
                  {videoList.map((item) => renderVideoCard(item, videoList))}
                </div>
              </section>
            )}

            {/* Standalone PDFs / Notes Section */}
            {!isLoadingContent && pdfList.length > 0 && (
              <section>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <FileText className="w-4 h-4 text-amber-400" />
                  <h2 className="text-sm font-semibold text-white">
                    Notes &amp; PDFs ({pdfList.length})
                  </h2>
                </div>

                <div className="space-y-2.5">
                  {pdfList.map((item) => {
                    const title = getItemTitle(item);
                    const pdf = getPrimaryPdf(item);
                    return (
                      <div
                        key={item.id}
                        onClick={() => pdf && onOpenPdf(pdf.url, pdf.title)}
                        className="row-card rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3 cursor-pointer"
                      >
                        <div className="flex items-center gap-3.5 min-w-0 flex-1">
                          <div className="w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center shrink-0 text-amber-400">
                            <FileText className="w-5 h-5" />
                          </div>
                          <div className="min-w-0">
                            <h3 className="text-sm font-semibold text-white line-clamp-2 leading-snug">
                              {title}
                            </h3>
                            <p className="text-xs text-zinc-400 mt-0.5">
                              {formatDateTime(item.event_date)}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (pdf) onOpenPdf(pdf.url, pdf.title);
                          }}
                          className="btn-click-effect px-3.5 py-2 rounded-xl bg-[#141720] hover:bg-[#1c202c] border border-white/10 text-blue-300 text-xs font-semibold inline-flex items-center gap-1.5 shrink-0"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>Notes</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Firestore Added Lectures (seamlessly uses exact same Video card style) */}
            {isAtRoot && filteredFsItems.length > 0 && (
              <section>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <Play className="w-4 h-4 text-blue-400" />
                  <h2 className="text-sm font-semibold text-white">
                    Lectures ({filteredFsItems.length})
                  </h2>
                </div>

                <div className="space-y-3">
                  {filteredFsItems.map((item) => renderVideoCard(item, filteredFsItems))}
                </div>

                {fsHasMore && (
                  <div className="flex flex-col items-center gap-2 pt-3">
                    {fsLoadMoreError && (
                      <p className="text-xs text-rose-400 text-center">{fsLoadMoreError}</p>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleLoadMoreFs()}
                      disabled={fsLoadingMore}
                      className="btn-click-effect px-6 py-2.5 rounded-xl bg-[#12151f] hover:bg-[#1a1f2e] border border-white/10 text-white text-xs font-bold inline-flex items-center gap-2 disabled:opacity-60"
                    >
                      {fsLoadingMore ? (
                        <RefreshCw className="w-4 h-4 animate-spin" />
                      ) : (
                        <ChevronDown className="w-4 h-4" />
                      )}
                      <span>{fsLoadingMore ? 'Loading more...' : 'Load more'}</span>
                    </button>
                  </div>
                )}
              </section>
            )}

            {/* Error State */}
            {!isLoadingContent && folderError && !hasContentItems && (
              <div className="flex flex-col items-center justify-center py-14 text-center row-card rounded-2xl p-6">
                <AlertTriangle className="w-8 h-8 text-rose-400 mb-3" />
                <h3 className="text-white font-semibold text-base mb-1">Could Not Load Content</h3>
                <p className="text-zinc-400 text-xs max-w-sm mb-4">{folderError}</p>
                <button
                  type="button"
                  onClick={() => void handleRefreshAll()}
                  className="btn-click-effect px-5 py-2.5 rounded-xl bg-white text-[#07080c] text-xs font-bold inline-flex items-center gap-2"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Retry
                </button>
              </div>
            )}

            {/* Empty / No Match State */}
            {!isLoadingContent && !fsLoading && !folderError && !hasContentItems && (
              <div className="flex flex-col items-center justify-center py-14 text-center row-card rounded-2xl p-6">
                <Folder className="w-8 h-8 text-zinc-500 mb-3" />
                <h3 className="text-white font-semibold text-base mb-1">
                  {searchQuery ? 'No Matching Results' : 'No Lectures Found'}
                </h3>
                <p className="text-zinc-400 text-xs max-w-sm mb-4">
                  {searchQuery
                    ? `No lectures, folders or notes match "${searchQuery}".`
                    : 'Nothing added in this folder yet.'}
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
                    onClick={() => void handleRefreshAll()}
                    className="btn-click-effect px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-200 border border-white/10 text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Refresh
                  </button>
                )}
              </div>
            )}

            {/* Useful Links (at root, matching original screenshot) */}
            {isAtRoot && !searchQuery && (
              <section className="pt-1">
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <ExternalLink className="w-4 h-4 text-blue-400" />
                  <h2 className="text-sm font-semibold text-blue-400">Useful Links</h2>
                </div>

                <a
                  href={TELEGRAM_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="row-card w-full rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-3.5 min-w-0 flex-1">
                    <div className="w-11 h-11 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center shrink-0 text-emerald-400">
                      <Send className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="text-sm sm:text-[15px] font-semibold text-white">
                        Telegram Channel
                      </h3>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Daily class PDFs &amp; batch updates
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-5 h-5 text-zinc-500 shrink-0" />
                </a>
              </section>
            )}
          </div>
        )}

        {/* LIVE TAB */}
        {activeTab === 'live' && (
          <div className="space-y-5">
            {extrasLoading && extras.live.length === 0 && extras.recent.length === 0 && (
              <div className="space-y-3">
                {[1, 2, 3].map((n) => (
                  <div
                    key={n}
                    className="h-28 rounded-2xl bg-[#0d0f15] border border-white/[0.05] skel"
                  />
                ))}
              </div>
            )}

            {extras.live.length > 0 && (
              <section>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <Radio className="w-4 h-4 text-rose-500" />
                  <h2 className="text-sm font-semibold text-white">
                    Live Now ({extras.live.length})
                  </h2>
                </div>
                <div className="space-y-3">
                  {extras.live.map((item) => renderVideoCard(item, extras.live))}
                </div>
              </section>
            )}

            {extras.recent.length > 0 && (
              <section>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <Play className="w-4 h-4 text-blue-400" />
                  <h2 className="text-sm font-semibold text-white">
                    Recent Classes ({extras.recent.length})
                  </h2>
                </div>
                <div className="space-y-3">
                  {extras.recent.map((item) => renderVideoCard(item, extras.recent))}
                </div>
              </section>
            )}

            {!extrasLoading && extras.live.length === 0 && extras.recent.length === 0 && (
              <div className="flex flex-col items-center justify-center py-14 text-center row-card rounded-2xl p-6">
                <Radio className="w-8 h-8 text-zinc-500 mb-3" />
                <h3 className="text-white font-semibold text-base mb-1">No Live Classes Right Now</h3>
                <p className="text-zinc-400 text-xs max-w-sm">
                  Switch to Content tab to watch all recorded lectures.
                </p>
              </div>
            )}
          </div>
        )}

        {/* TEST TAB */}
        {activeTab === 'test' && (
          <div className="space-y-3">
            {extrasLoading && extras.tests.length === 0 && (
              <div className="space-y-3">
                {[1, 2, 3].map((n) => (
                  <div
                    key={n}
                    className="h-[74px] rounded-2xl bg-[#0d0f15] border border-white/[0.05] skel"
                  />
                ))}
              </div>
            )}

            {extras.tests.length > 0 && (
              <section>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <Award className="w-4 h-4 text-blue-400" />
                  <h2 className="text-sm font-semibold text-white">
                    Tests ({extras.tests.length})
                  </h2>
                </div>
                <div className="space-y-2.5">
                  {extras.tests.map(renderTestCard)}
                </div>
              </section>
            )}

            {!extrasLoading && extras.tests.length === 0 && (
              <div className="flex flex-col items-center justify-center py-14 text-center row-card rounded-2xl p-6">
                <Award className="w-8 h-8 text-zinc-500 mb-3" />
                <h3 className="text-white font-semibold text-base mb-1">No Tests Available</h3>
                <p className="text-zinc-400 text-xs max-w-sm">
                  No tests have been added for this batch yet.
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
