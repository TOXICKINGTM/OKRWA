import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Maximize,
  Minimize,
  Volume2,
  VolumeX,
  Settings,
  X,
  FileText,
  Loader2,
  AlertCircle,
  LogIn,
  ChevronLeft,
  ChevronRight,
  Tv,
  RefreshCw
} from 'lucide-react';
import type { DetectedVideoType, VideoDetails, VideoQuality } from '../types.ts';

interface VideoPlayerModalProps {
  courseId: string | number;
  videoId: string;
  userId?: string;
  sessionId?: string;
  videoTitle?: string;
  directVideoUrl?: string;
  onClose: () => void;
  onOpenLogin?: () => void;
  onOpenPdf?: (url: string, title: string) => void;
  onNextVideo?: () => void;
  onPrevVideo?: () => void;
  hasNext?: boolean;
  hasPrev?: boolean;
}

interface PlayerErrorState {
  status?: number;
  reason: string;
  detail?: string;
}

interface HlsLevelOption {
  index: number;
  height: number;
  bitrate: number;
  label: string;
}

const MAX_AUTO_RETRIES = 3;

function extractYoutubeIdClient(raw?: string): string | null {
  const u = String(raw || '').trim();
  if (!u) return null;
  if (/^[a-zA-Z0-9_-]{11}$/.test(u)) return u;
  const shortMatch = u.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
  if (shortMatch) return shortMatch[1];
  const vMatch = u.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  if (vMatch) return vMatch[1];
  const pathMatch = u.match(/\/(?:embed|live|shorts)\/([a-zA-Z0-9_-]{11})/);
  if (pathMatch) return pathMatch[1];
  return null;
}

function parseQualityHeight(label?: string, explicitHeight?: number): number {
  if (typeof explicitHeight === 'number' && Number.isFinite(explicitHeight) && explicitHeight > 0) {
    return explicitHeight;
  }
  const match = String(label || '').match(/(\d{3,4})\s*p?/i);
  return match ? parseInt(match[1], 10) : 0;
}

function detectVideoTypeSync(
  rawUrl: string,
  videoData?: VideoDetails | null,
  qualityItem?: VideoQuality
): DetectedVideoType {
  const u = String(rawUrl || '').trim();
  if (!u) return 'unknown';

  if (extractYoutubeIdClient(u) || videoData?.video_type === 'youtube') {
    return 'youtube';
  }
  if (qualityItem?.type && qualityItem.type !== 'unknown') {
    return qualityItem.type;
  }
  if (
    /\.m3u8(\?|#|$)/i.test(u) ||
    u.includes('hlsproxy') ||
    u.toLowerCase().includes('mpegurl') ||
    videoData?.video_type === 'hls'
  ) {
    return 'hls';
  }
  if (
    /\.(mp4|m4v|webm|mov)(\?|#|$)/i.test(u) ||
    videoData?.video_type === 'mp4'
  ) {
    return 'mp4';
  }
  if (u.startsWith('/video?') || u.startsWith('/api/video_proxy?')) {
    try {
      const parsed = new URL(u, window.location.origin);
      const inner = parsed.searchParams.get('url') || '';
      if (/\.m3u8(\?|#|$)/i.test(inner)) return 'hls';
      if (/\.(mp4|m4v|webm|mov)(\?|#|$)/i.test(inner)) return 'mp4';
    } catch {}
  }
  return 'unknown';
}

function toProxiedStreamUrl(rawUrl: string): string {
  const u = String(rawUrl || '').trim();
  if (!u) return '';
  if (
    u.startsWith('/video?') ||
    u.startsWith('/api/video_proxy?') ||
    u.startsWith('blob:') ||
    u.startsWith('data:')
  ) {
    return u;
  }
  return `/video?url=${encodeURIComponent(u)}`;
}

function getMediaErrorDetails(mediaError: MediaError | null): { status?: number; reason: string } {
  if (!mediaError) {
    return { reason: 'Unknown HTML5 video playback error' };
  }
  switch (mediaError.code) {
    case MediaError.MEDIA_ERR_ABORTED:
      return { status: 499, reason: 'MEDIA_ERR_ABORTED: Playback was aborted before stream finished.' };
    case MediaError.MEDIA_ERR_NETWORK:
      return { status: 502, reason: 'MEDIA_ERR_NETWORK: Network error occurred while downloading video stream.' };
    case MediaError.MEDIA_ERR_DECODE:
      return { status: 422, reason: 'MEDIA_ERR_DECODE: Video stream decoding failed or stream is corrupted.' };
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      return { status: 415, reason: 'MEDIA_ERR_SRC_NOT_SUPPORTED: Video format or source is unsupported or unreachable.' };
    default:
      return { reason: mediaError.message || 'Unknown media playback error' };
  }
}

export const VideoPlayerModal: React.FC<VideoPlayerModalProps> = ({
  courseId,
  videoId,
  userId,
  sessionId,
  videoTitle,
  directVideoUrl,
  onClose,
  onOpenLogin,
  onOpenPdf,
  onNextVideo,
  onPrevVideo,
  hasNext = false,
  hasPrev = false
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const isMountedRef = useRef(true);
  const loadGenRef = useRef(0);

  const [loading, setLoading] = useState(true);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<PlayerErrorState | null>(null);
  const [requiresAuth, setRequiresAuth] = useState(false);
  const [videoData, setVideoData] = useState<VideoDetails | null>(null);
  const [selectedQualityUrl, setSelectedQualityUrl] = useState<string>('');
  const [selectedQualityLabel, setSelectedQualityLabel] = useState<string>('Auto');
  const [detectedType, setDetectedType] = useState<DetectedVideoType>('unknown');
  const [playerMode, setPlayerMode] = useState<'native' | 'iframe'>('native');
  const [hlsLevels, setHlsLevels] = useState<HlsLevelOption[]>([]);
  const [selectedHlsLevel, setSelectedHlsLevel] = useState<number>(-1);
  const [streamReloadKey, setStreamReloadKey] = useState(0);

  // Player controls state
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [showSettingsMenu, setShowSettingsMenu] = useState(false);

  const controlsTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoRetryCountRef = useRef<number>(0);
  const isRetryingRef = useRef<boolean>(false);
  const downgradedUrlsRef = useRef<Set<string>>(new Set());
  const downgradedHlsLevelsRef = useRef<Set<number>>(new Set());
  const pendingSeekRef = useRef<{ time: number; play: boolean; rate: number } | null>(null);
  const playbackSpeedRef = useRef<number>(1);
  playbackSpeedRef.current = playbackSpeed;

  const isPlayingRef = useRef<boolean>(false);
  isPlayingRef.current = isPlaying;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, []);

  // Build normalized quality options for MP4 / multi-URL sources (Auto + 1080p, 720p, 480p, 360p...)
  const normalizedUrlQualities = useMemo(() => {
    const rawList = Array.isArray(videoData?.qualities) ? videoData!.qualities : [];
    const mapped = rawList
      .filter((q) => Boolean(q?.url))
      .map((q) => {
        const height = parseQualityHeight(q.quality, q.height);
        const isAuto = q.quality.toLowerCase().startsWith('auto');
        return {
          ...q,
          height,
          isAuto,
          label: isAuto ? 'Auto' : height > 0 ? `${height}p` : q.quality
        };
      });

    // Deduplicate by label & sort Auto first, then highest -> lowest (1080p, 720p, 480p, 360p)
    const uniqueByUrl = new Map<string, (typeof mapped)[number]>();
    for (const item of mapped) {
      if (!uniqueByUrl.has(item.url)) {
        uniqueByUrl.set(item.url, item);
      }
    }
    const list = Array.from(uniqueByUrl.values()).sort((a, b) => {
      if (a.isAuto !== b.isAuto) return a.isAuto ? -1 : 1;
      return b.height - a.height;
    });

    // If multiple resolution URLs exist (e.g. MP4 1080p/720p/480p/360p) without an explicit Auto entry,
    // expose an Auto option mapped to the balanced default (720p or first available).
    const hasAuto = list.some((q) => q.isAuto);
    if (list.length > 1 && !hasAuto) {
      const preferredAuto =
        list.find((q) => q.height === 720) ||
        list.find((q) => q.height === 480) ||
        list[0];
      list.unshift({
        quality: 'Auto',
        label: 'Auto',
        url: preferredAuto.url,
        height: preferredAuto.height,
        type: preferredAuto.type,
        isAuto: true
      });
    }

    return list;
  }, [videoData?.qualities]);

  const captureCurrentPlaybackPosition = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    if (t > 0.2 || !pendingSeekRef.current) {
      pendingSeekRef.current = {
        time: t,
        play: isPlayingRef.current || !video.paused,
        rate: playbackSpeedRef.current
      };
    }
  }, []);

  const applyPendingSeek = useCallback(() => {
    const video = videoRef.current;
    const pending = pendingSeekRef.current;
    if (!video || !pending) return;

    try {
      video.playbackRate = pending.rate;
      if (pending.time > 0.2) {
        const clamped =
          Number.isFinite(video.duration) && video.duration > 0
            ? Math.min(pending.time, Math.max(0, video.duration - 0.5))
            : pending.time;
        video.currentTime = clamped;
        setCurrentTime(clamped);
      }
      if (pending.play) {
        video
          .play()
          .then(() => setIsPlaying(true))
          .catch(() => setIsPlaying(false));
      }
    } catch {}
    pendingSeekRef.current = null;
  }, []);

  const tryRefreshAuthToken = useCallback(async (): Promise<boolean> => {
    if (!sessionId) return false;
    try {
      console.warn('[VideoPlayer] Attempting token auto-refresh for session...');
      const res = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Session-Id': sessionId
        },
        body: JSON.stringify({ sessionId })
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        console.error('[VideoPlayer] Token refresh failed:', res.status, errBody);
        return false;
      }
      console.info('[VideoPlayer] Access token refreshed successfully.');
      return true;
    } catch (err) {
      console.error('[VideoPlayer] Token refresh request error:', err);
      return false;
    }
  }, [sessionId]);

  // Core lecture details loader with proper headers & auto token-refresh retry
  const loadVideoDetails = useCallback(
    async (options: {
      refresh?: boolean;
      preserveQualityLabel?: string;
      keepPosition?: boolean;
      isInitial?: boolean;
    } = {}): Promise<VideoDetails | null> => {
      const gen = loadGenRef.current;
      if (options.keepPosition) {
        captureCurrentPlaybackPosition();
      }
      if (options.isInitial) {
        setLoading(true);
      }
      setErrorState(null);
      setRequiresAuth(false);

      // Direct playback mode for Firestore lectures (no server lookup, no Firebase Storage)
      const cleanedDirectUrl = String(directVideoUrl || '').trim();
      if (cleanedDirectUrl) {
        const ytId = extractYoutubeIdClient(cleanedDirectUrl);
        const directType: DetectedVideoType = ytId
          ? 'youtube'
          : /\.m3u8(\?|#|$)/i.test(cleanedDirectUrl) || cleanedDirectUrl.toLowerCase().includes('mpegurl')
          ? 'hls'
          : /\.(mp4|m4v|webm|mov)(\?|#|$)/i.test(cleanedDirectUrl)
          ? 'mp4'
          : 'unknown';

        const syntheticData: VideoDetails = {
          success: true,
          video_id: videoId,
          course_id: String(courseId),
          title: videoTitle || 'Lecture Video',
          video_type: directType,
          decoded_video_link: ytId || cleanedDirectUrl,
          file_link: cleanedDirectUrl
        };
        setVideoData(syntheticData);
        setDetectedType(directType);
        setSelectedQualityUrl(ytId || cleanedDirectUrl);
        setSelectedQualityLabel('Auto');
        setStreamReloadKey((k) => k + 1);
        setStatusMessage(null);
        setLoading(false);
        return syntheticData;
      }

      const performFetch = async (forceRefresh: boolean) => {
        const q = new URLSearchParams({
          course_id: String(courseId),
          video_id: String(videoId)
        });
        if (userId) q.set('user_id', userId);
        if (forceRefresh) q.set('refresh', '1');

        const headers: Record<string, string> = {
          Accept: 'application/json',
          'Cache-Control': 'no-cache'
        };
        if (sessionId) {
          headers['X-Session-Id'] = sessionId;
        }

        const res = await fetch(`/api/video_details?${q.toString()}`, {
          method: 'GET',
          cache: 'no-store',
          headers
        });
        const rawText = await res.text().catch(() => '');
        let parsed: Record<string, unknown> = {};
        if (rawText.trim()) {
          try {
            parsed = JSON.parse(rawText) as Record<string, unknown>;
          } catch {
            parsed = { reason: rawText.slice(0, 200) };
          }
        }
        const data = parsed as unknown as VideoDetails & {
          status?: number;
          reason?: string;
          error?: string;
          code?: string;
        };
        return { res, data };
      };

      try {
        let { res, data } = await performFetch(Boolean(options.refresh));
        if (!isMountedRef.current || gen !== loadGenRef.current) return null;

        let effectiveStatus = data?.status || res.status;
        const isFailure = !res.ok || data?.success === false;

        // Auto-refresh token if expired (401 or expired-token 403) and retry once
        const reasonText = String(data?.reason || data?.error || '');
        const tokenExpired =
          effectiveStatus === 401 ||
          (effectiveStatus === 403 && /token|expired|jwt|unauthoriz/i.test(reasonText));

        if (isFailure && tokenExpired && sessionId) {
          setStatusMessage('Session token expired. Refreshing access token...');
          const refreshed = await tryRefreshAuthToken();
          if (!isMountedRef.current || gen !== loadGenRef.current) return null;
          if (refreshed) {
            setStatusMessage('Token refreshed. Reloading lecture stream...');
            ({ res, data } = await performFetch(true));
            if (!isMountedRef.current || gen !== loadGenRef.current) return null;
            effectiveStatus = data?.status || res.status;
          }
        }

        if (!res.ok || data?.success === false) {
          const status = effectiveStatus;
          const reason =
            data?.reason || data?.error || res.statusText || 'Failed to load lecture details from server';
          const isEntitlementOrAuth = status === 401 || status === 403;
          if (isEntitlementOrAuth) {
            console.warn('[VideoPlayer] Lecture access locked:', {
              status,
              reason,
              courseId,
              videoId
            });
          } else {
            console.error('[VideoPlayer] Lecture details API failed:', {
              status,
              reason,
              courseId,
              videoId,
              data
            });
          }
          setRequiresAuth(isEntitlementOrAuth);
          setStatusMessage(null);
          setErrorState({
            status,
            reason,
            detail:
              status === 403
                ? sessionId
                  ? 'Your signed-in Rojgar With Ankit account does not own this paid batch on RWA. Watch Free Demo Classes or switch to an enrolled account.'
                  : 'This lecture requires an enrolled Rojgar With Ankit account for this batch.'
                : status === 401
                ? 'Sign in with your Rojgar With Ankit account to unlock this lecture.'
                : 'Lecture details request failed. Check your connection and retry.'
          });
          return null;
        }

        if (
          data &&
          (data.success || data.video_id || data.decoded_video_link || data.file_link || data.player_url)
        ) {
          setVideoData(data);

          const qualities = Array.isArray(data.qualities) ? data.qualities : [];
          let nextUrl =
            data.decoded_video_link ||
            data.file_link ||
            qualities[0]?.url ||
            '';
          let nextLabel = 'Auto';

          const resolvedPdfOnly = data.decoded_pdf_link || data.class_pdfs?.[0]?.pdf_link || '';
          if ((data.pdf_only || data.video_type === 'pdf' || (!nextUrl && !data.player_url)) && resolvedPdfOnly) {
            if (onOpenPdf) {
              setStatusMessage(null);
              onOpenPdf(resolvedPdfOnly, data.title || videoTitle || 'Study Notes');
              onClose();
              return data;
            }
          }

          if (options.preserveQualityLabel && qualities.length > 0) {
            const matched = qualities.find(
              (q) => q.quality.toLowerCase() === options.preserveQualityLabel!.toLowerCase()
            );
            if (matched?.url && !downgradedUrlsRef.current.has(matched.url)) {
              nextUrl = matched.url;
              nextLabel = matched.quality;
            }
          } else if (qualities.length > 0) {
            const nonFailed = qualities.find((q) => !downgradedUrlsRef.current.has(q.url));
            if (nonFailed) {
              const autoEntry = qualities.find((q) => q.quality.toLowerCase().startsWith('auto'));
              if (autoEntry && !downgradedUrlsRef.current.has(autoEntry.url)) {
                nextUrl = autoEntry.url;
                nextLabel = 'Auto';
              } else {
                nextUrl = nonFailed.url;
                nextLabel = nonFailed.quality;
              }
            }
          }

          if (!nextUrl && data.player_url) {
            setPlayerMode('iframe');
            setDetectedType('iframe');
          } else {
            setSelectedQualityUrl(nextUrl);
            setSelectedQualityLabel(nextLabel);
            setStreamReloadKey((k) => k + 1);
          }

          setStatusMessage(null);
          return data;
        }

        const fallbackReason = data?.reason || data?.error || 'Video stream URL could not be loaded';
        console.error('[VideoPlayer] Empty or invalid lecture details payload:', {
          status: res.status,
          reason: fallbackReason,
          data
        });
        setStatusMessage(null);
        setErrorState({
          status: res.status || 404,
          reason: fallbackReason
        });
        return null;
      } catch (err: unknown) {
        if (!isMountedRef.current || gen !== loadGenRef.current) return null;
        const e = err as Error;
        const reason = e.message || 'Network error while fetching lecture details';
        console.error('[VideoPlayer] Exception fetching lecture details:', {
          courseId,
          videoId,
          error: reason
        });
        setStatusMessage(null);
        setErrorState({
          status: 0,
          reason,
          detail: 'Could not reach lecture details endpoint.'
        });
        return null;
      } finally {
        if (isMountedRef.current && gen === loadGenRef.current) {
          setLoading(false);
        }
      }
    },
    [courseId, videoId, userId, sessionId, directVideoUrl, videoTitle, captureCurrentPlaybackPosition, tryRefreshAuthToken]
  );

  // Initial load on lecture change
  useEffect(() => {
    loadGenRef.current += 1;
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    autoRetryCountRef.current = 0;
    isRetryingRef.current = false;
    downgradedUrlsRef.current.clear();
    downgradedHlsLevelsRef.current.clear();
    pendingSeekRef.current = null;

    setVideoData(null);
    setSelectedQualityUrl('');
    setSelectedQualityLabel('Auto');
    setDetectedType('unknown');
    setPlayerMode('native');
    setHlsLevels([]);
    setSelectedHlsLevel(-1);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setStatusMessage(null);

    void loadVideoDetails({ isInitial: true });
  }, [courseId, videoId, userId, sessionId, loadVideoDetails]);

  const ytVideoId = useMemo(
    () =>
      extractYoutubeIdClient(selectedQualityUrl) ||
      extractYoutubeIdClient(videoData?.decoded_video_link),
    [selectedQualityUrl, videoData?.decoded_video_link]
  );

  // Failure recovery: max 3 auto-retries with fresh URL, then auto-downgrade to lower quality
  const handleStreamFailure = useCallback(
    async (info: { status?: number; reason: string; detail?: string }) => {
      const gen = loadGenRef.current;
      if (isRetryingRef.current) return;
      console.error('[VideoPlayer] Stream failure:', {
        status: info.status,
        reason: info.reason,
        detail: info.detail,
        courseId,
        videoId,
        selectedQualityUrl,
        selectedQualityLabel,
        selectedHlsLevel,
        retryAttempt: autoRetryCountRef.current
      });

      captureCurrentPlaybackPosition();

      // Direct Firestore links fail straight to clear error + Retry (no redundant server API retry loop)
      if (directVideoUrl) {
        setStatusMessage(null);
        setErrorState({
          status: info.status,
          reason: info.reason || 'Video could not be played.',
          detail: info.detail || 'Check the video link or your internet connection, then tap Retry.'
        });
        return;
      }

      // 1. Auto-retry up to MAX_AUTO_RETRIES (3) with a fresh video URL
      if (autoRetryCountRef.current < MAX_AUTO_RETRIES) {
        isRetryingRef.current = true;
        const attemptNum = autoRetryCountRef.current + 1;
        autoRetryCountRef.current = attemptNum;
        setStatusMessage(`Playback failed (${info.status ? `HTTP ${info.status}` : 'Error'}). Retrying with fresh URL (${attemptNum}/${MAX_AUTO_RETRIES})...`);

        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        retryTimerRef.current = setTimeout(async () => {
          if (!isMountedRef.current || gen !== loadGenRef.current) return;
          const fresh = await loadVideoDetails({
            refresh: true,
            preserveQualityLabel: selectedQualityLabel,
            keepPosition: true
          });
          isRetryingRef.current = false;
          if (!fresh && isMountedRef.current && gen === loadGenRef.current) {
            // loadVideoDetails already surfaced exact error
            setStatusMessage(null);
          }
        }, 700 * attemptNum);
        return;
      }

      // 2. Retries exhausted — try auto-downgrading to a lower quality!
      // 2a. Check HLS multi-level downgrade first
      if (hlsLevels.length > 1 && hlsRef.current) {
        if (selectedHlsLevel !== -1) {
          downgradedHlsLevelsRef.current.add(selectedHlsLevel);
        }
        const sortedDesc = [...hlsLevels].sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
        const currentPos =
          selectedHlsLevel === -1
            ? 0
            : sortedDesc.findIndex((l) => l.index === selectedHlsLevel);
        const lowerCandidate = sortedDesc
          .slice(currentPos >= 0 ? currentPos + 1 : 0)
          .find((l) => !downgradedHlsLevelsRef.current.has(l.index));

        if (lowerCandidate) {
          autoRetryCountRef.current = 0;
          setSelectedHlsLevel(lowerCandidate.index);
          setSelectedQualityLabel(lowerCandidate.label);
          setStatusMessage(`Switching to lower quality (${lowerCandidate.label})...`);
          hlsRef.current.currentLevel = lowerCandidate.index;
          hlsRef.current.startLoad();
          applyPendingSeek();
          setTimeout(() => {
            if (isMountedRef.current && gen === loadGenRef.current) {
              setStatusMessage(null);
            }
          }, 2000);
          return;
        }
      }

      // 2b. Check MP4 / separate quality URLs downgrade
      if (normalizedUrlQualities.length > 1) {
        if (selectedQualityUrl) {
          downgradedUrlsRef.current.add(selectedQualityUrl);
        }
        const nonAutoDesc = normalizedUrlQualities.filter((q) => !q.isAuto);
        const currentIdx = nonAutoDesc.findIndex((q) => q.url === selectedQualityUrl);
        const lowerUrlCandidate = nonAutoDesc
          .slice(currentIdx >= 0 ? currentIdx + 1 : 0)
          .find((q) => !downgradedUrlsRef.current.has(q.url));

        if (lowerUrlCandidate) {
          autoRetryCountRef.current = 0;
          setStatusMessage(`Switching to lower quality (${lowerUrlCandidate.label})...`);
          setSelectedQualityUrl(lowerUrlCandidate.url);
          setSelectedQualityLabel(lowerUrlCandidate.label);
          setStreamReloadKey((k) => k + 1);
          return;
        }
      }

      // 3. No lower quality left — display exact error in UI (with Retry button)
      setStatusMessage(null);
      if (videoData?.player_url) {
        setErrorState({
          status: info.status,
          reason: info.reason,
          detail: `${info.detail || 'Stream failed after 3 retries.'} You can retry or switch to Cloud Web Player.`
        });
      } else {
        setErrorState({
          status: info.status,
          reason: info.reason,
          detail: info.detail || 'Stream failed after 3 retries and lower-quality fallback.'
        });
      }
    },
    [
      courseId,
      videoId,
      selectedQualityUrl,
      selectedQualityLabel,
      selectedHlsLevel,
      hlsLevels,
      normalizedUrlQualities,
      directVideoUrl,
      videoData?.player_url,
      captureCurrentPlaybackPosition,
      loadVideoDetails,
      applyPendingSeek
    ]
  );

  // Attach detected video stream (HLS via hls.js or MP4 via HTML5 <video>)
  useEffect(() => {
    if (playerMode !== 'native' || ytVideoId || !selectedQualityUrl) return;

    const video = videoRef.current;
    if (!video) return;

    let cancelled = false;
    const gen = loadGenRef.current;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const setupStream = async () => {
      const activeQualityItem = normalizedUrlQualities.find((q) => q.url === selectedQualityUrl);
      let streamType = detectVideoTypeSync(selectedQualityUrl, videoData, activeQualityItem);
      const isDirect = Boolean(directVideoUrl && selectedQualityUrl === directVideoUrl.trim());
      const streamSrc = isDirect ? selectedQualityUrl : toProxiedStreamUrl(selectedQualityUrl);

      // If extension/type is unknown, probe proxy HEAD for exact Content-Type / X-Video-Type
      if (streamType === 'unknown' && streamSrc.startsWith('/video?')) {
        try {
          const headRes = await fetch(streamSrc, { method: 'HEAD' });
          if (cancelled || gen !== loadGenRef.current) return;
          if (!headRes.ok) {
            const errReason = `Stream probe failed (${headRes.status} ${headRes.statusText || ''})`;
            void handleStreamFailure({
              status: headRes.status,
              reason: errReason,
              detail: 'Upstream media server rejected stream request.'
            });
            return;
          }
          const xType = (headRes.headers.get('x-video-type') || '').toLowerCase();
          const ct = (headRes.headers.get('content-type') || '').toLowerCase();
          if (xType === 'hls' || ct.includes('mpegurl') || ct.includes('m3u')) {
            streamType = 'hls';
          } else if (xType === 'mp4' || ct.includes('mp4') || ct.includes('webm')) {
            streamType = 'mp4';
          } else {
            streamType = 'mp4';
          }
        } catch (err) {
          if (cancelled || gen !== loadGenRef.current) return;
          console.warn('[VideoPlayer] HEAD probe error, falling back to auto-detect:', err);
          streamType = 'mp4';
        }
      }

      if (streamType === 'unknown') {
        streamType = 'mp4';
      }
      if (cancelled || gen !== loadGenRef.current) return;
      setDetectedType(streamType);

      // Safari / iPhone prefer native HLS playback for .m3u8 links
      const isSafariOrIOS =
        /safari/i.test(navigator.userAgent) &&
        !/chrome|crios|android|edg/i.test(navigator.userAgent);
      const canNativeHls = video.canPlayType('application/vnd.apple.mpegurl') !== '';
      const useNativeHls = streamType === 'hls' && canNativeHls && isSafariOrIOS;

      if (streamType === 'hls' && !useNativeHls && Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 60,
          maxBufferSize: 30 * 1000 * 1000,
          maxBufferLength: 30,
          startLevel: -1
        });
        hlsRef.current = hls;

        hls.loadSource(streamSrc);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, (_event, parsedData) => {
          if (cancelled || gen !== loadGenRef.current) return;
          isRetryingRef.current = false;
          const rawLevels: HlsLevelOption[] = (parsedData?.levels || [])
            .map((lvl, idx) => ({
              index: idx,
              height: lvl.height || 0,
              bitrate: lvl.bitrate || 0,
              label: lvl.height ? `${lvl.height}p` : `Level ${idx + 1}`
            }))
            .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);

          const dedupedLevels: HlsLevelOption[] = [];
          const seenHeights = new Set<number>();
          for (const lvl of rawLevels) {
            if (lvl.height > 0) {
              if (seenHeights.has(lvl.height)) continue;
              seenHeights.add(lvl.height);
            }
            dedupedLevels.push(lvl);
          }

          setHlsLevels(dedupedLevels);
          setStatusMessage(null);

          // If user chose a specific quality label before manifest parsed, match it
          const desiredHeight = parseQualityHeight(selectedQualityLabel);
          if (desiredHeight > 0 && dedupedLevels.length > 0) {
            const exact = dedupedLevels.find((l) => l.height === desiredHeight);
            if (exact) {
              hls.currentLevel = exact.index;
              setSelectedHlsLevel(exact.index);
            } else {
              hls.currentLevel = -1;
              setSelectedHlsLevel(-1);
            }
          } else {
            hls.currentLevel = -1;
            setSelectedHlsLevel(-1);
          }

          if (pendingSeekRef.current) {
            applyPendingSeek();
          } else {
            video.playbackRate = playbackSpeedRef.current;
            video
              .play()
              .then(() => setIsPlaying(true))
              .catch(() => setIsPlaying(false));
          }
        });

        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (cancelled || gen !== loadGenRef.current) return;
          const httpCode = data?.response?.code;
          const errDetail = data?.details || data?.error?.message || 'HLS playback error';
          if (!data.fatal) {
            console.warn('[VideoPlayer] Non-fatal HLS event:', {
              type: data.type,
              details: data.details,
              httpCode
            });
            return;
          }

          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            console.warn('[VideoPlayer] Fatal HLS media error, attempting recoverMediaError():', errDetail);
            hls.recoverMediaError();
            return;
          }

          hls.destroy();
          hlsRef.current = null;
          void handleStreamFailure({
            status: httpCode || (data.type === Hls.ErrorTypes.NETWORK_ERROR ? 502 : 500),
            reason: `${data.type}: ${errDetail}`,
            detail: data?.response?.text || 'HLS stream interrupted.'
          });
        });
      } else {
        // Native MP4 / WebM or Safari native HLS
        setHlsLevels([]);
        setSelectedHlsLevel(-1);
        video.src = streamSrc;
        video.load();
        if (!pendingSeekRef.current) {
          video.playbackRate = playbackSpeedRef.current;
          video
            .play()
            .then(() => {
              setIsPlaying(true);
              setStatusMessage(null);
            })
            .catch(() => setIsPlaying(false));
        }
      }
    };

    void setupStream();

    return () => {
      cancelled = true;
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedQualityUrl, playerMode, ytVideoId, streamReloadKey]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackSpeed;
    }
  }, [playbackSpeed, selectedQualityUrl]);

  // Video event handlers
  const handleLoadedMetadata = () => {
    if (videoRef.current) {
      setDuration(videoRef.current.duration || 0);
      if (pendingSeekRef.current) {
        applyPendingSeek();
      }
    }
  };

  const handleCanPlay = () => {
    isRetryingRef.current = false;
    setStatusMessage(null);
    if (pendingSeekRef.current) {
      applyPendingSeek();
    }
  };

  const handleTimeUpdate = () => {
    if (videoRef.current) {
      setCurrentTime(videoRef.current.currentTime);
      setDuration(videoRef.current.duration || 0);
    }
  };

  const handleNativeVideoError = async () => {
    if (playerMode !== 'native' || ytVideoId || hlsRef.current || isRetryingRef.current) return;
    const video = videoRef.current;
    const { status: mediaStatus, reason } = getMediaErrorDetails(video?.error || null);

    // Probe proxy URL briefly to get exact HTTP status code if available
    let resolvedStatus = mediaStatus;
    let resolvedReason = reason;
    const proxied = toProxiedStreamUrl(selectedQualityUrl);
    if (proxied.startsWith('/video?')) {
      try {
        const probe = await fetch(proxied, { method: 'HEAD' });
        if (!probe.ok) {
          resolvedStatus = probe.status;
          resolvedReason = `HTTP ${probe.status} ${probe.statusText || ''} — ${reason}`;
        }
      } catch {}
    }

    void handleStreamFailure({
      status: resolvedStatus,
      reason: resolvedReason,
      detail: `Failed playing ${detectedType.toUpperCase()} stream.`
    });
  };

  const togglePlay = () => {
    if (!videoRef.current) return;
    if (isPlaying) {
      videoRef.current.pause();
      setIsPlaying(false);
    } else {
      videoRef.current.play().then(() => setIsPlaying(true)).catch(() => {});
    }
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    if (videoRef.current) {
      videoRef.current.currentTime = time;
      setCurrentTime(time);
    }
  };

  const handleSkip = (seconds: number) => {
    if (videoRef.current) {
      videoRef.current.currentTime = Math.max(
        0,
        Math.min(videoRef.current.duration || 0, videoRef.current.currentTime + seconds)
      );
    }
  };

  const handleSpeedChange = (speed: number) => {
    setPlaybackSpeed(speed);
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
    setShowSettingsMenu(false);
  };

  // Switch MP4 / URL-based quality while keeping exact playback position
  const handleQualityUrlChange = (url: string, label: string) => {
    captureCurrentPlaybackPosition();
    autoRetryCountRef.current = 0;
    setErrorState(null);
    setSelectedQualityLabel(label);
    if (url === selectedQualityUrl) {
      // Same URL (e.g. Auto on MP4) — no reload needed
      pendingSeekRef.current = null;
    } else {
      setSelectedQualityUrl(url);
      setStreamReloadKey((k) => k + 1);
    }
    setShowSettingsMenu(false);
  };

  // Switch HLS level smoothly without resetting currentTime
  const handleHlsLevelChange = (levelIndex: number, label: string) => {
    const video = videoRef.current;
    const savedTime = video && Number.isFinite(video.currentTime) ? video.currentTime : currentTime;
    const wasPlaying = video ? !video.paused : isPlaying;

    setSelectedHlsLevel(levelIndex);
    setSelectedQualityLabel(label);
    autoRetryCountRef.current = 0;

    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelIndex;
      hlsRef.current.nextLevel = levelIndex;
    }

    // Safety guard to ensure position does not reset on level switch
    if (video && savedTime > 0.2) {
      setTimeout(() => {
        if (videoRef.current && Math.abs(videoRef.current.currentTime - savedTime) > 1.5) {
          videoRef.current.currentTime = savedTime;
        }
        if (wasPlaying && videoRef.current?.paused) {
          videoRef.current.play().catch(() => {});
        }
      }, 100);
    }
    setShowSettingsMenu(false);
  };

  const handleManualRetry = async () => {
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    captureCurrentPlaybackPosition();
    autoRetryCountRef.current = 0;
    downgradedUrlsRef.current.clear();
    downgradedHlsLevelsRef.current.clear();
    setErrorState(null);
    setLoading(true);
    setStatusMessage('Fetching fresh lecture stream URL...');
    await loadVideoDetails({
      refresh: true,
      preserveQualityLabel: selectedQualityLabel,
      keepPosition: true,
      isInitial: true
    });
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().then(() => setIsFullscreen(true)).catch(() => {});
    } else {
      document.exitFullscreen().then(() => setIsFullscreen(false)).catch(() => {});
    }
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    videoRef.current.muted = !isMuted;
    setIsMuted(!isMuted);
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    if (videoRef.current) {
      videoRef.current.volume = val;
      videoRef.current.muted = val === 0;
      setIsMuted(val === 0);
    }
  };

  const handleMouseMove = () => {
    setShowControls(true);
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
    controlsTimeoutRef.current = setTimeout(() => {
      if (isPlaying) setShowControls(false);
    }, 3500);
  };

  const formatTime = (secs: number) => {
    if (isNaN(secs)) return '00:00';
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = Math.floor(secs % 60);
    if (h > 0) {
      return `${h}:${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
    }
    return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
  };

  const currentTitle = videoTitle || videoData?.title || 'Lecture Video';
  const notesUrl = videoData?.decoded_pdf_link || videoData?.class_pdfs?.[0]?.pdf_link || null;

  const activeTypeBadge = ytVideoId
    ? 'YOUTUBE'
    : playerMode === 'iframe'
    ? 'WEB PLAYER'
    : detectedType !== 'unknown'
    ? detectedType.toUpperCase()
    : null;

  return (
    <div
      ref={containerRef}
      onMouseMove={handleMouseMove}
      className="fixed inset-0 z-50 bg-black flex flex-col justify-between overflow-hidden select-none"
    >
      {/* Top Header Bar */}
      <div
        className={`absolute top-0 inset-x-0 z-30 bg-gradient-to-b from-black/95 via-black/60 to-transparent p-3.5 sm:p-5 flex items-center justify-between gap-3 transition-opacity duration-300 ${
          showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <button
            onClick={onClose}
            className="p-2 sm:px-3 sm:py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white flex items-center gap-1.5 text-xs font-bold transition-colors"
          >
            <ChevronLeft className="w-4 h-4" />
            <span className="hidden sm:inline">Back</span>
          </button>
          <div className="min-w-0">
            <h2 className="text-xs sm:text-sm md:text-base font-bold text-white truncate max-w-xs sm:max-w-md md:max-w-xl">
              {currentTitle}
            </h2>
            <p className="text-[10px] sm:text-[11px] text-blue-400 font-semibold tracking-wide flex items-center gap-2">
              <span>Rojgar With Ankit • Lecture Player</span>
              {activeTypeBadge && (
                <span className="hidden sm:inline-block px-1.5 py-0.2 rounded bg-blue-500/20 text-blue-300 text-[10px]">
                  {activeTypeBadge}
                </span>
              )}
              {!ytVideoId && playerMode === 'native' && (
                <span className="hidden sm:inline-block px-1.5 py-0.2 rounded bg-white/10 text-stone-300 text-[10px]">
                  {selectedQualityLabel}
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          {/* Switch Player Mode Button (if alternative web player exists) */}
          {videoData?.player_url && !ytVideoId && (
            <button
              onClick={() => setPlayerMode(playerMode === 'native' ? 'iframe' : 'native')}
              className={`px-2.5 py-1.5 sm:px-3 sm:py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all border ${
                playerMode === 'iframe'
                  ? 'bg-blue-600 text-white border-blue-400'
                  : 'bg-white/10 text-stone-300 hover:text-white border-white/10'
              }`}
              title="Toggle Alternative Web Player"
            >
              <Tv className="w-3.5 h-3.5" />
              <span className="hidden md:inline">
                {playerMode === 'native' ? 'Switch Player' : 'Back to Fast Player'}
              </span>
            </button>
          )}

          {/* Notes Button if available */}
          {notesUrl && onOpenPdf && (
            <button
              onClick={() => onOpenPdf(notesUrl, `${currentTitle} - Notes`)}
              className="px-2.5 py-1.5 sm:px-3 sm:py-2 rounded-xl bg-blue-600/30 text-blue-300 hover:bg-blue-600/50 border border-blue-400/40 text-xs font-bold flex items-center gap-1.5 transition-all"
            >
              <FileText className="w-3.5 h-3.5" />
              <span>Notes PDF</span>
            </button>
          )}

          {/* Close Player */}
          <button
            onClick={onClose}
            className="p-1.5 sm:p-2 rounded-xl bg-white/10 hover:bg-red-500/80 text-white transition-colors"
            title="Close Player"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Main Video Display Area */}
      <div className="relative flex-1 flex items-center justify-center bg-black overflow-hidden">
        {(loading || statusMessage) && !errorState && (
          <div className="absolute inset-0 z-20 flex items-center justify-center p-4 pointer-events-none">
            <div className="flex flex-col items-center gap-3 text-stone-300 bg-black/80 px-5 py-4 rounded-2xl border border-white/10 backdrop-blur-sm">
              <Loader2 className="w-9 h-9 text-blue-500 animate-spin" />
              <p className="text-xs sm:text-sm font-semibold tracking-wide text-center">
                {statusMessage || 'Connecting Lecture Video Stream...'}
              </p>
            </div>
          </div>
        )}

        {errorState && playerMode === 'native' && (
          <div className="absolute inset-0 z-20 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
            <div className="w-full max-w-md flex flex-col items-center gap-3 p-6 text-center bg-[#0d1018]/95 border border-white/15 rounded-3xl shadow-2xl">
              <AlertCircle className={`w-10 h-10 ${requiresAuth ? 'text-amber-400' : 'text-red-400'}`} />
              {errorState.status !== undefined && errorState.status > 0 && (
                <span className="px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-red-500/15 text-red-300 border border-red-500/30">
                  Status Code: {errorState.status}
                </span>
              )}
              <p className="text-white font-bold text-sm sm:text-base break-words">{errorState.reason}</p>
              {errorState.detail && (
                <p className="text-xs text-stone-400 break-words leading-relaxed">{errorState.detail}</p>
              )}
              <div className="flex flex-wrap items-center justify-center gap-2 mt-2">
                <button
                  onClick={handleManualRetry}
                  className="px-5 py-2.5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-lg transition-colors"
                >
                  <RefreshCw className="w-4 h-4" />
                  Retry
                </button>
                {requiresAuth && onOpenLogin && (
                  <button
                    onClick={onOpenLogin}
                    className="px-5 py-2.5 bg-white hover:bg-zinc-100 text-[#07080c] rounded-xl text-xs font-bold flex items-center gap-2 shadow-lg transition-colors"
                  >
                    <LogIn className="w-4 h-4" />
                    {sessionId ? 'Switch Account' : 'Sign In'}
                  </button>
                )}
                {videoData?.player_url && (
                  <button
                    onClick={() => {
                      setErrorState(null);
                      setPlayerMode('iframe');
                    }}
                    className="px-5 py-2.5 bg-white/10 hover:bg-white/20 text-white rounded-xl text-xs font-bold flex items-center gap-2 border border-white/15 transition-colors"
                  >
                    <Tv className="w-4 h-4" />
                    Cloud Web Player
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 1. YouTube Player */}
        {ytVideoId ? (
          <iframe
            src={`https://www.youtube.com/embed/${ytVideoId}?autoplay=1&rel=0&modestbranding=1`}
            title={currentTitle}
            className="w-full h-full border-0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
          />
        ) : playerMode === 'iframe' && videoData?.player_url ? (
          /* 2. Embedded Cloud Web Player */
          <iframe
            src={videoData.player_url}
            title={currentTitle}
            className="w-full h-full border-0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
          />
        ) : (
          /* 3. Native HLS / MP4 HTML5 Video Player */
          <video
            ref={videoRef}
            onClick={togglePlay}
            onLoadedMetadata={handleLoadedMetadata}
            onCanPlay={handleCanPlay}
            onTimeUpdate={handleTimeUpdate}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onError={handleNativeVideoError}
            className="w-full h-full object-contain cursor-pointer"
            playsInline
          />
        )}
      </div>

      {/* Bottom Controls Bar (Visible in Native mode) */}
      {!ytVideoId && playerMode === 'native' && !errorState && !loading && (
        <div
          className={`absolute bottom-0 inset-x-0 z-30 bg-gradient-to-t from-black/95 via-black/70 to-transparent p-4 sm:p-6 transition-opacity duration-300 ${
            showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        >
          {/* Progress Slider */}
          <div className="relative mb-3 group flex items-center">
            <input
              type="range"
              min="0"
              max={duration || 100}
              value={currentTime}
              onChange={handleSeek}
              className="w-full h-1.5 bg-white/20 rounded-lg appearance-none cursor-pointer accent-blue-500 group-hover:h-2.5 transition-all"
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            {/* Play, Skip, Prev, Next */}
            <div className="flex items-center gap-1.5 sm:gap-3">
              {hasPrev && onPrevVideo && (
                <button
                  onClick={onPrevVideo}
                  className="p-1.5 sm:p-2 text-stone-300 hover:text-white rounded-lg transition-colors"
                  title="Previous Lecture"
                >
                  <ChevronLeft className="w-5 h-5" />
                </button>
              )}

              <button
                onClick={togglePlay}
                className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-blue-600 hover:bg-blue-500 text-white flex items-center justify-center transition-transform active:scale-95 shadow-[0_0_15px_rgba(37,99,235,0.4)]"
              >
                {isPlaying ? <Pause className="w-4 h-4 sm:w-5 sm:h-5" /> : <Play className="w-4 h-4 sm:w-5 sm:h-5 ml-0.5" />}
              </button>

              {hasNext && onNextVideo && (
                <button
                  onClick={onNextVideo}
                  className="p-1.5 sm:p-2 text-stone-300 hover:text-white rounded-lg transition-colors"
                  title="Next Lecture"
                >
                  <ChevronRight className="w-5 h-5" />
                </button>
              )}

              <button
                onClick={() => handleSkip(-10)}
                className="p-1.5 sm:p-2 text-stone-300 hover:text-white transition-colors"
                title="Rewind 10s"
              >
                <RotateCcw className="w-4 h-4" />
              </button>

              <button
                onClick={() => handleSkip(10)}
                className="p-1.5 sm:p-2 text-stone-300 hover:text-white transition-colors"
                title="Forward 10s"
              >
                <RotateCw className="w-4 h-4" />
              </button>

              {/* Volume */}
              <div className="hidden sm:flex items-center gap-2 ml-2">
                <button onClick={toggleMute} className="text-stone-300 hover:text-white">
                  {isMuted || volume === 0 ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                </button>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  className="w-16 h-1 bg-white/20 rounded accent-blue-500 cursor-pointer"
                />
              </div>

              {/* Time display */}
              <span className="text-[11px] sm:text-xs font-mono text-stone-300 ml-1 sm:ml-2">
                {formatTime(currentTime)} / {formatTime(duration)}
              </span>
            </div>

            {/* Right: Quality, Speed, Fullscreen */}
            <div className="flex items-center gap-2 sm:gap-3 relative">
              {/* Settings Dropdown Button */}
              <button
                onClick={() => setShowSettingsMenu(!showSettingsMenu)}
                className={`p-1.5 sm:px-2.5 sm:py-2 rounded-xl border border-white/10 transition-colors flex items-center gap-1.5 text-xs font-bold ${
                  showSettingsMenu ? 'bg-blue-600 text-white' : 'bg-white/5 text-stone-300 hover:text-white'
                }`}
                title="Quality & Playback Speed"
              >
                <Settings className="w-4 h-4" />
                <span className="hidden sm:inline">{selectedQualityLabel}</span>
                <span className="hidden md:inline text-stone-400">• {playbackSpeed}x</span>
              </button>

              {/* Settings Menu Popup */}
              {showSettingsMenu && (
                <div className="absolute bottom-12 right-0 bg-[#160d24] border border-blue-500/30 rounded-2xl p-4 shadow-2xl z-40 w-60 max-h-80 overflow-y-auto text-xs text-stone-200 animate-slideUp">
                  {/* Speed */}
                  <p className="font-bold text-white mb-2 pb-1 border-b border-white/10">Speed</p>
                  <div className="grid grid-cols-3 gap-1.5 mb-4">
                    {[0.75, 1, 1.25, 1.5, 1.75, 2].map((s) => (
                      <button
                        key={s}
                        onClick={() => handleSpeedChange(s)}
                        className={`py-1 rounded-lg text-center font-bold ${
                          playbackSpeed === s
                            ? 'bg-blue-600 text-white'
                            : 'bg-white/5 hover:bg-white/10 text-stone-300'
                        }`}
                      >
                        {s}x
                      </button>
                    ))}
                  </div>

                  {/* Quality Selector */}
                  <p className="font-bold text-white mb-2 pb-1 border-b border-white/10">Quality</p>
                  {hlsLevels.length > 1 || (hlsLevels.length === 1 && normalizedUrlQualities.length <= 1) ? (
                    <div className="space-y-1">
                      <button
                        onClick={() => handleHlsLevelChange(-1, 'Auto')}
                        className={`w-full py-1.5 px-2.5 rounded-lg text-left font-bold flex items-center justify-between ${
                          selectedHlsLevel === -1
                            ? 'bg-blue-600 text-white'
                            : 'bg-white/5 hover:bg-white/10 text-stone-300'
                        }`}
                      >
                        <span>Auto</span>
                        {selectedHlsLevel === -1 && <span className="text-[10px]">Active</span>}
                      </button>
                      {hlsLevels.map((lvl) => (
                        <button
                          key={lvl.index}
                          onClick={() => handleHlsLevelChange(lvl.index, lvl.label)}
                          className={`w-full py-1.5 px-2.5 rounded-lg text-left font-bold flex items-center justify-between ${
                            selectedHlsLevel === lvl.index
                              ? 'bg-blue-600 text-white'
                              : 'bg-white/5 hover:bg-white/10 text-stone-300'
                          }`}
                        >
                          <span>{lvl.label}</span>
                          {selectedHlsLevel === lvl.index && <span className="text-[10px]">Active</span>}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="space-y-1">
                      {normalizedUrlQualities.length > 0 ? (
                        normalizedUrlQualities.map((q) => {
                          const isActive =
                            selectedQualityLabel.toLowerCase() === q.label.toLowerCase() &&
                            selectedQualityUrl === q.url;
                          return (
                            <button
                              key={`${q.label}_${q.url}`}
                              onClick={() => handleQualityUrlChange(q.url, q.label)}
                              className={`w-full py-1.5 px-2.5 rounded-lg text-left font-bold flex items-center justify-between ${
                                isActive
                                  ? 'bg-blue-600 text-white'
                                  : 'bg-white/5 hover:bg-white/10 text-stone-300'
                              }`}
                            >
                              <span>{q.label}</span>
                              {isActive && <span className="text-[10px]">Active</span>}
                            </button>
                          );
                        })
                      ) : (
                        <button
                          onClick={() => setShowSettingsMenu(false)}
                          className="w-full py-1.5 px-2.5 rounded-lg text-left font-bold flex items-center justify-between bg-blue-600 text-white"
                        >
                          <span>Auto</span>
                          <span className="text-[10px]">Active</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Fullscreen Toggle */}
              <button
                onClick={toggleFullscreen}
                className="p-1.5 sm:p-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-stone-300 hover:text-white transition-colors"
                title="Fullscreen"
              >
                {isFullscreen ? <Minimize className="w-4 h-4" /> : <Maximize className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
