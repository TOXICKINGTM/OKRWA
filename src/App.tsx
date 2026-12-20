/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo } from 'react';
import { Search, X, BookOpen } from 'lucide-react';
import { Navbar } from './components/Navbar.tsx';
import { BatchCard } from './components/BatchCard.tsx';
import { CourseView } from './components/CourseView.tsx';
import { VideoPlayerModal } from './components/VideoPlayerModal.tsx';
import { PdfViewerModal } from './components/PdfViewerModal.tsx';
import { TelegramModal } from './components/TelegramModal.tsx';
import { AboutModal } from './components/AboutModal.tsx';
import { LoginModal } from './components/LoginModal.tsx';
import type { Batch, ContentItem, RwaCategory, UserSession } from './types.ts';
import localBatchesData from './data/batches.json';

const CATALOG_CACHE_KEY = 'rwa_catalog_cache';
const ENROLLED_STORAGE_KEY = 'rwa_enrolled';
const UNPINNED_STORAGE_KEY = 'rwa_unpinned';
const SESSION_STORAGE_KEY = 'rwa_session';

function getUnpinnedLocal(): string[] {
  try {
    const raw = localStorage.getItem(UNPINNED_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as unknown[]).map(String) : [];
  } catch {
    return [];
  }
}

function saveUnpinnedLocal(ids: string[]) {
  try {
    if (ids.length === 0) {
      localStorage.removeItem(UNPINNED_STORAGE_KEY);
    } else {
      localStorage.setItem(UNPINNED_STORAGE_KEY, JSON.stringify(ids));
    }
  } catch {}
}

function mergeBatchLists(...lists: Array<Batch[] | undefined>): Batch[] {
  const map = new Map<string, Batch>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = String(item?.id || '').trim();
      if (!id) continue;
      if (!map.has(id)) {
        map.set(id, { ...item, id });
      }
    }
  }
  return Array.from(map.values());
}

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

export default function App() {
  // Batches state (seeded from local RWA catalog cache if available, then refreshed from server)
  const [batches, setBatches] = useState<Batch[]>(() => {
    try {
      const cached = localStorage.getItem(CATALOG_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as Batch[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return [];
  });
  const [rwaCategories, setRwaCategories] = useState<RwaCategory[]>(() =>
    Array.isArray((localBatchesData as { categories?: RwaCategory[] }).categories)
      ? ((localBatchesData as { categories?: RwaCategory[] }).categories || [])
      : []
  );
  const [loadingBatches, setLoadingBatches] = useState<boolean>(() => {
    try {
      const cached = localStorage.getItem(CATALOG_CACHE_KEY);
      const parsed = cached ? JSON.parse(cached) : [];
      return !(Array.isArray(parsed) && parsed.length > 0);
    } catch {
      return true;
    }
  });

  // Tabs: 'new' (all batches) or 'wishlist' (enrolled batches)
  const [currentTab, setCurrentTab] = useState<'new' | 'wishlist'>('new');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Enrolled/saved list (persisted in localStorage & synced to backend when logged in)
  const [enrolledIds, setEnrolledIds] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(ENROLLED_STORAGE_KEY);
      return saved ? mergeUniqueStrings(JSON.parse(saved).map(String)) : [];
    } catch {
      return [];
    }
  });
  const [unlockedIds, setUnlockedIds] = useState<string[]>([]);

  // Active user session (persisted with opaque sessionId only; RWA auth tokens stay server-side)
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

  const persistCatalogLocal = (list: Batch[]) => {
    if (list.length === 0) return;
    try {
      localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(list));
    } catch {}
  };

  const batchesRef = React.useRef<Batch[]>(batches);
  batchesRef.current = batches;

  const fetchAndMergeBatches = React.useCallback(
    async (activeSession?: UserSession | null, options?: { forceRefresh?: boolean }) => {
      try {
        const params = new URLSearchParams();
        if (options?.forceRefresh) params.set('refresh', '1');
        const query = params.toString() ? `?${params.toString()}` : '';
        const headers: Record<string, string> = {};
        if (activeSession?.sessionId) headers['X-Session-Id'] = activeSession.sessionId;

        const res = await fetch(`/api/batches${query}`, { cache: 'no-store', headers });
        if (res.ok) {
          const data = await res.json();
          const rawList = Array.isArray(data)
            ? data
            : [
                ...(data.new || []),
                ...(data.old || []),
                ...(data.data || []),
                ...(data.courses || [])
              ];
          const fetched = mergeBatchLists(rawList);
          const accountUserBatches = Array.isArray(data?.userBatches)
            ? mergeBatchLists(data.userBatches)
            : [];
          const accountEnrolledIds = Array.isArray(data?.enrolledIds)
            ? data.enrolledIds.map(String)
            : [];
          const unpinnedSet = new Set(getUnpinnedLocal());
          const rawUnlockedIds = Array.isArray(data?.unlockedIds)
            ? data.unlockedIds.map(String)
            : [];
          if (rawUnlockedIds.length > 0) {
            setUnlockedIds((prev) => mergeUniqueStrings(prev, rawUnlockedIds));
          }
          const serverUnlockedIds = rawUnlockedIds.filter((id: string) => !unpinnedSet.has(id));
          const combinedServerEnrolled = mergeUniqueStrings(accountEnrolledIds, serverUnlockedIds);

          if (Array.isArray(data?.categories) && data.categories.length > 0) {
            setRwaCategories(data.categories as RwaCategory[]);
          }

          if (combinedServerEnrolled.length > 0) {
            setEnrolledIds((prev) => {
              const merged = mergeUniqueStrings(prev, combinedServerEnrolled);
              persistEnrolledLocal(merged);
              return merged;
            });
          }

          if (fetched.length > 0 || accountUserBatches.length > 0) {
            const merged = mergeBatchLists(accountUserBatches, fetched);
            setBatches(merged);
            persistCatalogLocal(merged);
            return;
          }
        }
        setBatches((prev) => (prev.length > 0 ? prev : ((localBatchesData.new || []) as Batch[])));
      } catch (err) {
        console.warn('Using cached/local RWA batches data:', err);
        setBatches((prev) => (prev.length > 0 ? prev : ((localBatchesData.new || []) as Batch[])));
      } finally {
        setLoadingBatches(false);
      }
    },
    []
  );

  // Restore session & fetch full RWA catalog on mount
  useEffect(() => {
    let cancelled = false;

    async function init() {
      let currentSess = session;

      if (currentSess?.sessionId) {
        try {
          const sessRes = await fetch(
            `/api/auth/session?session_id=${encodeURIComponent(currentSess.sessionId)}`,
            {
              cache: 'no-store',
              headers: { 'X-Session-Id': currentSess.sessionId }
            }
          );
          if (!cancelled && sessRes.ok) {
            const sessData = (await sessRes.json()) as {
              session?: UserSession;
              enrolledIds?: string[];
              unlockedIds?: string[];
              syncedBatches?: Batch[];
            };
            if (sessData.session) {
              currentSess = sessData.session;
              setSession(sessData.session);
              try {
                localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sessData.session));
              } catch {}
            }
            if (Array.isArray(sessData.unlockedIds) && sessData.unlockedIds.length > 0) {
              setUnlockedIds((prev) => mergeUniqueStrings(prev, sessData.unlockedIds!.map(String)));
            }
            const restoredIds = mergeUniqueStrings(sessData.enrolledIds, sessData.unlockedIds);
            if (restoredIds.length > 0) {
              setEnrolledIds((prev) => {
                const merged = mergeUniqueStrings(prev, restoredIds);
                persistEnrolledLocal(merged);
                return merged;
              });
            }
            if (Array.isArray(sessData.syncedBatches) && sessData.syncedBatches.length > 0) {
              setBatches((prev) => {
                const merged = mergeBatchLists(sessData.syncedBatches, prev);
                persistCatalogLocal(merged);
                return merged;
              });
            }
          } else if (!cancelled && sessRes.status === 401) {
            currentSess = null;
            setSession(null);
            try {
              localStorage.removeItem(SESSION_STORAGE_KEY);
            } catch {}
          }
        } catch {}
      }

      if (!cancelled) {
        await fetchAndMergeBatches(currentSess);
      }
    }

    init();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync URL search params with active batch (support direct links & browser back/forward)
  useEffect(() => {
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      const idParam = params.get('id') || params.get('courseId');
      if (idParam && batches.length > 0) {
        const found = batches.find(
          (b) => String(b.id) === String(idParam) || (b.oldId && String(b.oldId) === String(idParam))
        );
        if (found) setActiveBatch(found);
      } else if (!idParam) {
        setActiveBatch(null);
      }
    };
    syncFromUrl();
    window.addEventListener('popstate', syncFromUrl);
    return () => window.removeEventListener('popstate', syncFromUrl);
  }, [batches]);

  // Toggle batch enrollment (persisted locally + synced to backend when logged in)
  const handleToggleEnroll = (batchId: string | number) => {
    const idStr = String(batchId);
    setEnrolledIds((prev) => {
      const removing = prev.includes(idStr);
      const next = removing ? prev.filter((id) => id !== idStr) : [...prev, idStr];
      persistEnrolledLocal(next);

      const currentUnpinned = getUnpinnedLocal().filter((id) => id !== idStr);
      saveUnpinnedLocal(removing ? [...currentUnpinned, idStr] : currentUnpinned);

      if (session?.sessionId) {
        const matchedBatch = batches.find((b) => String(b.id) === idStr);
        fetch('/api/user/sync', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Session-Id': session.sessionId
          },
          body: JSON.stringify({
            sessionId: session.sessionId,
            enrolledIds: next,
            replaceEnrolled: true,
            batches: matchedBatch ? [matchedBatch] : []
          })
        }).catch(() => {});
      }

      return next;
    });
  };

  // Login / Sync / Logout handlers
  const enrolledIdsRef = React.useRef<string[]>(enrolledIds);
  enrolledIdsRef.current = enrolledIds;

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

    if (Array.isArray(payload.unlockedIds) && payload.unlockedIds.length > 0) {
      setUnlockedIds((prev) => mergeUniqueStrings(prev, payload.unlockedIds!.map(String)));
    }
    const verifiedIncoming = mergeUniqueStrings(payload.enrolledIds, payload.unlockedIds);
    const verifiedSet = new Set(verifiedIncoming);
    saveUnpinnedLocal(getUnpinnedLocal().filter((id) => !verifiedSet.has(id)));

    const nextEnrolledIds = mergeUniqueStrings(enrolledIdsRef.current, verifiedIncoming);
    setEnrolledIds(nextEnrolledIds);
    persistEnrolledLocal(nextEnrolledIds);

    const immediateMerged = mergeBatchLists(
      payload.syncedBatches,
      payload.catalogBatches,
      batchesRef.current
    );
    setBatches(immediateMerged);
    persistCatalogLocal(immediateMerged);
    setLoadingBatches(false);

    void (async () => {
      try {
        await fetchAndMergeBatches(payload.session, { forceRefresh: true });
      } catch {}
    })();
  };

  const handleSyncNow = async () => {
    if (!session?.sessionId) return;
    const syncedLocalBatches = batches.filter((b) => enrolledIds.includes(String(b.id)));
    const res = await fetch('/api/user/sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Id': session.sessionId
      },
      body: JSON.stringify({
        sessionId: session.sessionId,
        enrolledIds,
        batches: syncedLocalBatches
      })
    });
    if (res.ok) {
      const data = (await res.json()) as {
        enrolledIds?: string[];
        unlockedIds?: string[];
        syncedBatches?: Batch[];
      };
      if (Array.isArray(data.unlockedIds) && data.unlockedIds.length > 0) {
        setUnlockedIds((prev) => mergeUniqueStrings(prev, data.unlockedIds!.map(String)));
      }
      const syncedIds = mergeUniqueStrings(data.enrolledIds, data.unlockedIds);
      const syncedSet = new Set(syncedIds);
      saveUnpinnedLocal(getUnpinnedLocal().filter((id) => !syncedSet.has(id)));
      setEnrolledIds((prev) => {
        const merged = mergeUniqueStrings(prev, syncedIds);
        persistEnrolledLocal(merged);
        return merged;
      });
      if (Array.isArray(data.syncedBatches) && data.syncedBatches.length > 0) {
        setBatches((prev) => {
          const merged = mergeBatchLists(data.syncedBatches, prev);
          persistCatalogLocal(merged);
          return merged;
        });
      }
    }
    await fetchAndMergeBatches(session, { forceRefresh: true });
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
    try {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {}
  };

  // Open batch
  const handleOpenBatch = (batch: Batch) => {
    setActiveBatch(batch);
    const url = new URL(window.location.href);
    url.searchParams.set('id', String(batch.id));
    window.history.pushState({}, '', url.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Back to home
  const handleBackToHome = () => {
    setActiveBatch(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('id');
    url.searchParams.delete('courseId');
    window.history.pushState({}, '', url.toString());
  };

  // Dynamic Categories from live Rojgar With Ankit categories + Free Courses
  const categories = useMemo(() => {
    const dynamicCats: string[] = [];
    const seen = new Set<string>(['all', 'free courses']);

    for (const c of rwaCategories) {
      const title = String(c?.title || '').trim();
      const lower = title.toLowerCase();
      if (!title || lower === 'all courses' || seen.has(lower)) continue;
      seen.add(lower);
      dynamicCats.push(title);
    }

    if (dynamicCats.length === 0) {
      for (const b of batches) {
        const cat = String(b.category || '').trim();
        const lower = cat.toLowerCase();
        if (!cat || lower === 'all courses' || lower === 'rojgar with ankit' || seen.has(lower)) continue;
        seen.add(lower);
        dynamicCats.push(cat);
      }
    }

    return ['All', 'Free Courses', ...dynamicCats];
  }, [rwaCategories, batches]);

  // Filter batches
  const filteredBatches = useMemo(() => {
    let list = batches;

    if (currentTab === 'wishlist') {
      list = list.filter((b) => enrolledIds.includes(String(b.id)));
    }

    if (selectedCategory !== 'All') {
      const cat = selectedCategory.toLowerCase().trim();
      list = list.filter((b) => {
        if (cat === 'free courses') {
          return Boolean(b.isFree || b.access === 'free' || b.category?.toLowerCase() === 'free courses');
        }
        if (b.category?.toLowerCase() === cat) return true;
        if (Array.isArray(b.tags) && b.tags.some((t) => t.toLowerCase() === cat)) return true;
        return b.title.toLowerCase().includes(cat);
      });
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        (b) =>
          b.title.toLowerCase().includes(q) ||
          String(b.id).toLowerCase().includes(q) ||
          (b.category && b.category.toLowerCase().includes(q)) ||
          (Array.isArray(b.tags) && b.tags.some((t) => t.toLowerCase().includes(q)))
      );
    }

    return list;
  }, [batches, currentTab, selectedCategory, searchQuery, enrolledIds]);

  // Video Playlist handlers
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

      {/* Main Content Area */}
      <main
        className={
          activeBatch
            ? 'flex-1 w-full min-w-0 relative z-10 pb-16'
            : 'flex-1 w-full min-w-0 max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 pt-4 sm:pt-6 relative z-10 pb-16'
        }
      >
        {activeBatch ? (
          /* Single Batch / Course Content View */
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
          /* Batches Directory View */
          <div className="w-full min-w-0">
            {/* Search Bar */}
            <div className="relative w-full mb-4 group">
              <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none text-zinc-500 group-focus-within:text-zinc-300 transition-colors">
                <Search className="w-4 h-4" />
              </div>
              <input
                type="text"
                placeholder="Search Rojgar With Ankit batches..."
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                }}
                className="w-full bg-[#101218] border border-white/[0.08] text-white text-sm rounded-2xl pl-11 pr-11 py-3.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25 focus:bg-[#141720] transition-colors"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute inset-y-0 right-0 pr-4 flex items-center text-zinc-500 hover:text-white"
                  aria-label="Clear search"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {/* Compact Category Filter Strip */}
            <div className="flex items-center md:flex-wrap gap-2 overflow-x-auto hide-scroll pb-1 mb-5 w-full max-w-full">
              {categories.map((cat) => (
                <button
                  key={cat}
                  onClick={() => {
                    setSelectedCategory(cat);
                  }}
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

            {/* Batches Grid */}
            {loadingBatches ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5 w-full">
                {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                  <div
                    key={n}
                    className="h-80 w-full min-w-0 rounded-[20px] bg-[#0d0f15] border border-white/[0.06] skel"
                  />
                ))}
              </div>
            ) : filteredBatches.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5 w-full">
                {filteredBatches.map((batch, index) => (
                  <BatchCard
                    key={batch.id}
                    batch={batch}
                    isEnrolled={enrolledIds.includes(String(batch.id))}
                    isUnlocked={
                      Boolean(batch.isFree || batch.access === 'free') ||
                      unlockedIds.includes(String(batch.id))
                    }
                    onToggleEnroll={handleToggleEnroll}
                    onOpenBatch={handleOpenBatch}
                    index={index}
                  />
                ))}
              </div>
            ) : (
              /* Empty State */
              <div className="flex flex-col items-center justify-center py-20 text-center bg-[#0d0f15] rounded-[20px] border border-white/[0.07] p-6">
                <div className="w-14 h-14 rounded-full bg-white/5 flex items-center justify-center mb-4 text-zinc-500">
                  <BookOpen className="w-7 h-7" />
                </div>
                <h3 className="text-lg font-semibold text-white mb-2">No Batches Found</h3>
                <p className="text-zinc-400 text-xs sm:text-sm max-w-sm mb-4">
                  {currentTab === 'wishlist'
                    ? "You haven't saved any batches yet. Tap Save on any batch card to keep it here."
                    : searchQuery
                    ? `No batch matches "${searchQuery}". Try a different keyword.`
                    : 'No batches in this category.'}
                </p>
                {currentTab === 'wishlist' && (
                  <button
                    onClick={() => setCurrentTab('new')}
                    className="px-5 py-2.5 rounded-xl bg-white text-[#07080c] text-xs font-bold transition-colors hover:bg-zinc-100"
                  >
                    Show All Batches
                  </button>
                )}
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="text-xs text-zinc-300 font-semibold hover:underline"
                  >
                    Clear Search
                  </button>
                )}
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

      {/* Account / Login & Batch Sync Modal */}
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
              onClick={() => setShowTelegramModal(true)}
              className="hover:text-zinc-200 transition-colors"
            >
              Telegram
            </button>
            <button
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
