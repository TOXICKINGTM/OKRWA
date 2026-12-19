import React, { useState } from 'react';
import { Play, Bookmark, Check } from 'lucide-react';
import type { Batch } from '../types.ts';
import { APP_ICON, APP_ICON_DIRECT, extractDirectImageUrl } from '../utils/helpers.ts';

interface BatchCardProps {
  batch: Batch;
  isEnrolled: boolean;
  isUnlocked?: boolean;
  onToggleEnroll: (batchId: string | number) => void;
  onOpenBatch: (batch: Batch) => void;
  index: number;
}

export const BatchCard: React.FC<BatchCardProps> = ({
  batch,
  isEnrolled,
  isUnlocked = false,
  onToggleEnroll,
  onOpenBatch,
  index
}) => {
  const [imgStage, setImgStage] = useState<'primary' | 'direct' | 'failed'>('primary');
  const [iconSrc, setIconSrc] = useState<string>(APP_ICON);

  React.useEffect(() => {
    setImgStage('primary');
  }, [batch.thumbnail]);

  const directThumbUrl = extractDirectImageUrl(batch.thumbnail);
  const activeThumbSrc = imgStage === 'direct' ? directThumbUrl || '' : batch.thumbnail;
  const hasRealThumb = Boolean(activeThumbSrc && activeThumbSrc.trim() !== '' && imgStage !== 'failed');
  const isWarmAccent = index % 2 === 0;

  const handleEnrollClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onToggleEnroll(batch.id);
  };

  const handleStudyClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onOpenBatch(batch);
  };

  return (
    <article
      onClick={() => onOpenBatch(batch)}
      className={`front-card ${
        isWarmAccent ? 'front-card-warm' : 'front-card-cool'
      } w-full min-w-0 rounded-[20px] p-3.5 sm:p-4 flex flex-col cursor-pointer`}
    >
      {/* Top Kicker Row */}
      <div className="flex items-center justify-between gap-2 mb-3 px-0.5">
        <div className="flex items-center gap-2 min-w-0">
          <span
            aria-hidden="true"
            className={`w-3 h-[2px] shrink-0 ${
              isWarmAccent ? 'bg-rose-400' : 'bg-blue-400'
            }`}
          />
          <span className="text-[11px] font-bold tracking-[0.16em] uppercase text-zinc-400 truncate">
            {batch.tag ? `RWA • ${batch.tag}` : 'ROJGAR WITH ANKIT'}
          </span>
        </div>

        <button
          type="button"
          onClick={handleEnrollClick}
          className={`inline-flex items-center gap-1 text-[11px] font-semibold tracking-wide transition-colors px-2 py-1 rounded-lg whitespace-nowrap shrink-0 ${
            isUnlocked
              ? 'text-emerald-400 bg-emerald-500/10'
              : isEnrolled
              ? 'text-blue-300 bg-blue-500/10'
              : 'text-zinc-500 hover:text-zinc-200'
          }`}
          title={
            isUnlocked
              ? 'Permanently Unlocked (Tap to unpin)'
              : isEnrolled
              ? 'Remove from Saved Batches'
              : 'Save Batch'
          }
        >
          {isUnlocked || isEnrolled ? <Check className="w-3 h-3" /> : <Bookmark className="w-3 h-3" />}
          <span>{isUnlocked ? 'Unlocked' : isEnrolled ? 'Saved' : 'Save'}</span>
        </button>
      </div>

      {/* 16:9 Thumbnail Frame */}
      <div className="relative w-full aspect-[16/9] rounded-xl overflow-hidden bg-white/[0.04]">
        {hasRealThumb ? (
          <img
            src={activeThumbSrc}
            alt={batch.title}
            loading="lazy"
            decoding="async"
            width={480}
            height={270}
            referrerPolicy="no-referrer"
            onError={() => {
              if (imgStage === 'primary' && directThumbUrl) {
                setImgStage('direct');
              } else {
                setImgStage('failed');
              }
            }}
            className="w-full h-full object-cover"
          />
        ) : (
          <div className="w-full h-full bg-white flex items-center justify-center p-4">
            <img
              src={iconSrc}
              alt={batch.title}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onError={() => {
                if (iconSrc !== APP_ICON_DIRECT) setIconSrc(APP_ICON_DIRECT);
              }}
              className="h-full max-h-32 w-auto object-contain"
            />
          </div>
        )}
      </div>

      {/* Centered Clean Batch Title */}
      <h3 className="w-full text-white font-semibold text-sm sm:text-[15px] leading-snug text-center break-words line-clamp-3 mt-4 mb-4 px-1 flex-1 flex items-center justify-center">
        {batch.title}
      </h3>

      {/* Solid White "Enter Batch" CTA Button */}
      <button
        type="button"
        onClick={handleStudyClick}
        className="w-full py-3 px-4 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] font-bold text-sm flex items-center justify-center gap-2 transition-transform active:scale-[0.98] mt-auto whitespace-nowrap"
      >
        <Play className="w-3.5 h-3.5 fill-current" />
        <span>Enter Batch</span>
      </button>
    </article>
  );
};
