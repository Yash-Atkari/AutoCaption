import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Download,
  KeyRound,
  RotateCcw,
  Sparkles,
  Upload,
  Video,
  X,
} from 'lucide-react';
import { DEFAULT_CAPTION_OPTIONS } from '../shared/captionStyle.js';
import { CaptionTimeline } from './components/CaptionTimeline';
import { TranscriptEditor } from './components/TranscriptEditor';
import { VideoPreview } from './components/VideoPreview';
import type { CaptionOptions, CaptionSegment, VideoMeta } from './types';

const API_KEY_STORAGE = 'autocaption_gemini_api_key';

export function App() {
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string>('');
  const [videoId, setVideoId] = useState<string | null>(null);
  const [videoMeta, setVideoMeta] = useState<VideoMeta>({
    width: 1920,
    height: 1080,
    duration: 0,
  });

  const [segments, setSegments] = useState<CaptionSegment[]>([]);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null);
  const [captionOptions, setCaptionOptions] = useState<CaptionOptions>(() => ({
    ...DEFAULT_CAPTION_OPTIONS,
  }));
  const [isAdjustingStyle, setIsAdjustingStyle] = useState(false);
  const adjustTimerRef = useRef<number | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);

  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [hasEnvKey, setHasEnvKey] = useState<boolean>(false);
  const [customApiKey, setCustomApiKey] = useState<string>(() => {
    try {
      return localStorage.getItem(API_KEY_STORAGE) || '';
    } catch {
      return '';
    }
  });
  const [showKeyInput, setShowKeyInput] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.json())
      .then((data) => {
        setHasEnvKey(Boolean(data?.hasEnvKey));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    return () => {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    };
  }, [videoUrl]);

  // Spacebar play/pause when not typing in an input
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || !videoUrl) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
      e.preventDefault();
      const video = videoRef.current;
      if (!video) return;
      if (video.paused || video.ended) {
        video.play().catch(() => {});
      } else {
        video.pause();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [videoUrl]);

  const handleSelectFile = useCallback(
    (file: File | undefined | null) => {
      if (!file) return;
      if (!file.type.startsWith('video/') && !/\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(file.name)) {
        setError('Please select a valid video file (MP4, MOV, WebM, or MKV).');
        return;
      }

      if (videoUrl) URL.revokeObjectURL(videoUrl);
      const nextUrl = URL.createObjectURL(file);

      setVideoFile(file);
      setVideoUrl(nextUrl);
      setVideoId(null);
      setSegments([]);
      setSelectedSegmentId(null);
      setCurrentTime(0);
      setIsPlaying(false);
      setError(null);
    },
    [videoUrl]
  );

  const saveApiKey = (val: string) => {
    setCustomApiKey(val);
    try {
      if (val.trim()) {
        localStorage.setItem(API_KEY_STORAGE, val.trim());
      } else {
        localStorage.removeItem(API_KEY_STORAGE);
      }
    } catch {
      // ignore storage quota errors
    }
  };

  const hasApiKey = Boolean(customApiKey.trim()) || hasEnvKey;

  const readErrorMessage = async (res: Response, fallback: string): Promise<string> => {
    const data = await res.json().catch(() => null);
    if (data && typeof data.error === 'string' && data.error.trim()) {
      return data.error;
    }
    if (res.status === 413) {
      return 'Video file exceeds the 600 MB upload limit.';
    }
    if (res.status === 502 || res.status === 504) {
      return 'Server connection timed out or restarted during processing. Please try again.';
    }
    return `${fallback} (HTTP ${res.status})`;
  };

  const handleGenerateCaptions = async () => {
    if (!videoFile || isTranscribing || isExporting) return;

    if (!hasApiKey) {
      setShowKeyInput(true);
      setError('Add your Gemini API key above (or in .env) to generate captions.');
      return;
    }

    setError(null);
    setIsTranscribing(true);

    try {
      const formData = new FormData();
      formData.append('video', videoFile);

      const headers: Record<string, string> = {};
      if (customApiKey.trim()) {
        headers['x-gemini-api-key'] = customApiKey.trim();
      }

      const res = await fetch('/api/transcribe', {
        method: 'POST',
        headers,
        body: formData,
      });

      if (!res.ok) {
        throw new Error(await readErrorMessage(res, 'Failed to transcribe video.'));
      }

      const data = await res.json().catch(() => ({}));
      setVideoId(data.videoId || null);
      if (data.width && data.height) {
        setVideoMeta((prev) => ({
          width: data.width,
          height: data.height,
          duration: data.duration || prev.duration,
        }));
      }
      setSegments(Array.isArray(data.segments) ? data.segments : []);
      setSelectedSegmentId(null);
    } catch (err) {
      if (err instanceof TypeError) {
        setError('Network error while uploading video. Check your connection and try again.');
      } else {
        setError(err instanceof Error ? err.message : 'Transcription failed.');
      }
    } finally {
      setIsTranscribing(false);
    }
  };

  const handleDownloadVideo = async () => {
    if (!videoFile || isExporting || isTranscribing) return;

    setError(null);
    setIsExporting(true);
    setExportProgress(0);

    try {
      let startRes: Response | null = null;

      if (videoId) {
        startRes = await fetch('/api/export', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ videoId, segments, captionOptions }),
        });

        // Fall back to direct upload if server session expired
        if (startRes.status === 404) {
          startRes = null;
        }
      }

      if (!startRes) {
        const formData = new FormData();
        formData.append('video', videoFile);
        formData.append('segments', JSON.stringify(segments));
        formData.append('captionOptions', JSON.stringify(captionOptions));
        startRes = await fetch('/api/export', {
          method: 'POST',
          body: formData,
        });
      }

      if (!startRes.ok) {
        throw new Error(await readErrorMessage(startRes, 'Failed to start video export.'));
      }

      const startData = await startRes.json().catch(() => ({}));
      const jobId = startData?.jobId;
      if (!jobId) {
        throw new Error('Server did not return an export job ID.');
      }

      // Poll export status so long videos & mobile networks never hit proxy request timeouts
      let consecutivePollErrors = 0;
      let downloadUrl: string | null = null;
      let downloadFilename: string | null = null;

      while (true) {
        await new Promise((r) => setTimeout(r, 1200));
        let statusRes: Response;
        try {
          statusRes = await fetch(`/api/export/${encodeURIComponent(jobId)}/status`, {
            cache: 'no-store',
          });
          consecutivePollErrors = 0;
        } catch (pollErr) {
          consecutivePollErrors += 1;
          if (consecutivePollErrors >= 5) {
            throw new Error(
              pollErr instanceof Error
                ? `Lost connection while checking export status: ${pollErr.message}`
                : 'Lost connection while exporting video.'
            );
          }
          continue;
        }

        if (!statusRes.ok) {
          throw new Error(await readErrorMessage(statusRes, 'Failed to check export status.'));
        }

        const statusData = await statusRes.json().catch(() => null);
        if (!statusData) {
          throw new Error('Invalid status response from server.');
        }

        if (typeof statusData.progress === 'number') {
          setExportProgress(statusData.progress);
        }

        if (statusData.status === 'error') {
          throw new Error(statusData.error || 'Video export failed on server.');
        }

        if (statusData.status === 'done' && statusData.downloadUrl) {
          downloadUrl = statusData.downloadUrl;
          downloadFilename = statusData.filename || null;
          break;
        }
      }

      if (!downloadUrl) {
        throw new Error('Export completed without a download URL.');
      }

      // Stream the finished MP4 directly via native browser download (zero JS Blob RAM usage on mobile)
      const baseName = videoFile.name.replace(/\.[^.]+$/, '') || 'video';
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = downloadFilename || `${baseName}-captioned.mp4`;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      if (err instanceof TypeError) {
        setError('Network error during export. Please check your connection and try again.');
      } else {
        setError(err instanceof Error ? err.message : 'Export failed.');
      }
    } finally {
      setIsExporting(false);
      setExportProgress(null);
    }
  };

  const handleSeekTo = (time: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = time;
    setCurrentTime(time);
  };

  const triggerPreviewPulse = () => {
    setIsAdjustingStyle(true);
    if (adjustTimerRef.current) {
      window.clearTimeout(adjustTimerRef.current);
    }
    adjustTimerRef.current = window.setTimeout(() => {
      setIsAdjustingStyle(false);
    }, 1200);
  };

  const updateCaptionOptions = (patch: Partial<CaptionOptions>) => {
    setCaptionOptions((prev) => ({ ...prev, ...patch }));
    triggerPreviewPulse();
  };

  const isDefaultStyle =
    captionOptions.sizeScale === DEFAULT_CAPTION_OPTIONS.sizeScale &&
    captionOptions.verticalPosition === DEFAULT_CAPTION_OPTIONS.verticalPosition &&
    captionOptions.horizontalOffset === DEFAULT_CAPTION_OPTIONS.horizontalOffset;

  return (
    <div
      className="min-h-screen bg-zinc-950 text-zinc-100"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        const file = e.dataTransfer.files?.[0];
        if (file) handleSelectFile(file);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*"
        className="hidden"
        onChange={(e) => {
          handleSelectFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />

      {/* Minimal Header */}
      <header className="border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-zinc-950">
              <Video className="h-4 w-4" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-white">AutoCaption</span>
            {videoFile && (
              <span className="hidden max-w-[240px] truncate rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-xs text-zinc-400 sm:inline-block">
                {videoFile.name}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowKeyInput((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-white cursor-pointer"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  hasApiKey ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              <KeyRound className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Gemini Key</span>
            </button>

            {videoFile && (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isTranscribing || isExporting}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
              >
                <Upload className="h-3.5 w-3.5" />
                Change video
              </button>
            )}
          </div>
        </div>

        {/* Optional inline API key drawer */}
        {showKeyInput && (
          <div className="border-t border-zinc-800/80 bg-zinc-900/70">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
              <div className="flex flex-1 items-center gap-2 min-w-[220px]">
                <input
                  type="password"
                  value={customApiKey}
                  onChange={(e) => saveApiKey(e.target.value)}
                  placeholder={
                    hasEnvKey
                      ? 'Using GEMINI_API_KEY from .env (paste here to override)'
                      : 'Paste your Gemini API key (AIza...)'
                  }
                  className="w-full max-w-md rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowKeyInput(false)}
                  className="rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-white cursor-pointer"
                >
                  Done
                </button>
              </div>
              <p className="text-xs text-zinc-500">
                Stored only in your browser&apos;s localStorage or server `.env`.
              </p>
            </div>
          </div>
        )}
      </header>

      <main className="mx-auto max-w-7xl px-4 py-5 sm:px-6">
        {error && (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
            <div className="flex items-center gap-2.5">
              <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              className="rounded-md p-1 text-red-300 hover:bg-red-500/20 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {!videoFile ? (
          /* Clean Upload Landing State */
          <div className="flex min-h-[72vh] items-center justify-center">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={`group flex w-full max-w-xl flex-col items-center justify-center gap-4 rounded-2xl border border-dashed px-6 py-16 text-center transition cursor-pointer ${
                isDragging
                  ? 'border-white bg-zinc-900'
                  : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-600 hover:bg-zinc-900/70'
              }`}
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-zinc-700/80 bg-zinc-900 text-zinc-200 transition group-hover:scale-105 group-hover:border-zinc-500">
                <Upload className="h-5 w-5" />
              </div>
              <div className="space-y-1.5">
                <p className="text-base font-semibold text-white">Upload a video</p>
                <p className="text-sm text-zinc-400">
                  Drag and drop an MP4, MOV, WebM, or MKV file, or click to browse
                </p>
              </div>
            </button>
          </div>
        ) : (
          /* Main Responsive Workspace */
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left / Video Preview + Primary Actions */}
            <div className="flex flex-col gap-3 lg:col-span-7">
              <VideoPreview
                videoUrl={videoUrl}
                videoMeta={videoMeta}
                segments={segments}
                captionOptions={captionOptions}
                onChangeCaptionOptions={setCaptionOptions}
                showFallbackPreview={isAdjustingStyle}
                currentTime={currentTime}
                isPlaying={isPlaying}
                onTimeUpdate={setCurrentTime}
                onPlayStateChange={setIsPlaying}
                onMetadataLoaded={setVideoMeta}
                videoRef={videoRef}
              />

              {segments.length > 0 && (
                <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 px-3.5 py-2.5">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-zinc-300">
                      Caption size &amp; position
                      <span className="ml-2 font-normal text-zinc-500 hidden sm:inline">
                        (or drag caption on video)
                      </span>
                    </span>
                    <button
                      type="button"
                      disabled={isDefaultStyle}
                      onClick={() => {
                        setCaptionOptions({ ...DEFAULT_CAPTION_OPTIONS });
                        triggerPreviewPulse();
                      }}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-35 cursor-pointer"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Reset
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px] text-zinc-400">
                        <span>Size</span>
                        <span className="font-mono text-zinc-300 tabular-nums">
                          {Math.round(captionOptions.sizeScale * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.6}
                        max={1.8}
                        step={0.05}
                        value={captionOptions.sizeScale}
                        onChange={(e) =>
                          updateCaptionOptions({ sizeScale: Number(e.target.value) })
                        }
                        className="h-1.5 w-full cursor-pointer accent-white"
                      />
                    </label>

                    <label className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px] text-zinc-400">
                        <span>Vertical (Y)</span>
                        <span className="font-mono text-zinc-300 tabular-nums">
                          {captionOptions.verticalPosition.toFixed(1)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={2}
                        max={90}
                        step={0.5}
                        value={captionOptions.verticalPosition}
                        onChange={(e) =>
                          updateCaptionOptions({ verticalPosition: Number(e.target.value) })
                        }
                        className="h-1.5 w-full cursor-pointer accent-white"
                      />
                    </label>

                    <label className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[11px] text-zinc-400">
                        <span>Horizontal (X)</span>
                        <span className="font-mono text-zinc-300 tabular-nums">
                          {captionOptions.horizontalOffset === 0
                            ? 'center'
                            : `${captionOptions.horizontalOffset > 0 ? '+' : ''}${captionOptions.horizontalOffset.toFixed(1)}%`}
                        </span>
                      </div>
                      <input
                        type="range"
                        min={-35}
                        max={35}
                        step={0.5}
                        value={captionOptions.horizontalOffset}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          updateCaptionOptions({
                            horizontalOffset: Math.abs(v) < 1 ? 0 : v,
                          });
                        }}
                        className="h-1.5 w-full cursor-pointer accent-white"
                      />
                    </label>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={handleGenerateCaptions}
                  disabled={isTranscribing || isExporting}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none cursor-pointer"
                >
                  {isTranscribing ? (
                    <>
                      <span className="h-4 w-4 animate-spin rounded-full border-2 border-zinc-400 border-t-zinc-950" />
                      Generating Captions…
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-4 w-4" />
                      Generate Captions
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleDownloadVideo}
                  disabled={isExporting || isTranscribing}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:border-zinc-500 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none cursor-pointer"
                >
                  {isExporting ? (
                    <>
                      <span className="h-4 w-4 animate-spin rounded-full border-2 border-zinc-500 border-t-white" />
                      {exportProgress !== null && exportProgress > 0
                        ? `Exporting Video… ${exportProgress}%`
                        : 'Exporting Video…'}
                    </>
                  ) : (
                    <>
                      <Download className="h-4 w-4" />
                      Download Video
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Right / Editable Transcript Panel */}
            <div className="lg:col-span-5">
              <TranscriptEditor
                segments={segments}
                currentTime={currentTime}
                duration={videoMeta.duration}
                isTranscribing={isTranscribing}
                selectedSegmentId={selectedSegmentId}
                onSelectSegment={setSelectedSegmentId}
                onChangeSegments={setSegments}
                onSeekTo={handleSeekTo}
              />
            </div>

            {/* Bottom / Interactive Draggable Caption Timeline */}
            <div className="lg:col-span-12">
              <CaptionTimeline
                videoUrl={videoUrl}
                duration={videoMeta.duration}
                aspectRatio={
                  videoMeta.height > 0 ? videoMeta.width / videoMeta.height : 16 / 9
                }
                currentTime={currentTime}
                isPlaying={isPlaying}
                isTranscribing={isTranscribing}
                segments={segments}
                selectedSegmentId={selectedSegmentId}
                onSelectSegment={setSelectedSegmentId}
                onChangeSegments={setSegments}
                onSeekTo={handleSeekTo}
              />
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export default App;
