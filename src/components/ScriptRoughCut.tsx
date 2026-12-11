import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Check,
  Download,
  FileVideo2,
  Play,
  Plus,
  Scissors,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';

interface SourceClip {
  id: string;
  name: string;
  duration: number;
  file: File;
  url: string;
}

interface TakeCandidate {
  id: string;
  clipId: string;
  lineIndex: number;
  start: number;
  end: number;
  completeness: number;
  clarity: number;
  audioQuality: number;
  matchConfidence: number;
  notes: string;
}

interface ScriptLine {
  id: string;
  text: string;
  candidates: TakeCandidate[];
  selectedCandidateId: string;
  start: number;
  end: number;
  included: boolean;
}

interface ScriptRoughCutProps {
  apiKey: string;
}

const scoreTake = (take: TakeCandidate) =>
  take.completeness * 0.3 +
  take.clarity * 0.25 +
  take.audioQuality * 0.25 +
  take.matchConfidence * 0.2;

const timeLabel = (seconds: number) => {
  const mins = Math.floor(seconds / 60);
  const secs = (seconds % 60).toFixed(1).padStart(4, '0');
  return `${mins}:${secs}`;
};

const splitScriptLines = (script: string) =>
  script
    .split(/\r?\n/)
    .flatMap((paragraph) => paragraph.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g) || [paragraph])
    .map((text) => text.trim())
    .filter(Boolean);

const blankLines = (script: string): ScriptLine[] =>
  splitScriptLines(script).map((text, index) => ({
      id: `line-${index}`,
      text,
      candidates: [],
      selectedCandidateId: '',
      start: 0,
      end: 0,
      included: true,
    }));

export const ScriptRoughCut: React.FC<ScriptRoughCutProps> = ({ apiKey }) => {
  const [script, setScript] = useState('');
  const [files, setFiles] = useState<SourceClip[]>([]);
  const [lines, setLines] = useState<ScriptLine[]>([]);
  const [sessionId, setSessionId] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [removeFillers, setRemoveFillers] = useState(true);
  const [activeLineId, setActiveLineId] = useState('');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const filesRef = useRef(files);
  filesRef.current = files;

  const clipsById = useMemo(() => new Map(files.map((clip) => [clip.id, clip])), [files]);
  const activeLine = lines.find((line) => line.id === activeLineId) ?? lines.find((line) => line.included);
  const activeTake = activeLine?.candidates.find(
    (candidate) => candidate.id === activeLine.selectedCandidateId
  );
  const activeClip = activeTake ? clipsById.get(activeTake.clipId) : undefined;
  const missingCount = lines.filter((line) => line.candidates.length === 0).length;
  const includedCount = lines.filter((line) => line.included && line.selectedCandidateId).length;
  const unmatchedClips = files.filter(
    (clip) => !lines.some((line) => line.candidates.some((take) => take.clipId === clip.id))
  );

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !activeClip || !activeTake) return;
    if (video.src !== activeClip.url) {
      video.src = activeClip.url;
      video.load();
    }
    const seek = () => {
      video.currentTime = activeTake.start;
    };
    if (video.readyState >= 1) seek();
    else video.addEventListener('loadedmetadata', seek, { once: true });
    return () => video.removeEventListener('loadedmetadata', seek);
  }, [activeClip, activeTake]);

  useEffect(
    () => () => filesRef.current.forEach((clip) => URL.revokeObjectURL(clip.url)),
    []
  );

  const addFiles = (selected: FileList | File[]) => {
    const valid = Array.from(selected).filter(
      (file) =>
        file.type.startsWith('video/') ||
        /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(file.name)
    );
    if (valid.length !== selected.length) {
      setError('Some selected files were skipped because they are not supported video clips.');
    } else {
      setError('');
    }
    setFiles((current) => {
      const additions = valid
        .filter((file) => !current.some((clip) => clip.name === file.name && clip.file.size === file.size))
        .map((file) => ({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: file.name,
          duration: 0,
          file,
          url: URL.createObjectURL(file),
        }));
      return [...current, ...additions];
    });
  };

  const removeFile = (id: string) => {
    setFiles((current) => {
      const removed = current.find((clip) => clip.id === id);
      if (removed) URL.revokeObjectURL(removed.url);
      return current.filter((clip) => clip.id !== id);
    });
  };

  const analyze = async () => {
    if (!script.trim() || files.length === 0 || isAnalyzing) return;
    setError('');
    setIsAnalyzing(true);
    setSessionId('');
    const baseLines = blankLines(script);
    setLines(baseLines);
    setActiveLineId(baseLines[0]?.id || '');

    try {
      setProgress('Preparing your script and clips…');
      const sessionResponse = await fetch('/api/rough-cut/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ script }),
      });
      const sessionData = await sessionResponse.json().catch(() => ({}));
      if (!sessionResponse.ok) throw new Error(sessionData.error || 'Could not start rough-cut analysis.');
      setSessionId(sessionData.sessionId);
      const scriptLines = Array.isArray(sessionData.scriptLines) ? sessionData.scriptLines : [];
      const normalizedLines = blankLines(scriptLines.join('\n'));
      setLines(normalizedLines);
      setActiveLineId(normalizedLines[0]?.id || '');

      const allCandidates: TakeCandidate[] = [];
      for (let index = 0; index < files.length; index++) {
        const clip = files[index];
        setProgress(`Transcribing and matching clip ${index + 1} of ${files.length}: ${clip.name}`);
        const formData = new FormData();
        formData.append('clip', clip.file);
        const headers: Record<string, string> = {};
        if (apiKey.trim()) headers['x-gemini-api-key'] = apiKey.trim();
        const response = await fetch(`/api/rough-cut/sessions/${sessionData.sessionId}/clips`, {
          method: 'POST',
          headers,
          body: formData,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `Could not analyze ${clip.name}.`);
        const analyzedClip = { ...clip, duration: Number(data.clip?.duration) || 0 };
        setFiles((current) =>
          current.map((item) => (item.id === clip.id ? analyzedClip : item))
        );
        allCandidates.push(...(Array.isArray(data.candidates) ? data.candidates : []));

        setLines((current) =>
          current.map((line, lineIndex) => {
            const candidates = allCandidates
              .filter((candidate) => candidate.lineIndex === lineIndex)
              .sort((a, b) => scoreTake(b) - scoreTake(a));
            const best = candidates[0];
            return {
              ...line,
              candidates,
              selectedCandidateId: best?.id || '',
              start: best?.start ?? 0,
              end: best?.end ?? 0,
            };
          })
        );
      }
      setProgress('Analysis complete. Review the selected takes and trims below.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Rough-cut analysis failed.');
      setProgress('Analysis stopped. Completed clip matches are still available to review.');
    } finally {
      setIsAnalyzing(false);
    }
  };

  const selectTake = (lineId: string, candidateId: string) => {
    setLines((current) =>
      current.map((line) => {
        if (line.id !== lineId) return line;
        const take = line.candidates.find((candidate) => candidate.id === candidateId);
        return {
          ...line,
          selectedCandidateId: candidateId,
          start: take?.start ?? line.start,
          end: take?.end ?? line.end,
        };
      })
    );
    setActiveLineId(lineId);
  };

  const updateTrim = (lineId: string, field: 'start' | 'end', value: number) => {
    setLines((current) =>
      current.map((line) =>
        line.id === lineId
          ? { ...line, [field]: Number.isFinite(value) ? Math.max(0, value) : 0 }
          : line
      )
    );
  };

  const moveLine = (index: number, direction: -1 | 1) => {
    const destination = index + direction;
    if (destination < 0 || destination >= lines.length) return;
    setLines((current) => {
      const next = [...current];
      [next[index], next[destination]] = [next[destination], next[index]];
      return next;
    });
  };

  const previewTake = (line: ScriptLine) => {
    setActiveLineId(line.id);
    const seekAndPlay = () => {
      const video = videoRef.current;
      if (!video) return;
      if (video.readyState < 1) {
        video.addEventListener('loadedmetadata', seekAndPlay, { once: true });
        return;
      }
      video.currentTime = line.start;
      video.play().catch(() => {});
    };
    requestAnimationFrame(seekAndPlay);
  };

  const exportCut = async () => {
    if (!sessionId || includedCount === 0 || isExporting) return;
    setError('');
    setIsExporting(true);
    setProgress('Rendering your rough cut with FFmpeg…');
    try {
      const response = await fetch('/api/rough-cut/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          removeFillers,
          segments: lines
            .filter((line) => line.included && line.selectedCandidateId)
            .map((line) => {
              const take = line.candidates.find(
                (candidate) => candidate.id === line.selectedCandidateId
              );
              return { clipId: take?.clipId, start: line.start, end: line.end };
            }),
        }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Could not export the rough cut.');
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'script-rough-cut.mp4';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setProgress('Your rough cut is ready and downloaded.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Rough-cut export failed.');
    } finally {
      setIsExporting(false);
    }
  };

  const startOver = () => {
    setLines([]);
    setSessionId('');
    setProgress('');
    setActiveLineId('');
    setError('');
  };

  return (
    <div className="space-y-5">
      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
          <span>{error}</span>
        </div>
      )}

      <div className="grid gap-5 lg:grid-cols-12">
        <section className="space-y-4 lg:col-span-5">
          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h1 className="text-sm font-semibold text-white">Script Rough Cut</h1>
                <p className="mt-1 text-xs text-zinc-500">Paste the story in order; clips can say it differently.</p>
              </div>
              <Scissors className="h-4 w-4 text-zinc-500" />
            </div>
            <textarea
              value={script}
              onChange={(event) => setScript(event.target.value)}
              placeholder={'Paste your complete video script…\n\nOne line per sentence or beat. Spoken wording can differ.'}
              disabled={isAnalyzing || Boolean(sessionId)}
              className="min-h-44 w-full resize-y rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2.5 text-sm leading-6 text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none disabled:opacity-70"
            />
          </div>

          <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-zinc-100">Raw clips</h2>
                <p className="mt-1 text-xs text-zinc-500">Retakes are welcome; Gemini compares each take.</p>
              </div>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isAnalyzing || Boolean(sessionId)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" /> Add clips
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="video/*,.mkv,.avi"
                multiple
                className="hidden"
                onChange={(event) => {
                  if (event.target.files) addFiles(event.target.files);
                  event.target.value = '';
                }}
              />
            </div>
            {files.length === 0 ? (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  addFiles(event.dataTransfer.files);
                }}
                className="flex w-full flex-col items-center gap-2 rounded-lg border border-dashed border-zinc-700 px-4 py-7 text-center hover:border-zinc-500"
              >
                <Upload className="h-5 w-5 text-zinc-400" />
                <span className="text-sm text-zinc-300">Drop multiple clips or browse</span>
                <span className="text-xs text-zinc-600">MP4, MOV, WebM, MKV</span>
              </button>
            ) : (
              <div className="max-h-56 space-y-2 overflow-auto">
                {files.map((clip) => (
                  <div
                    key={clip.id}
                    className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-2"
                  >
                    <FileVideo2 className="h-4 w-4 shrink-0 text-zinc-500" />
                    <span className="min-w-0 flex-1 truncate text-xs text-zinc-300">{clip.name}</span>
                    {clip.duration > 0 && (
                      <span className="text-[11px] text-zinc-600">{timeLabel(clip.duration)}</span>
                    )}
                    {!sessionId && (
                      <button
                        type="button"
                        aria-label={`Remove ${clip.name}`}
                        onClick={() => removeFile(clip.id)}
                        className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!sessionId ? (
              <button
                type="button"
                onClick={analyze}
                disabled={!script.trim() || files.length === 0 || isAnalyzing}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isAnalyzing ? (
                  <span className="h-4 w-4 animate-spin rounded-full border-2 border-zinc-400 border-t-zinc-950" />
                ) : (
                  <Sparkles className="h-4 w-4" />
                )}
                {isAnalyzing ? 'Analyzing clips…' : 'Analyze & align'}
              </button>
            ) : (
              <button
                type="button"
                onClick={startOver}
                disabled={isAnalyzing || isExporting}
                className="rounded-xl border border-zinc-700 px-4 py-2.5 text-sm text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
              >
                Start over
              </button>
            )}
            {progress && <p className="w-full text-xs text-zinc-400">{progress}</p>}
          </div>
        </section>

        <section className="space-y-4 lg:col-span-7">
          <div className="overflow-hidden rounded-xl border border-zinc-800/80 bg-black">
            {activeClip ? (
              <video
                ref={videoRef}
                key={activeClip.id}
                src={activeClip.url}
                controls
                playsInline
                preload="metadata"
                onTimeUpdate={(event) => {
                  if (activeLine && event.currentTarget.currentTime >= activeLine.end) {
                    event.currentTarget.pause();
                  }
                }}
                className="aspect-video max-h-[50vh] w-full bg-black object-contain"
              />
            ) : (
              <div className="flex aspect-video max-h-[50vh] flex-col items-center justify-center gap-2 text-zinc-600">
                <Play className="h-6 w-6" />
                <span className="text-sm">Analyze clips to preview selected takes</span>
              </div>
            )}
          </div>

          {lines.length > 0 && (
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 px-4 py-3">
                <div>
                  <h2 className="text-sm font-semibold text-white">Editable timeline</h2>
                  <p className="mt-1 text-xs text-zinc-500">
                    {includedCount} of {lines.length} script lines selected · exported in this order
                    {missingCount > 0 && <span className="text-amber-400"> · {missingCount} missing</span>}
                  </p>
                </div>
                <label className="flex items-center gap-2 text-xs text-zinc-400">
                  <input
                    type="checkbox"
                    checked={removeFillers}
                    onChange={(event) => setRemoveFillers(event.target.checked)}
                    className="accent-white"
                  />
                  Remove filler words
                </label>
              </div>
              <div className="max-h-[55vh] space-y-2 overflow-y-auto p-3">
                {lines.map((line, index) => {
                  const take = line.candidates.find(
                    (candidate) => candidate.id === line.selectedCandidateId
                  );
                  const clip = take ? clipsById.get(take.clipId) : undefined;
                  const isActive = line.id === (activeLine?.id || '');
                  return (
                    <div
                      key={line.id}
                      onClick={() => setActiveLineId(line.id)}
                      className={`rounded-lg border p-3 ${
                        line.candidates.length === 0
                          ? 'border-amber-500/20 bg-amber-500/[0.03]'
                          : isActive
                            ? 'border-zinc-600 bg-zinc-800/60'
                            : 'border-zinc-800 bg-zinc-950/50'
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        <span className="mt-0.5 w-6 shrink-0 text-right font-mono text-[11px] text-zinc-600">
                          {String(index + 1).padStart(2, '0')}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm leading-5 text-zinc-200">{line.text}</p>
                          {line.candidates.length === 0 ? (
                            <p className="mt-2 text-xs text-amber-400">No matching spoken passage found</p>
                          ) : (
                            <>
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                <select
                                  value={line.selectedCandidateId}
                                  onChange={(event) => selectTake(line.id, event.target.value)}
                                  onClick={(event) => event.stopPropagation()}
                                  className="max-w-full rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 focus:outline-none"
                                  aria-label={`Choose take for script line ${index + 1}`}
                                >
                                  {line.candidates.map((candidate) => {
                                    const candidateClip = clipsById.get(candidate.clipId);
                                    return (
                                      <option key={candidate.id} value={candidate.id}>
                                        {(candidateClip?.name || 'Clip')} · {timeLabel(candidate.start)} ·{' '}
                                        {Math.round(scoreTake(candidate) * 100)}% take score
                                      </option>
                                    );
                                  })}
                                </select>
                                {clip && (
                                  <span className="text-[11px] text-zinc-500">
                                    {clip.name} · completeness {Math.round(take!.completeness * 100)}% ·
                                    clarity {Math.round(take!.clarity * 100)}% · audio{' '}
                                    {Math.round(take!.audioQuality * 100)}%
                                  </span>
                                )}
                              </div>
                              {take?.notes && (
                                <p className="mt-1 text-[11px] text-zinc-500">{take.notes}</p>
                              )}
                              <div className="mt-2 flex flex-wrap items-center gap-2">
                                <span className="text-[11px] text-zinc-500">Trim</span>
                                <input
                                  type="number"
                                  min={0}
                                  max={clip?.duration}
                                  step={0.05}
                                  value={line.start.toFixed(2)}
                                  onClick={(event) => event.stopPropagation()}
                                  onChange={(event) =>
                                    updateTrim(line.id, 'start', Number(event.target.value))
                                  }
                                  aria-label={`Start trim for line ${index + 1}`}
                                  className="w-[82px] rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-300"
                                />
                                <span className="text-xs text-zinc-600">to</span>
                                <input
                                  type="number"
                                  min={0}
                                  max={clip?.duration}
                                  step={0.05}
                                  value={line.end.toFixed(2)}
                                  onClick={(event) => event.stopPropagation()}
                                  onChange={(event) =>
                                    updateTrim(line.id, 'end', Number(event.target.value))
                                  }
                                  aria-label={`End trim for line ${index + 1}`}
                                  className="w-[82px] rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono text-xs text-zinc-300"
                                />
                                <button
                                  type="button"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    previewTake(line);
                                  }}
                                  className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-white"
                                >
                                  <Play className="h-3 w-3 fill-current" /> Preview
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              moveLine(index, -1);
                            }}
                            disabled={index === 0}
                            aria-label="Move line up"
                            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-white disabled:opacity-20"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              moveLine(index, 1);
                            }}
                            disabled={index === lines.length - 1}
                            aria-label="Move line down"
                            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-white disabled:opacity-20"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.stopPropagation();
                              setLines((current) =>
                                current.map((item) =>
                                  item.id === line.id ? { ...item, included: !item.included } : item
                                )
                              );
                            }}
                            aria-label={line.included ? 'Remove from cut' : 'Add to cut'}
                            title={line.included ? 'Remove from cut' : 'Add to cut'}
                            className={`rounded p-1 ${
                              line.included ? 'text-emerald-500 hover:bg-zinc-800' : 'text-zinc-600 hover:bg-zinc-800'
                            }`}
                          >
                            {line.included ? <Check className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 px-4 py-3">
                <p className="max-w-md text-xs text-zinc-500">
                  {missingCount > 0
                    ? 'Missing lines and unmatched clips are listed below. Export includes selected lines only.'
                    : 'Short conversational pauses are kept; long gaps are tightened during export.'}
                </p>
                <button
                  type="button"
                  onClick={exportCut}
                  disabled={!sessionId || includedCount === 0 || isExporting || isAnalyzing}
                  className="inline-flex items-center gap-2 rounded-lg bg-white px-3.5 py-2 text-xs font-semibold text-zinc-950 hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {isExporting ? (
                    <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-zinc-400 border-t-zinc-950" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  {isExporting ? 'Rendering…' : 'Render & download'}
                </button>
              </div>
            </div>
          )}

          {unmatchedClips.length > 0 && lines.length > 0 && (
            <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-4 py-3">
              <h3 className="text-xs font-semibold text-zinc-300">Unmatched clips</h3>
              <p className="mt-1 text-xs text-zinc-500">
                These clips did not match any script line and will not be included automatically.
              </p>
              <ul className="mt-2 space-y-1">
                {unmatchedClips.map((clip) => (
                  <li key={clip.id} className="text-xs text-zinc-400">{clip.name}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
