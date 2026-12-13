import React, { useEffect, useRef, useState } from 'react';
import { Play, Plus, Scissors, Trash2 } from 'lucide-react';
import { formatTimestamp, parseTimestamp } from '../../shared/captionStyle.js';
import type { CaptionSegment } from '../types';

interface TranscriptEditorProps {
  segments: CaptionSegment[];
  currentTime: number;
  duration: number;
  isTranscribing: boolean;
  selectedSegmentId?: string | null;
  onSelectSegment?: (id: string | null) => void;
  onChangeSegments: (next: CaptionSegment[]) => void;
  onSeekTo: (time: number) => void;
}

interface TimestampInputProps {
  value: number;
  maxDuration: number;
  ariaLabel: string;
  onCommit: (nextSeconds: number) => void;
}

const TimestampInput: React.FC<TimestampInputProps> = ({
  value,
  maxDuration,
  ariaLabel,
  onCommit,
}) => {
  const [draft, setDraft] = useState(() => formatTimestamp(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setDraft(formatTimestamp(value));
    }
  }, [value, focused]);

  const commit = () => {
    setFocused(false);
    const parsed = parseTimestamp(draft);
    if (parsed === null) {
      setDraft(formatTimestamp(value));
      return;
    }
    const clamped =
      maxDuration > 0 ? Math.max(0, Math.min(parsed, maxDuration)) : Math.max(0, parsed);
    const rounded = Number(clamped.toFixed(2));
    onCommit(rounded);
    setDraft(formatTimestamp(rounded));
  };

  return (
    <input
      type="text"
      aria-label={ariaLabel}
      value={draft}
      onFocus={() => setFocused(true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          setDraft(formatTimestamp(value));
          setFocused(false);
          e.currentTarget.blur();
        }
      }}
      className="w-[74px] rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-center font-mono text-xs text-zinc-300 tabular-nums transition focus:border-zinc-500 focus:text-white focus:outline-none"
    />
  );
};

export const TranscriptEditor: React.FC<TranscriptEditorProps> = ({
  segments,
  currentTime,
  duration,
  isTranscribing,
  selectedSegmentId = null,
  onSelectSegment,
  onChangeSegments,
  onSeekTo,
}) => {
  const activeRowRef = useRef<HTMLDivElement | null>(null);
  const [editingRowId, setEditingRowId] = useState<string | null>(null);

  const activeSegmentId = segments.find(
    (s) => currentTime >= s.start && currentTime <= s.end
  )?.id;

  const highlightedId = selectedSegmentId ?? activeSegmentId;

  useEffect(() => {
    if (!highlightedId || editingRowId) return;
    activeRowRef.current?.scrollIntoView({
      block: 'nearest',
      behavior: 'smooth',
    });
  }, [highlightedId, editingRowId]);

  const updateSegment = (id: string, patch: Partial<CaptionSegment>) => {
    const next = segments.map((seg) => {
      if (seg.id !== id) return seg;
      const updated = { ...seg, ...patch };
      if (updated.end <= updated.start) {
        updated.end = Number((updated.start + 0.2).toFixed(2));
      }
      return updated;
    });
    onChangeSegments(next);
  };

  const deleteSegment = (id: string) => {
    onChangeSegments(segments.filter((seg) => seg.id !== id));
  };

  const splitSegment = (id: string) => {
    const idx = segments.findIndex((s) => s.id === id);
    if (idx === -1) return;
    const seg = segments[idx];
    const words = seg.text.trim().split(/\s+/).filter(Boolean);
    if (words.length < 2) return;

    const midWord = Math.ceil(words.length / 2);
    const leftText = words.slice(0, midWord).join(' ').toLowerCase();
    const rightText = words.slice(midWord).join(' ').toLowerCase();
    const ratio = leftText.length / Math.max(1, leftText.length + rightText.length);
    const midTime = Number((seg.start + (seg.end - seg.start) * ratio).toFixed(2));

    const first: CaptionSegment = {
      ...seg,
      end: Math.max(Number((seg.start + 0.12).toFixed(2)), midTime),
      text: leftText,
    };
    const second: CaptionSegment = {
      id: `seg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      start: first.end,
      end: Math.max(Number((first.end + 0.15).toFixed(2)), seg.end),
      text: rightText,
    };

    const next = [...segments];
    next.splice(idx, 1, first, second);
    onChangeSegments(next);
  };

  const addSegment = () => {
    const lastEnd = segments.length > 0 ? segments[segments.length - 1].end : 0;
    const start = Number(Math.min(Math.max(0, currentTime || lastEnd), Math.max(0, duration - 0.5)).toFixed(2));
    const end = Number(
      (duration > 0 ? Math.min(duration, start + 1.8) : start + 1.8).toFixed(2)
    );
    const newSeg: CaptionSegment = {
      id: `seg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      start,
      end: Math.max(start + 0.3, end),
      text: '',
    };
    const next = [...segments, newSeg].sort((a, b) => a.start - b.start);
    onChangeSegments(next);
  };

  return (
    <div className="flex h-full min-h-[340px] flex-col rounded-xl border border-zinc-800/80 bg-zinc-900/50 lg:h-[calc(48vh+60px)]">
      <div className="flex items-center justify-between border-b border-zinc-800/80 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-sm font-semibold text-zinc-100">Transcript</h2>
          <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-xs font-medium text-zinc-400 tabular-nums">
            {segments.length}
          </span>
        </div>
        <button
          type="button"
          onClick={addSegment}
          disabled={isTranscribing}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700/80 bg-zinc-800/70 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 hover:text-white disabled:opacity-40 cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" />
          Add phrase
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {isTranscribing ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 py-12 text-center">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-zinc-700 border-t-white" />
            <div className="space-y-1">
              <p className="text-sm font-medium text-zinc-200">Transcribing speech with Gemini…</p>
              <p className="text-xs text-zinc-500">Extracting audio and syncing phrase timestamps</p>
            </div>
          </div>
        ) : segments.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 py-12 text-center">
            <p className="text-sm text-zinc-400">No captions yet</p>
            <p className="max-w-xs text-xs text-zinc-500">
              Click <span className="text-zinc-300 font-medium">Generate Captions</span> to transcribe automatically, or add a phrase manually.
            </p>
          </div>
        ) : (
          segments.map((seg) => {
            const isActive = seg.id === activeSegmentId;
            const isSelected = seg.id === selectedSegmentId;
            const isHighlighted = seg.id === highlightedId;
            return (
              <div
                key={seg.id}
                ref={isHighlighted ? activeRowRef : undefined}
                onClick={() => onSelectSegment?.(seg.id)}
                className={`group rounded-xl border p-2.5 transition ${
                  isSelected
                    ? 'border-amber-400/80 bg-zinc-800/85'
                    : isActive
                      ? 'border-zinc-500/80 bg-zinc-800/75'
                      : 'border-zinc-800/80 bg-zinc-950/60 hover:border-zinc-700/80'
                }`}
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onSeekTo(seg.start)}
                      title="Jump to start"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-white cursor-pointer"
                    >
                      <Play className="h-3 w-3 fill-current" />
                    </button>
                    <TimestampInput
                      value={seg.start}
                      maxDuration={duration}
                      ariaLabel="Start timestamp"
                      onCommit={(start) => updateSegment(seg.id, { start })}
                    />
                    <span className="text-xs text-zinc-600">→</span>
                    <TimestampInput
                      value={seg.end}
                      maxDuration={duration}
                      ariaLabel="End timestamp"
                      onCommit={(end) => updateSegment(seg.id, { end })}
                    />
                  </div>

                  <div className="flex items-center gap-1">
                    {seg.text.trim().split(/\s+/).filter(Boolean).length >= 2 && (
                      <button
                        type="button"
                        onClick={() => splitSegment(seg.id)}
                        title="Split phrase into two"
                        className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-500 opacity-0 transition hover:bg-zinc-800 hover:text-zinc-200 group-hover:opacity-100 cursor-pointer"
                      >
                        <Scissors className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => deleteSegment(seg.id)}
                      title="Delete phrase"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-500 opacity-70 transition hover:bg-red-500/15 hover:text-red-400 group-hover:opacity-100 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <input
                  type="text"
                  value={seg.text}
                  placeholder="type caption phrase..."
                  onFocus={() => setEditingRowId(seg.id)}
                  onBlur={(e) => {
                    setEditingRowId(null);
                    const lowered = e.target.value.toLowerCase();
                    if (lowered !== seg.text) {
                      updateSegment(seg.id, { text: lowered });
                    }
                  }}
                  onChange={(e) => updateSegment(seg.id, { text: e.target.value })}
                  className="w-full rounded-lg border border-transparent bg-zinc-900/70 px-2.5 py-1.5 text-sm font-medium lowercase text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-700 focus:bg-zinc-950 focus:outline-none"
                />
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
