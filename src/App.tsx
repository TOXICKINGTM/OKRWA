/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Search,
  X,
  BookOpen,
  RefreshCw,
  AlertTriangle,
  Database,
  Clock,
  CheckCircle
} from 'lucide-react';
import { Navbar } from './components/Navbar.tsx';
import { BatchCard } from './components/BatchCard.tsx';
import { CourseView } from './components/CourseView.tsx';
import { VideoPlayerModal } from './components/VideoPlayerModal.tsx';
import { PdfViewerModal } from './components/PdfViewerModal.tsx';
import { TelegramModal } from './components/TelegramModal.tsx';
import { AboutModal } from './components/AboutModal.tsx';
import { LoginModal } from './components/LoginModal.tsx';
import {
  fetchBatchIndex,
  formatFirestoreError,
  getRefreshCooldownRemainingMs,
  importExistingDataIfEmpty
} from './lib/firestoreData.ts';
import { usePullToRefresh } from './hooks/usePullToRefresh.ts';
import type { Batch, ContentItem, FirestoreBatchIndexItem, UserSession } from './types.ts';

const ENROLLED_STORAGE_KEY = 'rwa_enrolled';
const SESSION_STORAGE_KEY = 'rwa_session';

function mergeUniqueStrings(...groups: Array<string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const grp of groups) {
    if (!Array.isArray(grp)) continue;
    for (const raw of grp) {
      const val = String(raw || '').trim();
      if (!val || seen.has(val)) continue;
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function indexItemToBatch(item: FirestoreBatchIndexItem): Batch {
  return {
    id: item.id,
    title: item.name,
    thumbnail: item.thumbnail,
    category: item.category || 'General',
    isFree: Boolean(item.isFree),
    tag: item.isFree ? 'FREE' : undefined
  };
}

export default function App() {
  // Strictly Firestore-backed batch catalog (loaded from 1 doc: meta/batchIndex)
  const [batches, setBatches] = useState<Batch[]>([]);
  const [loadingBatches, setLoadingBatches] = useState<boolean>(true);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [indexExists, setIndexExists] = useState<boolean>(true);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);

  // One-time empty-DB import state
  const [importing, setImporting] = useState(false);
  const [importFeedback, setImportFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  // Tabs: 'new' (all batches) or 'wishlist' (saved batches on device)
  const [currentTab, setCurrentTab] = useState<'new' | 'wishlist'>('new');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Saved batch IDs (stored locally on device)
  const [enrolledIds, setEnrolledIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(ENROLLED_STORAGE_KEY);
      return saved ? mergeUniqueStrings(JSON.parse(saved).map(String)) : [];
    } catch {
      return [];
    }
  });

  // Active user session (existing login flow preserved)
  const [session, setSession] = useState<UserSession | null>(() => {
    try {
      const saved = localStorage.getItem(SESSION_STORAGE_KEY);
      return saved ? (JSON.parse(saved) as UserSession) : null;
    } catch {
      return null;
    }
  });

  // Navigation / Modal states
  const [activeBatch, setActiveBatch] = useState<Batch | null>(null);
  const [activeVideo, setActiveVideo] = useState<{
    item: ContentItem;
    playlist: ContentItem[];
  } | null>(null);
  const [activePdf, setActivePdf] = useState<{ url: string; title: string } | null>(null);
  const [showTelegramModal, setShowTelegramModal] = useState<boolean>(false);
  const [showAboutModal, setShowAboutModal] = useState<boolean>(false);
  const [showLoginModal, setShowLoginModal] = useState<boolean>(false);

  const persistEnrolledLocal = (ids: string[]) => {
    try {
      localStorage.setItem(ENROLLED_STORAGE_KEY, JSON.stringify(ids));
    } catch {}
  };

  // Load meta/batchIndex (1 Firestore read, cached for 1 hour)
  const loadBatchIndex = useCallback(async (options: { forceRefresh?: boolean } = {}) => {
    const { forceRefresh = false } = options;

    if (forceRefresh) {
      const remainingMs = getRefreshCooldownRemainingMs('batchIndex');
      if (remainingMs > 0) {
        const secs = Math.ceil(remainingMs / 1000);
        setRefreshNotice(`Please wait ${secs}s before refreshing again.`);
        setTimeout(() => setRefreshNotice(null), 2500);
        return;
      }
    }

    setLoadingBatches(true);
    setBatchError(null);

    try {
      const result = await fetchBatchIndex({ forceRefresh });
      setIndexExists(result.exists);
      setBatches(result.items.map(indexItemToBatch));

      if (result.cooldownRemainingMs > 0) {
        const secs = Math.ceil(result.cooldownRemainingMs / 1000);
        setRefreshNotice(`Please wait ${secs}s before refreshing again.`);
        setTimeout(() => setRefreshNotice(null), 2500);
      } else if (forceRefresh && !result.fromCache) {
        setRefreshNotice('Batches updated.');
        setTimeout(() => setRefreshNotice(null), 2000);
      }
    } catch (err: unknown) {
      setBatchError(formatFirestoreError(err));
    } finally {
      setLoadingBatches(false);
    }
  }, []);

  // Validate saved login session and load batchIndex once logged in
  useEffect(() => {
    if (!session?.sessionId) return;
    let cancelled = false;

    async function verifySession() {
      try {
        const sessRes = await fetch(
          `/api/auth/session?session_id=${encodeURIComponent(session!.sessionId)}`,
          {
            cache: 'no-store',
            headers: { 'X-Session-Id': session!.sessionId }
          }
        );
        if (!cancelled && sessRes.ok) {
          const sessData = (await sessRes.json()) as {
            session?: UserSession;
            enrolledIds?: string[];
          };
          if (sessData.session) {
            setSession(sessData.session);
            try {
              localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sessData.session));
            } catch {}
          }
          if (Array.isArray(sessData.enrolledIds) && sessData.enrolledIds.length > 0) {
            setEnrolledIds((prev) => {
              const merged = mergeUniqueStrings(prev, sessData.enrolledIds);
              persistEnrolledLocal(merged);
              return merged;
            });
          }
        } else if (!cancelled && sessRes.status === 401) {
          setSession(null);
          try {
            localStorage.removeItem(SESSION_STORAGE_KEY);
          } catch {}
        }
      } catch {
        // Keep existing local session on transient network failure
      }
    }

    void verifySession();
    void loadBatchIndex();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.sessionId, loadBatchIndex]);

  // Pull-to-refresh on home view (respects 1-minute cooldown)
  const { pullDistance, isPullRefreshing } = usePullToRefresh({
    onRefresh: () => loadBatchIndex({ forceRefresh: true }),
    disabled: Boolean(activeBatch) || !session || loadingBatches
  });

  // Sync URL ?id= param with active batch
  useEffect(() => {
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      const idParam = params.get('id') || params.get('courseId');
      if (idParam && batches.length > 0) {
        const found = batches.find((b) => String(b.id) === String(idParam));
        if (found) setActiveBatch(found);
      } else if (!idParam) {
        setActiveBatch(null);
      }
    };
    syncFromUrl();
    window.addEventListener('popstate', syncFromUrl);
    return () => window.removeEventListener('popstate', syncFromUrl);
  }, [batches]);

  const handleToggleEnroll = (batchId: string | number) => {
    const idStr = String(batchId);
    setEnrolledIds((prev) => {
      const next = prev.includes(idStr) ? prev.filter((id) => id !== idStr) : [...prev, idStr];
      persistEnrolledLocal(next);
      return next;
    });
  };

  const handleLoginSuccess = (payload: {
    session: UserSession;
    enrolledIds: string[];
    unlockedIds?: string[];
    syncedBatches: Batch[];
    catalogBatches?: Batch[];
  }) => {
    setSession(payload.session);
    try {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(payload.session));
    } catch {}

    const incomingIds = mergeUniqueStrings(payload.enrolledIds, payload.unlockedIds);
    if (incomingIds.length > 0) {
      setEnrolledIds((prev) => {
        const merged = mergeUniqueStrings(prev, incomingIds);
        persistEnrolledLocal(merged);
        return merged;
      });
    }
  };

  const handleSyncNow = async () => {
    await loadBatchIndex({ forceRefresh: true });
  };

  const handleLogout = async () => {
    if (session?.sessionId) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Session-Id': session.sessionId
          },
          body: JSON.stringify({ sessionId: session.sessionId })
        });
      } catch {}
    }
    setSession(null);
    setShowLoginModal(false);
    setActiveBatch(null);
    try {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {}
  };

  const handleImportExistingData = async () => {
    if (importing) return;
    setImporting(true);
    setImportFeedback(null);
    try {
      const res = await importExistingDataIfEmpty();
      setImportFeedback({
        type: res.imported ? 'success' : 'info',
        message: res.message
      });
      await loadBatchIndex();
    } catch (err: unknown) {
      setImportFeedback({
        type: 'error',
        message: formatFirestoreError(err)
      });
    } finally {
      setImporting(false);
    }
  };

  const handleOpenBatch = (batch: Batch) => {
    setActiveBatch(batch);
    const url = new URL(window.location.href);
    url.searchParams.set('id', String(batch.id));
    window.history.pushState({}, '', url.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleBackToHome = () => {
    setActiveBatch(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('id');
    url.searchParams.delete('courseId');
    window.history.pushState({}, '', url.toString());
  };

  // Device-side category extraction
  const categories = useMemo(() => {
    const seen = new Set<string>(['all', 'free courses']);
    const list: string[] = [];
    for (const b of batches) {
      const cat = String(b.category || '').trim();
      const lower = cat.toLowerCase();
      if (!cat || seen.has(lower)) continue;
      seen.add(lower);
      list.push(cat);
    }
    return ['All', 'Free Courses', ...list];
  }, [batches]);

  // Device-side search and category filter (0 Firestore reads)
  const filteredBatches = useMemo(() => {
    let list = batches;

    if (currentTab === 'wishlist') {
      list = list.filter((b) => enrolledIds.includes(String(b.id)));
    }

    if (selectedCategory !== 'All') {
      const cat = selectedCategory.toLowerCase().trim();
      list = list.filter((b) => {
        if (cat === 'free courses') return Boolean(b.isFree);
        return (b.category || '').toLowerCase() === cat || b.title.toLowerCase().includes(cat);
      });
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        (b) =>
          b.title.toLowerCase().includes(q) ||
          String(b.id).toLowerCase().includes(q) ||
          (b.category && b.category.toLowerCase().includes(q))
      );
    }

    return list;
  }, [batches, currentTab, selectedCategory, searchQuery, enrolledIds]);

  // Video playlist handlers
  const handlePlayVideo = (videoItem: ContentItem, playlist: ContentItem[]) => {
    setActiveVideo({ item: videoItem, playlist });
  };

  const currentVideoIndex = activeVideo
    ? activeVideo.playlist.findIndex((v) => v.id === activeVideo.item.id)
    : -1;
  const hasNextVideo =
    currentVideoIndex >= 0 && currentVideoIndex < (activeVideo?.playlist.length || 0) - 1;
  const hasPrevVideo = currentVideoIndex > 0;

  const handleNextVideo = () => {
    if (activeVideo && hasNextVideo) {
      setActiveVideo({
        item: activeVideo.playlist[currentVideoIndex + 1],
        playlist: activeVideo.playlist
      });
    }
  };

  const handlePrevVideo = () => {
    if (activeVideo && hasPrevVideo) {
      setActiveVideo({
        item: activeVideo.playlist[currentVideoIndex - 1],
        playlist: activeVideo.playlist
      });
    }
  };

  if (!session) {
    return (
      <div className="min-h-screen w-full bg-[#06070a] text-zinc-100">
        <LoginModal
          isOpen={true}
          required={true}
          onClose={() => {}}
          session={null}
          enrolledCount={enrolledIds.length}
          localEnrolledIds={enrolledIds}
          localBatches={batches}
          onLoginSuccess={handleLoginSuccess}
          onSyncNow={handleSyncNow}
          onLogout={handleLogout}
        />
      </div>
    );
  }

  return (
    <div className="min-h-screen w-full max-w-full overflow-x-clip flex flex-col font-sans page-bg text-zinc-100">
      {/* Top Navbar (home view only; CourseView renders its own batch header) */}
      {!activeBatch && (
        <Navbar
          currentTab={currentTab}
          onSelectTab={(tab) => {
            setCurrentTab(tab);
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          enrolledCount={enrolledIds.length}
          totalBatchCount={batches.length}
          onGoHome={handleBackToHome}
          isInsideCourse={false}
          session={session}
          onOpenLoginModal={() => setShowLoginModal(true)}
        />
      )}

      {/* Pull-to-refresh indicator on Home */}
      {!activeBatch && (pullDistance > 0 || isPullRefreshing) && (
        <div
          className="flex items-center justify-center text-xs text-blue-400 font-medium transition-all overflow-hidden"
          style={{ height: isPullRefreshing ? 40 : Math.min(pullDistance, 52) }}
        >
          <RefreshCw className={`w-3.5 h-3.5 mr-2 ${isPullRefreshing ? 'animate-spin' : ''}`} />
          <span>{isPullRefreshing ? 'Refreshing batches...' : 'Release to refresh'}</span>
        </div>
      )}

      {/* Main Content Area */}
      <main
        className={
          activeBatch
            ? 'flex-1 w-full min-w-0 relative z-10 pb-16'
            : 'flex-1 w-full min-w-0 max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 pt-4 sm:pt-6 relative z-10 pb-16'
        }
      >
        {activeBatch ? (
          <CourseView
            batch={activeBatch}
            userId={session?.userId}
            sessionId={session?.sessionId}
            onBackToHome={handleBackToHome}
            onOpenLogin={() => setShowLoginModal(true)}
            onPlayVideo={handlePlayVideo}
            onOpenPdf={(url, title) => setActivePdf({ url, title })}
          />
        ) : (
          <div className="w-full min-w-0">
            {refreshNotice && (
              <div className="mb-3 px-3.5 py-2 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-300 text-xs flex items-center gap-2">
                <Clock className="w-3.5 h-3.5 shrink-0" />
                <span>{refreshNotice}</span>
              </div>
            )}

            {/* Search Bar + Manual Refresh Button */}
            <div className="flex items-center gap-2 w-full mb-4">
              <div className="relative flex-1 min-w-0 group">
                <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none text-zinc-500 group-focus-within:text-zinc-300 transition-colors">
                  <Search className="w-4 h-4" />
                </div>
                <input
                  type="text"
                  placeholder="Search batches..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full bg-[#101218] border border-white/[0.08] text-white text-sm rounded-2xl pl-11 pr-10 py-3.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25 focus:bg-[#141720] transition-colors"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-zinc-500 hover:text-white"
                    aria-label="Clear search"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => void loadBatchIndex({ forceRefresh: true })}
                disabled={loadingBatches || isPullRefreshing}
                className="h-[50px] w-[50px] shrink-0 rounded-2xl bg-[#101218] hover:bg-[#161a24] border border-white/[0.08] flex items-center justify-center text-zinc-300 hover:text-white disabled:opacity-50 transition-colors"
                title="Refresh batches (1 min cooldown)"
                aria-label="Refresh batches"
              >
                <RefreshCw
                  className={`w-4 h-4 ${loadingBatches || isPullRefreshing ? 'animate-spin' : ''}`}
                />
              </button>
            </div>

            {/* Category Filter Strip (device-side) */}
            {batches.length > 0 && (
              <div className="flex items-center md:flex-wrap gap-2 overflow-x-auto hide-scroll pb-1 mb-5 w-full max-w-full">
                {categories.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setSelectedCategory(cat)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                      selectedCategory === cat
                        ? 'bg-white text-[#07080c] font-semibold'
                        : 'bg-[#101218] text-zinc-400 border border-white/[0.06] hover:text-white'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            )}

            {/* Error State */}
            {batchError && !loadingBatches && (
              <div className="flex flex-col items-center justify-center py-16 text-center bg-[#0d0f15] rounded-[20px] border border-rose-500/20 p-6">
                <AlertTriangle className="w-9 h-9 text-rose-400 mb-3" />
                <h3 className="text-lg font-semibold text-white mb-1.5">Failed to Load Batches</h3>
                <p className="text-zinc-400 text-xs sm:text-sm max-w-md mb-5">{batchError}</p>
                <button
                  type="button"
                  onClick={() => void loadBatchIndex({ forceRefresh: true })}
                  className="px-5 py-2.5 rounded-xl bg-white text-[#07080c] text-xs font-bold inline-flex items-center gap-2"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Retry
                </button>
              </div>
            )}

            {/* Loading Skeletons */}
            {loadingBatches && (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5 w-full">
                {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                  <div
                    key={n}
                    className="h-80 w-full min-w-0 rounded-[20px] bg-[#0d0f15] border border-white/[0.06] skel"
                  />
                ))}
              </div>
            )}

            {/* Batches Grid */}
            {!loadingBatches && !batchError && filteredBatches.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5 w-full">
                {filteredBatches.map((batch, index) => (
                  <BatchCard
                    key={batch.id}
                    batch={batch}
                    isEnrolled={enrolledIds.includes(String(batch.id))}
                    isUnlocked={Boolean(batch.isFree)}
                    onToggleEnroll={handleToggleEnroll}
                    onOpenBatch={handleOpenBatch}
                    index={index}
                  />
                ))}
              </div>
            )}

            {/* Empty State (with one-time Import existing data when Firestore is empty) */}
            {!loadingBatches && !batchError && filteredBatches.length === 0 && (
              <div className="flex flex-col items-center justify-center py-20 text-center bg-[#0d0f15] rounded-[20px] border border-white/[0.07] p-6">
                <div className="w-14 h-14 rounded-full bg-white/5 flex items-center justify-center mb-4 text-zinc-500">
                  {batches.length === 0 && !indexExists ? (
                    <Database className="w-7 h-7 text-blue-400" />
                  ) : (
                    <BookOpen className="w-7 h-7" />
                  )}
                </div>

                <h3 className="text-lg font-semibold text-white mb-2">
                  {batches.length === 0
                    ? 'No Batches in Firestore Yet'
                    : 'No Batches Found'}
                </h3>

                <p className="text-zinc-400 text-xs sm:text-sm max-w-md mb-5 leading-relaxed">
                  {batches.length === 0
                    ? 'Add meta/batchIndex in Firebase Console, or run the one-time import below if your Firestore database is completely empty.'
                    : currentTab === 'wishlist'
                    ? "You haven't saved any batches yet. Tap Save on any batch card to keep it here."
                    : searchQuery
                    ? `No batch matches "${searchQuery}". Try a different keyword.`
                    : 'No batches in this category.'}
                </p>

                {importFeedback && (
                  <div
                    className={`mb-4 px-4 py-2.5 rounded-xl text-xs border flex items-center gap-2 max-w-md ${
                      importFeedback.type === 'error'
                        ? 'bg-rose-500/10 text-rose-300 border-rose-500/25'
                        : importFeedback.type === 'success'
                        ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
                        : 'bg-blue-500/10 text-blue-300 border-blue-500/25'
                    }`}
                  >
                    {importFeedback.type === 'error' ? (
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                    ) : (
                      <CheckCircle className="w-4 h-4 shrink-0" />
                    )}
                    <span>{importFeedback.message}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-center gap-2.5">
                  {batches.length === 0 && !batchError && (
                    <button
                      type="button"
                      onClick={() => void handleImportExistingData()}
                      disabled={importing}
                      className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-white text-xs font-bold inline-flex items-center gap-2 transition-colors"
                    >
                      {importing ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Database className="w-3.5 h-3.5" />
                      )}
                      <span>{importing ? 'Importing...' : 'Import existing data'}</span>
                    </button>
                  )}

                  {batches.length === 0 && (
                    <button
                      type="button"
                      onClick={() => void loadBatchIndex({ forceRefresh: true })}
                      className="px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-200 border border-white/10 text-xs font-semibold inline-flex items-center gap-2"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Retry
                    </button>
                  )}

                  {batches.length > 0 && currentTab === 'wishlist' && (
                    <button
                      type="button"
                      onClick={() => setCurrentTab('new')}
                      className="px-5 py-2.5 rounded-xl bg-white text-[#07080c] text-xs font-bold transition-colors hover:bg-zinc-100"
                    >
                      Show All Batches
                    </button>
                  )}

                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="text-xs text-zinc-300 font-semibold hover:underline"
                    >
                      Clear Search
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      {/* Video Player Modal */}
      {activeVideo && activeBatch && (
        <VideoPlayerModal
          courseId={activeVideo.item.course_id || activeBatch.id}
          videoId={activeVideo.item.id}
          userId={session?.userId}
          sessionId={session?.sessionId}
          videoTitle={activeVideo.item.Title || activeVideo.item.title}
          directVideoUrl={activeVideo.item.videoUrl}
          onClose={() => setActiveVideo(null)}
          onOpenLogin={() => setShowLoginModal(true)}
          onOpenPdf={(url, title) => setActivePdf({ url, title })}
          onNextVideo={handleNextVideo}
          onPrevVideo={handlePrevVideo}
          hasNext={hasNextVideo}
          hasPrev={hasPrevVideo}
        />
      )}

      {/* PDF Viewer Modal */}
      {activePdf && (
        <PdfViewerModal
          pdfUrl={activePdf.url}
          pdfTitle={activePdf.title}
          onClose={() => setActivePdf(null)}
        />
      )}

      {/* Telegram Channel Popup Modal */}
      <TelegramModal
        isOpen={showTelegramModal}
        onClose={() => setShowTelegramModal(false)}
      />

      {/* About Modal */}
      <AboutModal
        isOpen={showAboutModal}
        onClose={() => setShowAboutModal(false)}
      />

      {/* Account / Login Modal */}
      <LoginModal
        isOpen={showLoginModal}
        onClose={() => setShowLoginModal(false)}
        session={session}
        enrolledCount={enrolledIds.length}
        localEnrolledIds={enrolledIds}
        localBatches={batches}
        onLoginSuccess={handleLoginSuccess}
        onSyncNow={handleSyncNow}
        onLogout={handleLogout}
      />

      {/* Minimal Footer */}
      <footer className="w-full border-t border-white/[0.06] bg-[#06070a] py-6 px-3 sm:px-6 lg:px-8 text-zinc-500 text-xs">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-4">
          <p>© {new Date().getFullYear()} Rojgar With Ankit</p>
          <div className="flex flex-wrap items-center justify-center sm:justify-end gap-4 sm:gap-5">
            <button
              type="button"
              onClick={() => {
                setActiveBatch(null);
                setCurrentTab('new');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="hover:text-zinc-200 transition-colors"
            >
              All Batches
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveBatch(null);
                setCurrentTab('wishlist');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="hover:text-zinc-200 transition-colors"
            >
              Enrolled
            </button>
            <button
              type="button"
              onClick={() => setShowTelegramModal(true)}
              className="hover:text-zinc-200 transition-colors"
            >
              Telegram
            </button>
            <button
              type="button"
              onClick={() => setShowAboutModal(true)}
              className="hover:text-zinc-200 transition-colors"
            >
              About
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
