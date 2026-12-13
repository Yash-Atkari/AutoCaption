import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pause, Play, Volume2, VolumeX } from 'lucide-react';
import {
  DEFAULT_CAPTION_OPTIONS,
  formatTimestamp,
  getCaptionMetrics,
  normalizeCaptionText,
} from '../../shared/captionStyle.js';
import type { CaptionOptions, CaptionSegment, VideoMeta } from '../types';

interface VideoPreviewProps {
  videoUrl: string;
  videoMeta: VideoMeta;
  segments: CaptionSegment[];
  captionOptions?: CaptionOptions;
  onChangeCaptionOptions?: (next: CaptionOptions) => void;
  showFallbackPreview?: boolean;
  currentTime: number;
  isPlaying: boolean;
  onTimeUpdate: (time: number) => void;
  onPlayStateChange: (playing: boolean) => void;
  onMetadataLoaded: (meta: VideoMeta) => void;
  videoRef: React.RefObject<HTMLVideoElement | null>;
}

export const VideoPreview: React.FC<VideoPreviewProps> = ({
  videoUrl,
  videoMeta,
  segments,
  captionOptions = DEFAULT_CAPTION_OPTIONS,
  onChangeCaptionOptions,
  showFallbackPreview = false,
  currentTime,
  isPlaying,
  onTimeUpdate,
  onPlayStateChange,
  onMetadataLoaded,
  videoRef,
}) => {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 640,
    height: 360,
  });
  const [isMuted, setIsMuted] = useState(false);
  const [isDraggingCaption, setIsDraggingCaption] = useState(false);

  // Measure outer stage so the inner video frame matches the exact native aspect ratio
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };

    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // High-frequency sync during playback so captions switch cleanly on the exact beat
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isPlaying) return;

    let rafId = 0;
    const tick = () => {
      if (video && !video.paused && !video.ended) {
        onTimeUpdate(video.currentTime);
        rafId = requestAnimationFrame(tick);
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, onTimeUpdate, videoRef]);

  const frameBox = useMemo(() => {
    const vw = Math.max(1, videoMeta.width || 1920);
    const vh = Math.max(1, videoMeta.height || 1080);
    const scale = Math.min(stageSize.width / vw, stageSize.height / vh);
    return {
      width: Math.max(1, Math.floor(vw * scale)),
      height: Math.max(1, Math.floor(vh * scale)),
      scale: Math.max(0.05, scale),
    };
  }, [stageSize.width, stageSize.height, videoMeta.width, videoMeta.height]);

  const activeSegment = useMemo(() => {
    const exact = segments.find(
      (seg) => currentTime >= seg.start && currentTime <= seg.end && normalizeCaptionText(seg.text).length > 0
    );
    if (exact) return exact;
    if (showFallbackPreview) {
      return segments.find((seg) => normalizeCaptionText(seg.text).length > 0);
    }
    return undefined;
  }, [segments, currentTime, showFallbackPreview]);

  const activeText = activeSegment ? normalizeCaptionText(activeSegment.text) : '';

  const captionStyle = useMemo(() => {
    const metrics = getCaptionMetrics(videoMeta.width, videoMeta.height, captionOptions);
    const s = frameBox.scale;

    // Fit strictly onto a single line even if a user manually types a longer phrase
    let effectiveNativeFontSize = metrics.fontSize;
    if (activeText && typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.font = `${metrics.fontWeight} ${metrics.fontSize}px ${metrics.fontFamily}`;
        const measuredW = ctx.measureText(activeText).width;
        if (measuredW > metrics.maxTextWidth && measuredW > 0) {
          effectiveNativeFontSize = Math.max(
            9,
            Math.floor(metrics.fontSize * (metrics.maxTextWidth / measuredW))
          );
        }
      }
    }

    const effectiveNativeLineHeight = Math.round(effectiveNativeFontSize * 1.24);
    const scaledHeightApprox = effectiveNativeLineHeight * s + metrics.paddingY * 2 * s;
    const clampedBottomPx = Math.max(
      4,
      Math.min(frameBox.height - scaledHeightApprox - 4, metrics.bottomOffset * s)
    );

    return {
      fontSize: `${Math.max(8, effectiveNativeFontSize * s)}px`,
      lineHeight: `${Math.max(10, effectiveNativeLineHeight * s)}px`,
      padding: `${Math.max(2, metrics.paddingY * s)}px ${Math.max(5, metrics.paddingX * s)}px`,
      borderRadius: `${Math.max(2, metrics.borderRadius * s)}px`,
      bottom: `${clampedBottomPx}px`,
      leftOffsetPx: metrics.xOffsetPx * s,
      maxWidth: `${Math.max(100, metrics.maxBoxWidth * s)}px`,
      letterSpacing: `${metrics.letterSpacingEm}em`,
      backgroundColor: `rgba(0, 0, 0, ${metrics.backgroundOpacity})`,
      color: metrics.textColor,
      fontFamily: metrics.fontFamily,
      fontWeight: metrics.fontWeight,
    };
  }, [videoMeta.width, videoMeta.height, frameBox.scale, frameBox.height, activeText, captionOptions]);

  const handleCaptionPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!onChangeCaptionOptions) return;
    e.stopPropagation();
    e.preventDefault();

    const startX = e.clientX;
    const startY = e.clientY;
    const startH = captionOptions.horizontalOffset;
    const startV = captionOptions.verticalPosition;

    setIsDraggingCaption(true);

    const onMove = (ev: PointerEvent) => {
      const dxPct = ((ev.clientX - startX) / Math.max(1, frameBox.width)) * 100;
      const dyPct = ((startY - ev.clientY) / Math.max(1, frameBox.height)) * 100;

      const rawH = startH + dxPct;
      const nextH = Math.abs(rawH) < 1.8 ? 0 : Math.max(-35, Math.min(35, rawH));
      const nextV = Math.max(2, Math.min(90, startV + dyPct));

      onChangeCaptionOptions({
        ...captionOptions,
        verticalPosition: Number(nextV.toFixed(1)),
        horizontalOffset: Number(nextH.toFixed(1)),
      });
    };

    const onUp = () => {
      setIsDraggingCaption(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setIsMuted(video.muted);
  };

  const handleScrub = (clientX: number) => {
    const bar = scrubberRef.current;
    const video = videoRef.current;
    if (!bar || !video || !videoMeta.duration) return;
    const rect = bar.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const nextTime = ratio * videoMeta.duration;
    video.currentTime = nextTime;
    onTimeUpdate(nextTime);
  };

  const progressPct =
    videoMeta.duration > 0 ? Math.min(100, (currentTime / videoMeta.duration) * 100) : 0;

  return (
    <div className="flex flex-col gap-3">
      {/* Stage */}
      <div
        ref={stageRef}
        className="relative flex h-[42vh] min-h-[240px] w-full items-center justify-center overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-950 sm:h-[48vh]"
      >
        <div
          onClick={togglePlay}
          style={{ width: frameBox.width, height: frameBox.height }}
          className="relative cursor-pointer overflow-hidden bg-black shadow-2xl"
        >
          <video
            ref={videoRef}
            src={videoUrl}
            playsInline
            preload="metadata"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              onMetadataLoaded({
                width: v.videoWidth || 1920,
                height: v.videoHeight || 1080,
                duration: v.duration || 0,
              });
            }}
            onTimeUpdate={(e) => onTimeUpdate(e.currentTarget.currentTime)}
            onPlay={() => onPlayStateChange(true)}
            onPause={() => onPlayStateChange(false)}
            onEnded={() => onPlayStateChange(false)}
            className="h-full w-full object-contain"
          />

          {/* Subtle center guide while dragging */}
          {isDraggingCaption && captionOptions.horizontalOffset === 0 && (
            <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 border-l border-dashed border-white/40" />
          )}

          {/* Live synchronized caption matching reference styling (draggable to reposition) */}
          {activeSegment && (
            <div
              onPointerDown={handleCaptionPointerDown}
              onClick={(e) => e.stopPropagation()}
              title={onChangeCaptionOptions ? 'Drag to reposition caption' : undefined}
              className={`absolute flex -translate-x-1/2 justify-center text-center ${
                onChangeCaptionOptions
                  ? 'pointer-events-auto cursor-grab active:cursor-grabbing'
                  : 'pointer-events-none'
              }`}
              style={{
                left: `calc(50% + ${captionStyle.leftOffsetPx}px)`,
                bottom: captionStyle.bottom,
                maxWidth: captionStyle.maxWidth,
                width: 'max-content',
              }}
            >
              <div
                style={{
                  fontSize: captionStyle.fontSize,
                  lineHeight: captionStyle.lineHeight,
                  padding: captionStyle.padding,
                  borderRadius: captionStyle.borderRadius,
                  backgroundColor: captionStyle.backgroundColor,
                  color: captionStyle.color,
                  fontFamily: captionStyle.fontFamily,
                  fontWeight: captionStyle.fontWeight,
                  letterSpacing: captionStyle.letterSpacing,
                }}
                className={`select-none whitespace-nowrap transition-shadow ${
                  isDraggingCaption ? 'ring-1 ring-white/50' : 'hover:ring-1 hover:ring-white/25'
                }`}
              >
                {activeText}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Unobtrusive transport bar below the video frame so bottom captions remain completely visible */}
      <div className="flex items-center gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/70 px-3.5 py-2.5">
        <button
          type="button"
          onClick={togglePlay}
          aria-label={isPlaying ? 'Pause' : 'Play'}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-950 transition hover:bg-white cursor-pointer"
        >
          {isPlaying ? <Pause className="h-4 w-4 fill-current" /> : <Play className="h-4 w-4 fill-current ml-0.5" />}
        </button>

        <span className="w-16 shrink-0 font-mono text-xs text-zinc-300 tabular-nums">
          {formatTimestamp(currentTime)}
        </span>

        {/* Interactive scrubber with subtle caption presence ticks */}
        <div
          ref={scrubberRef}
          onClick={(e) => handleScrub(e.clientX)}
          className="group relative flex h-6 flex-1 cursor-pointer items-center"
        >
          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-zinc-800 transition-all group-hover:h-2">
            {videoMeta.duration > 0 &&
              segments.map((seg) => {
                const left = Math.max(0, (seg.start / videoMeta.duration) * 100);
                const width = Math.max(0.4, ((seg.end - seg.start) / videoMeta.duration) * 100);
                return (
                  <div
                    key={seg.id}
                    style={{ left: `${left}%`, width: `${width}%` }}
                    className="absolute inset-y-0 bg-zinc-500/45"
                  />
                );
              })}
            <div
              style={{ width: `${progressPct}%` }}
              className="absolute inset-y-0 left-0 rounded-full bg-white"
            />
          </div>
          <div
            style={{ left: `${progressPct}%` }}
            className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white opacity-0 shadow transition-opacity group-hover:opacity-100"
          />
        </div>

        <span className="w-16 shrink-0 text-right font-mono text-xs text-zinc-500 tabular-nums">
          {formatTimestamp(videoMeta.duration)}
        </span>

        <button
          type="button"
          onClick={toggleMute}
          aria-label={isMuted ? 'Unmute' : 'Mute'}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 cursor-pointer"
        >
          {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
        </button>
      </div>
    </div>
  );
};
