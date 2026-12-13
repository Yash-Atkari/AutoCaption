import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Film,
  Maximize2,
  Plus,
  Scissors,
  Trash2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { formatTimestamp } from '../../shared/captionStyle.js';
import type { CaptionSegment } from '../types';

interface CaptionTimelineProps {
  videoUrl: string;
  duration: number;
  aspectRatio: number;
  currentTime: number;
  isPlaying: boolean;
  isTranscribing: boolean;
  segments: CaptionSegment[];
  selectedSegmentId: string | null;
  onSelectSegment: (id: string | null) => void;
  onChangeSegments: (next: CaptionSegment[]) => void;
  onSeekTo: (time: number) => void;
}

interface ThumbnailFrame {
  time: number;
  url: string;
}

interface DragState {
  id: string;
  mode: 'move' | 'trim-left' | 'trim-right';
  start: number;
  end: number;
  snapTime: number | null;
}

const MIN_DURATION = 0.15;
const MIN_ZOOM = 18;
const MAX_ZOOM = 240;
const SNAP_PX = 7;

function formatRulerTime(seconds: number, showTenths: boolean): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (showTenths) {
    const secStr = secs.toFixed(1).padStart(4, '0');
    return hrs > 0
      ? `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${secStr}`
      : `${String(mins).padStart(2, '0')}:${secStr}`;
  }
  const wholeSecs = Math.floor(secs);
  return hrs > 0
    ? `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(wholeSecs).padStart(2, '0')}`
    : `${String(mins).padStart(2, '0')}:${String(wholeSecs).padStart(2, '0')}`;
}

function snapValue(
  candidate: number,
  targets: number[],
  thresholdSec: number
): { value: number; snappedTo: number | null } {
  let best = candidate;
  let bestDist = thresholdSec;
  let snappedTo: number | null = null;
  for (const t of targets) {
    const dist = Math.abs(candidate - t);
    if (dist <= bestDist) {
      bestDist = dist;
      best = t;
      snappedTo = t;
    }
  }
  return { value: best, snappedTo };
}

export const CaptionTimeline: React.FC<CaptionTimelineProps> = ({
  videoUrl,
  duration,
  aspectRatio,
  currentTime,
  isPlaying,
  isTranscribing,
  segments,
  selectedSegmentId,
  onSelectSegment,
  onChangeSegments,
  onSeekTo,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackAreaRef = useRef<HTMLDivElement | null>(null);

  const [pxPerSecond, setPxPerSecond] = useState<number>(72);
  const [hasUserZoomed, setHasUserZoomed] = useState(false);
  const [thumbnails, setThumbnails] = useState<ThumbnailFrame[]>([]);
  const [isExtractingThumbs, setIsExtractingThumbs] = useState(false);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [editingInlineId, setEditingInlineId] = useState<string | null>(null);
  const [inlineDraft, setInlineDraft] = useState('');

  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const onChangeSegmentsRef = useRef(onChangeSegments);
  onChangeSegmentsRef.current = onChangeSegments;
  const onSeekToRef = useRef(onSeekTo);
  onSeekToRef.current = onSeekTo;

  // Pick a sensible initial zoom when a new video loads
  useEffect(() => {
    setHasUserZoomed(false);
  }, [videoUrl]);

  useEffect(() => {
    if (hasUserZoomed || duration <= 0) return;
    const containerW = scrollRef.current?.clientWidth || 900;
    const fitZoom = (containerW - 48) / duration;
    // Favor readable caption blocks (at least ~55 px/s for normal clips unless very long)
    const target =
      duration <= 18
        ? Math.max(85, Math.min(130, fitZoom))
        : duration <= 90
          ? Math.max(64, Math.min(96, fitZoom))
          : Math.max(36, Math.min(72, fitZoom));
    setPxPerSecond(Math.round(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, target))));
  }, [duration, hasUserZoomed]);

  // Extract lightweight video filmstrip frames offscreen
  useEffect(() => {
    setThumbnails([]);
    if (!videoUrl || duration <= 0) return;

    let cancelled = false;
    setIsExtractingThumbs(true);

    const hiddenVideo = document.createElement('video');
    hiddenVideo.src = videoUrl;
    hiddenVideo.muted = true;
    hiddenVideo.playsInline = true;
    hiddenVideo.preload = 'auto';

    const canvas = document.createElement('canvas');
    const thumbHeight = 56;
    const safeRatio = Math.max(0.45, Math.min(2.4, aspectRatio || 16 / 9));
    const thumbWidth = Math.max(32, Math.round(thumbHeight * safeRatio));
    canvas.width = thumbWidth;
    canvas.height = thumbHeight;
    const ctx = canvas.getContext('2d');

    const frameCount = Math.min(28, Math.max(8, Math.ceil(duration / 2)));

    const seekTo = (t: number) =>
      new Promise<void>((resolve) => {
        if (cancelled) {
          resolve();
          return;
        }
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          hiddenVideo.removeEventListener('seeked', finish);
          clearTimeout(timer);
          resolve();
        };
        const timer = window.setTimeout(finish, 1200);
        hiddenVideo.addEventListener('seeked', finish, { once: true });
        try {
          hiddenVideo.currentTime = Math.min(Math.max(0, t), Math.max(0, duration - 0.05));
        } catch {
          finish();
        }
      });

    const extract = async () => {
      await new Promise<void>((resolve) => {
        if (hiddenVideo.readyState >= 1) {
          resolve();
          return;
        }
        const onLoaded = () => resolve();
        const timer = window.setTimeout(onLoaded, 2500);
        hiddenVideo.addEventListener(
          'loadeddata',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });

      const collected: ThumbnailFrame[] = [];
      for (let i = 0; i < frameCount; i++) {
        if (cancelled) break;
        const t = ((i + 0.5) / frameCount) * duration;
        await seekTo(t);
        if (cancelled || !ctx) break;
        try {
          ctx.drawImage(hiddenVideo, 0, 0, thumbWidth, thumbHeight);
          const url = canvas.toDataURL('image/jpeg', 0.6);
          collected.push({ time: t, url });
          if (collected.length % 4 === 0 || i === frameCount - 1) {
            setThumbnails([...collected]);
          }
        } catch {
          // Skip frame if video frame isn't ready
        }
      }
      if (!cancelled) {
        setIsExtractingThumbs(false);
      }
    };

    extract().catch(() => {
      if (!cancelled) setIsExtractingThumbs(false);
    });

    return () => {
      cancelled = true;
      hiddenVideo.pause();
      hiddenVideo.removeAttribute('src');
      hiddenVideo.load();
    };
  }, [videoUrl, duration, aspectRatio]);

  // Keep playhead in view during playback
  useEffect(() => {
    if (!isPlaying || dragState || isScrubbing) return;
    const container = scrollRef.current;
    if (!container) return;
    const playheadX = currentTime * pxPerSecond;
    const viewLeft = container.scrollLeft;
    const viewRight = viewLeft + container.clientWidth;
    if (playheadX < viewLeft + 24 || playheadX > viewRight - 48) {
      container.scrollLeft = Math.max(0, playheadX - container.clientWidth * 0.3);
    }
  }, [currentTime, pxPerSecond, isPlaying, dragState, isScrubbing]);

  const timelineWidth = useMemo(() => {
    if (duration <= 0) return 600;
    return Math.max(320, Math.ceil(duration * pxPerSecond));
  }, [duration, pxPerSecond]);

  const rulerTicks = useMemo(() => {
    if (duration <= 0) return [];
    const candidates = [0.5, 1, 2, 5, 10, 15, 30, 60, 120];
    const step = candidates.find((c) => c * pxPerSecond >= 74) ?? 120;
    const showTenths = step < 1;
    const ticks: { time: number; label: string; left: number }[] = [];
    for (let t = 0; t <= duration + 0.001; t += step) {
      const clamped = Math.min(t, duration);
      ticks.push({
        time: clamped,
        label: formatRulerTime(clamped, showTenths),
        left: clamped * pxPerSecond,
      });
      if (t >= duration) break;
    }
    return ticks;
  }, [duration, pxPerSecond]);

  const activePlaybackId = useMemo(
    () => segments.find((s) => currentTime >= s.start && currentTime <= s.end)?.id ?? null,
    [segments, currentTime]
  );

  const selectedSegment = useMemo(
    () => segments.find((s) => s.id === selectedSegmentId) ?? null,
    [segments, selectedSegmentId]
  );

  // Detect overlapping segment pairs so user sees a subtle cue if blocks overlap
  const overlappingIds = useMemo(() => {
    const sorted = [...segments].sort((a, b) => a.start - b.start);
    const ids = new Set<string>();
    for (let i = 0; i < sorted.length - 1; i++) {
      if (sorted[i].end - sorted[i + 1].start > 0.02) {
        ids.add(sorted[i].id);
        ids.add(sorted[i + 1].id);
      }
    }
    return ids;
  }, [segments]);

  const timeFromClientX = (clientX: number) => {
    const el = trackAreaRef.current;
    if (!el || duration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left;
    return Number(Math.max(0, Math.min(duration, x / pxPerSecond)).toFixed(2));
  };

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (duration <= 0 || e.button !== 0) return;
    e.preventDefault();
    setIsScrubbing(true);
    onSeekTo(timeFromClientX(e.clientX));

    const onMove = (ev: PointerEvent) => {
      onSeekToRef.current(timeFromClientX(ev.clientX));
    };
    const onUp = () => {
      setIsScrubbing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startBlockDrag = (
    e: React.PointerEvent<HTMLDivElement>,
    seg: CaptionSegment,
    mode: 'move' | 'trim-left' | 'trim-right'
  ) => {
    if (e.button !== 0 || editingInlineId === seg.id) return;
    e.stopPropagation();
    e.preventDefault();

    const originX = e.clientX;
    const origStart = seg.start;
    const origEnd = seg.end;
    const blockDuration = Math.max(MIN_DURATION, origEnd - origStart);
    const maxDur = duration > 0 ? duration : Math.max(origEnd + 10, 60);
    const snapSec = SNAP_PX / Math.max(1, pxPerSecond);

    const snapTargets: number[] = [0, currentTime];
    if (duration > 0) snapTargets.push(duration);
    for (const other of segmentsRef.current) {
      if (other.id !== seg.id) {
        snapTargets.push(other.start, other.end);
      }
    }

    let hasMoved = false;
    let latestStart = origStart;
    let latestEnd = origEnd;

    onSelectSegment(seg.id);
    setDragState({
      id: seg.id,
      mode,
      start: origStart,
      end: origEnd,
      snapTime: null,
    });

    const onMove = (ev: PointerEvent) => {
      const dxPx = ev.clientX - originX;
      if (Math.abs(dxPx) > 3) {
        hasMoved = true;
      }
      if (!hasMoved) return;

      const deltaSec = dxPx / pxPerSecond;
      let nextStart = origStart;
      let nextEnd = origEnd;
      let snapTime: number | null = null;

      if (mode === 'move') {
        const clamped = Math.max(0, Math.min(maxDur - blockDuration, origStart + deltaSec));
        const leftSnap = snapValue(clamped, snapTargets, snapSec);
        const rightSnap = snapValue(clamped + blockDuration, snapTargets, snapSec);

        if (
          leftSnap.snappedTo !== null &&
          (rightSnap.snappedTo === null ||
            Math.abs(leftSnap.value - clamped) <=
              Math.abs(rightSnap.value - (clamped + blockDuration)))
        ) {
          nextStart = Math.max(0, Math.min(maxDur - blockDuration, leftSnap.value));
          snapTime = leftSnap.snappedTo;
        } else if (rightSnap.snappedTo !== null) {
          nextStart = Math.max(0, Math.min(maxDur - blockDuration, rightSnap.value - blockDuration));
          snapTime = rightSnap.snappedTo;
        } else {
          nextStart = clamped;
        }
        nextStart = Number(nextStart.toFixed(2));
        nextEnd = Number((nextStart + blockDuration).toFixed(2));
      } else if (mode === 'trim-left') {
        const clamped = Math.max(0, Math.min(origEnd - MIN_DURATION, origStart + deltaSec));
        const snapped = snapValue(clamped, snapTargets, snapSec);
        nextStart = Number(
          Math.max(0, Math.min(origEnd - MIN_DURATION, snapped.value)).toFixed(2)
        );
        nextEnd = origEnd;
        snapTime = snapped.snappedTo;
      } else {
        const clamped = Math.max(origStart + MIN_DURATION, Math.min(maxDur, origEnd + deltaSec));
        const snapped = snapValue(clamped, snapTargets, snapSec);
        nextStart = origStart;
        nextEnd = Number(
          Math.max(origStart + MIN_DURATION, Math.min(maxDur, snapped.value)).toFixed(2)
        );
        snapTime = snapped.snappedTo;
      }

      latestStart = nextStart;
      latestEnd = nextEnd;

      setDragState({
        id: seg.id,
        mode,
        start: nextStart,
        end: nextEnd,
        snapTime,
      });

      const updated = segmentsRef.current.map((item) =>
        item.id === seg.id ? { ...item, start: nextStart, end: nextEnd } : item
      );
      onChangeSegmentsRef.current(updated);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setDragState(null);

      if (!hasMoved) {
        // Simple click: jump playhead to caption start so it previews immediately
        onSeekToRef.current(origStart);
      } else {
        // Keep timeline & transcript sorted chronologically after move/trim
        const sorted = [...segmentsRef.current]
          .map((item) =>
            item.id === seg.id ? { ...item, start: latestStart, end: latestEnd } : item
          )
          .sort((a, b) => a.start - b.start);
        onChangeSegmentsRef.current(sorted);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleAddAtPlayhead = () => {
    const start = Number(
      Math.max(0, Math.min(currentTime, Math.max(0, duration - 0.3))).toFixed(2)
    );
    const end = Number(
      (duration > 0 ? Math.min(duration, start + 1.6) : start + 1.6).toFixed(2)
    );
    const newSeg: CaptionSegment = {
      id: `seg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      start,
      end: Math.max(Number((start + 0.3).toFixed(2)), end),
      text: 'new caption',
    };
    const next = [...segments, newSeg].sort((a, b) => a.start - b.start);
    onChangeSegments(next);
    onSelectSegment(newSeg.id);
    setEditingInlineId(newSeg.id);
    setInlineDraft(newSeg.text);
  };

  const handleSplitSelected = () => {
    if (!selectedSegment) return;
    const idx = segments.findIndex((s) => s.id === selectedSegment.id);
    if (idx === -1) return;

    const words = selectedSegment.text.trim().split(/\s+/).filter(Boolean);
    // Split at playhead if playhead sits inside the block, otherwise at midpoint
    const playheadInside =
      currentTime > selectedSegment.start + 0.15 &&
      currentTime < selectedSegment.end - 0.15;
    const splitTime = playheadInside
      ? Number(currentTime.toFixed(2))
      : Number(((selectedSegment.start + selectedSegment.end) / 2).toFixed(2));

    if (splitTime <= selectedSegment.start + 0.1 || splitTime >= selectedSegment.end - 0.1) {
      return;
    }

    let leftText = selectedSegment.text;
    let rightText = selectedSegment.text;
    if (words.length >= 2) {
      const ratio = (splitTime - selectedSegment.start) / Math.max(0.1, selectedSegment.end - selectedSegment.start);
      const midWord = Math.max(1, Math.min(words.length - 1, Math.round(words.length * ratio)));
      leftText = words.slice(0, midWord).join(' ').toLowerCase();
      rightText = words.slice(midWord).join(' ').toLowerCase();
    }

    const first: CaptionSegment = {
      ...selectedSegment,
      end: splitTime,
      text: leftText,
    };
    const second: CaptionSegment = {
      id: `seg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      start: splitTime,
      end: selectedSegment.end,
      text: rightText,
    };

    const next = [...segments];
    next.splice(idx, 1, first, second);
    onChangeSegments(next);
    onSelectSegment(second.id);
  };

  const handleDeleteSelected = () => {
    if (!selectedSegment) return;
    onChangeSegments(segments.filter((s) => s.id !== selectedSegment.id));
    onSelectSegment(null);
  };

  const commitInlineEdit = (id: string) => {
    const cleaned = inlineDraft.toLowerCase();
    onChangeSegments(
      segments.map((s) => (s.id === id ? { ...s, text: cleaned } : s))
    );
    setEditingInlineId(null);
  };

  const handleFitZoom = () => {
    if (duration <= 0) return;
    const containerW = scrollRef.current?.clientWidth || 900;
    const fit = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.floor((containerW - 32) / duration)));
    setHasUserZoomed(true);
    setPxPerSecond(fit);
  };

  const adjustZoom = (factor: number) => {
    setHasUserZoomed(true);
    setPxPerSecond((prev) =>
      Math.round(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, prev * factor)))
    );
  };

  const playheadX = Math.max(0, Math.min(timelineWidth, currentTime * pxPerSecond));

  return (
    <section className="rounded-xl border border-zinc-800/80 bg-zinc-900/60 overflow-hidden">
      {/* Timeline Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-950/60 px-3.5 py-2.5">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
            <Film className="h-3.5 w-3.5 text-amber-400" />
            <span>Timeline</span>
          </div>
          <span className="font-mono text-xs tabular-nums text-zinc-400">
            <span className="text-zinc-100">{formatTimestamp(currentTime)}</span>
            <span className="mx-1 text-zinc-600">/</span>
            <span>{formatTimestamp(duration)}</span>
          </span>
          {selectedSegment && (
            <div className="hidden items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/90 px-2.5 py-1 text-xs md:flex">
              <span className="max-w-[180px] truncate font-medium text-amber-300">
                {selectedSegment.text || 'empty caption'}
              </span>
              <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                {formatTimestamp(selectedSegment.start)} → {formatTimestamp(selectedSegment.end)}
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {selectedSegment && (
            <>
              <button
                type="button"
                onClick={handleSplitSelected}
                disabled={selectedSegment.end - selectedSegment.start < 0.35}
                title="Split selected caption"
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-white disabled:opacity-35 cursor-pointer"
              >
                <Scissors className="h-3 w-3" />
                <span className="hidden sm:inline">Split</span>
              </button>
              <button
                type="button"
                onClick={handleDeleteSelected}
                title="Delete selected caption"
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs font-medium text-zinc-300 transition hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-300 cursor-pointer"
              >
                <Trash2 className="h-3 w-3" />
                <span className="hidden sm:inline">Delete</span>
              </button>
              <div className="mx-1 h-4 w-px bg-zinc-800" />
            </>
          )}

          <button
            type="button"
            onClick={handleAddAtPlayhead}
            disabled={isTranscribing || duration <= 0}
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700/80 bg-zinc-800/80 px-2.5 py-1 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700 disabled:opacity-40 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
            Add at playhead
          </button>

          <div className="mx-1 h-4 w-px bg-zinc-800" />

          <div className="flex items-center rounded-lg border border-zinc-800 bg-zinc-900 p-0.5">
            <button
              type="button"
              onClick={() => adjustZoom(0.75)}
              title="Zoom out"
              className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-white cursor-pointer"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={handleFitZoom}
              title="Fit whole video"
              className="rounded-md px-1.5 py-0.5 font-mono text-[11px] text-zinc-400 transition hover:bg-zinc-800 hover:text-white cursor-pointer"
            >
              <Maximize2 className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => adjustZoom(1.33)}
              title="Zoom in"
              className="rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-white cursor-pointer"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Horizontal Scrollable Tracks */}
      <div
        ref={scrollRef}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            adjustZoom(e.deltaY < 0 ? 1.15 : 0.87);
          }
        }}
        className="relative overflow-x-auto overflow-y-hidden bg-zinc-950/80 select-none"
      >
        <div
          ref={trackAreaRef}
          style={{ width: `${timelineWidth + 32}px` }}
          className="relative px-4 pb-4 pt-1"
        >
          {/* Time Ruler */}
          <div
            onPointerDown={handleRulerPointerDown}
            style={{ width: `${timelineWidth}px` }}
            className="relative h-7 cursor-pointer border-b border-zinc-800/80"
          >
            {rulerTicks.map((tick) => (
              <div
                key={tick.time}
                style={{ left: `${tick.left}px` }}
                className="pointer-events-none absolute bottom-0 flex flex-col items-start"
              >
                <span className="-translate-x-1/2 pb-1 font-mono text-[10px] text-zinc-500 tabular-nums">
                  {tick.label}
                </span>
                <span className="h-1.5 w-px bg-zinc-700" />
              </div>
            ))}
          </div>

          {/* Video Filmstrip Track */}
          <div
            onPointerDown={handleRulerPointerDown}
            style={{ width: `${timelineWidth}px` }}
            className="relative mt-2.5 h-14 cursor-pointer overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900"
          >
            {thumbnails.length > 0 ? (
              <div className="flex h-full w-full">
                {thumbnails.map((frame, i) => (
                  <img
                    key={`${frame.time}_${i}`}
                    src={frame.url}
                    alt=""
                    draggable={false}
                    style={{ width: `${100 / thumbnails.length}%` }}
                    className="h-full shrink-0 object-cover opacity-85"
                  />
                ))}
              </div>
            ) : (
              <div className="flex h-full items-center px-3 text-[11px] text-zinc-500">
                {isExtractingThumbs ? 'Generating video preview strip…' : 'Video track'}
              </div>
            )}
          </div>

          {/* Draggable Captions Track */}
          <div
            style={{ width: `${timelineWidth}px` }}
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                onSelectSegment(null);
              }
            }}
            className="relative mt-2.5 h-12 rounded-lg border border-zinc-800/70 bg-zinc-900/45"
          >
            {segments.length === 0 && !isTranscribing && (
              <div className="pointer-events-none flex h-full items-center px-3 text-xs text-zinc-500">
                Generate captions or click &ldquo;Add at playhead&rdquo; — then drag any caption block across the timeline
              </div>
            )}

            {segments.map((seg) => {
              const leftPx = Math.max(0, seg.start * pxPerSecond);
              const widthPx = Math.max(24, (seg.end - seg.start) * pxPerSecond);
              const isSelected = seg.id === selectedSegmentId;
              const isActivePlayback = seg.id === activePlaybackId;
              const isDraggingThis = dragState?.id === seg.id;
              const hasOverlap = overlappingIds.has(seg.id);
              const isEditingThis = editingInlineId === seg.id;

              return (
                <div
                  key={seg.id}
                  onPointerDown={(e) => startBlockDrag(e, seg, 'move')}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onSelectSegment(seg.id);
                    setEditingInlineId(seg.id);
                    setInlineDraft(seg.text);
                  }}
                  style={{
                    left: `${leftPx}px`,
                    width: `${widthPx}px`,
                  }}
                  title={`${seg.text || '(empty)'} (${formatTimestamp(seg.start)} → ${formatTimestamp(seg.end)})\nDrag to move • Drag edges to trim • Double-click to edit text`}
                  className={`group absolute top-1 bottom-1 flex items-center rounded-md border px-2 transition-colors ${
                    isDraggingThis
                      ? 'z-30 cursor-grabbing border-white bg-[#d9843b] shadow-lg shadow-black/50'
                      : isSelected
                        ? 'z-20 cursor-grab border-white bg-[#cc7d3a] ring-1 ring-white/80'
                        : isActivePlayback
                          ? 'z-10 cursor-grab border-amber-200/80 bg-[#c47737]'
                          : hasOverlap
                            ? 'cursor-grab border-red-400/80 bg-[#a95f2e]'
                            : 'cursor-grab border-[#df9759]/55 bg-[#b86f35] hover:bg-[#c5793c]'
                  }`}
                >
                  {/* Floating live timestamp pill while dragging or trimming */}
                  {isDraggingThis && (
                    <div className="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-white shadow ring-1 ring-zinc-700">
                      {formatTimestamp(dragState.start)} → {formatTimestamp(dragState.end)}
                    </div>
                  )}

                  {/* Left Trim Handle */}
                  <div
                    onPointerDown={(e) => startBlockDrag(e, seg, 'trim-left')}
                    title="Drag left edge to adjust start time"
                    className="absolute inset-y-0 left-0 flex w-2.5 cursor-ew-resize items-center justify-center rounded-l-md hover:bg-black/25"
                  >
                    <span className="h-4 w-0.5 rounded-full bg-white/0 transition group-hover:bg-white/75" />
                  </div>

                  {/* Caption Text */}
                  {isEditingThis ? (
                    <input
                      type="text"
                      autoFocus
                      value={inlineDraft}
                      onPointerDown={(e) => e.stopPropagation()}
                      onChange={(e) => setInlineDraft(e.target.value)}
                      onBlur={() => commitInlineEdit(seg.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          commitInlineEdit(seg.id);
                        } else if (e.key === 'Escape') {
                          setEditingInlineId(null);
                        }
                      }}
                      className="w-full rounded bg-black/40 px-1 py-0.5 text-xs font-medium lowercase text-white focus:outline-none"
                    />
                  ) : (
                    <span className="pointer-events-none w-full truncate px-1 text-xs font-medium text-white drop-shadow-sm">
                      {seg.text || '…'}
                    </span>
                  )}

                  {/* Right Trim Handle */}
                  <div
                    onPointerDown={(e) => startBlockDrag(e, seg, 'trim-right')}
                    title="Drag right edge to adjust end time"
                    className="absolute inset-y-0 right-0 flex w-2.5 cursor-ew-resize items-center justify-center rounded-r-md hover:bg-black/25"
                  >
                    <span className="h-4 w-0.5 rounded-full bg-white/0 transition group-hover:bg-white/75" />
                  </div>
                </div>
              );
            })}
          </div>

          {/* Snap Guide Line */}
          {dragState?.snapTime !== null && dragState?.snapTime !== undefined && (
            <div
              style={{ left: `${16 + dragState.snapTime * pxPerSecond}px` }}
              className="pointer-events-none absolute top-1 bottom-2 z-30 w-px border-l border-dashed border-amber-300"
            />
          )}

          {/* Vertical Playhead Line */}
          {duration > 0 && (
            <div
              style={{ left: `${16 + playheadX}px` }}
              className="pointer-events-none absolute top-1 bottom-2 z-40 -translate-x-1/2"
            >
              <div className="mx-auto h-3 w-2.5 rounded-b-sm bg-white shadow" />
              <div className="mx-auto h-[calc(100%-12px)] w-[2px] bg-white shadow-[0_0_8px_rgba(255,255,255,0.5)]" />
            </div>
          )}
        </div>
      </div>

      {/* Subtle helper footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/70 bg-zinc-950/60 px-3.5 py-1.5 text-[11px] text-zinc-500">
        <span>Drag any caption block along the timeline to move it • Drag block edges to resize duration • Double-click a block to edit text</span>
        {overlappingIds.size > 0 && (
          <span className="text-amber-400">
            Red-outlined captions overlap in time
          </span>
        )}
      </div>
    </section>
  );
};
