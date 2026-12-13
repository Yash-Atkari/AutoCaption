import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { getCaptionMetrics, normalizeCaptionText } from '../shared/captionStyle.js';
import {
  computeCaptionLayout,
  renderCaptionStripPng,
  renderTransparentStripPng,
} from './captionRenderer.js';

const ffprobePath = ffprobeStatic.path;

function parseFfmpegTimeSeconds(line) {
  const match = line.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3]);
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return null;
  return h * 3600 + m * 60 + s;
}

function formatFfmpegFailure(binName, code, signal, stderr) {
  const tail = stderr.slice(-1500);
  if (signal === 'SIGKILL' || /Cannot allocate memory|Out of memory/i.test(tail)) {
    return `${binName} ran out of memory while encoding this video. Try a shorter clip or lower resolution.`;
  }
  if (/No space left on device/i.test(tail)) {
    return 'Server temporary disk space is full. Please try again shortly.';
  }
  if (/Invalid data found|moov atom not found/i.test(tail)) {
    return 'This video file appears corrupted or uses an unsupported container.';
  }
  return `${binName} failed (${signal ? `signal ${signal}` : `code ${code}`}): ${tail.slice(-600)}`;
}

function runBinary(binPath, args, { onProgress, durationSeconds } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let lastReportedPct = -1;

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      // Keep stderr bounded in memory during long encodings
      if (stderr.length > 64_000) {
        stderr = stderr.slice(-32_000);
      }

      if (onProgress && durationSeconds > 0) {
        const lines = text.split(/[\r\n]+/);
        for (const line of lines) {
          const sec = parseFfmpegTimeSeconds(line);
          if (sec !== null) {
            const pct = Math.max(0, Math.min(98, Math.round((sec / durationSeconds) * 98)));
            if (pct > lastReportedPct) {
              lastReportedPct = pct;
              onProgress(pct);
            }
          }
        }
      }
    });

    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const err = new Error(formatFfmpegFailure(path.basename(binPath), code, signal, stderr));
        err.stderr = stderr;
        reject(err);
      }
    });
  });
}

function getStreamRotation(videoStream) {
  if (!videoStream) return 0;
  if (videoStream.tags && videoStream.tags.rotate) {
    const deg = Number(videoStream.tags.rotate);
    if (Number.isFinite(deg)) return deg;
  }
  if (Array.isArray(videoStream.side_data_list)) {
    for (const sd of videoStream.side_data_list) {
      if (typeof sd.rotation === 'number') return sd.rotation;
    }
  }
  return 0;
}

/**
 * Inspect video metadata via ffprobe (accounting for phone video rotation).
 */
export async function probeVideo(videoPath) {
  const { stdout } = await runBinary(ffprobePath, [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    videoPath,
  ]);

  const data = JSON.parse(stdout);
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  if (!videoStream) {
    throw new Error('No video stream found in the uploaded file.');
  }

  let width = Number(videoStream.width) || 1920;
  let height = Number(videoStream.height) || 1080;
  const rotation = Math.abs(Math.round(getStreamRotation(videoStream))) % 360;
  if (rotation === 90 || rotation === 270) {
    [width, height] = [height, width];
  }

  const duration =
    Number(data.format?.duration) ||
    Number(videoStream.duration) ||
    Number(audioStream?.duration) ||
    0;

  return {
    width,
    height,
    duration,
    hasAudio: Boolean(audioStream),
  };
}

/**
 * Extract lightweight 16kHz mono MP3 audio for fast Gemini transcription.
 */
export async function extractAudioForGemini(videoPath, outAudioPath) {
  await runBinary(ffmpegPath, [
    '-y',
    '-i',
    videoPath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '64k',
    outAudioPath,
  ]);
}

/**
 * Build a strictly chronological, non-overlapping caption timeline so the single-pass
 * concat demuxer switches frames cleanly on exact timestamps.
 */
function buildTimelineSlices(segments) {
  const raw = [];
  for (const seg of segments || []) {
    const cleanText = normalizeCaptionText(seg?.text);
    const start = Math.max(0, Number(seg?.start));
    const end = Math.max(start + 0.05, Number(seg?.end));
    if (!cleanText || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    raw.push({ text: cleanText, start, end });
  }

  raw.sort((a, b) => a.start - b.start);

  const slices = [];
  for (const item of raw) {
    if (slices.length === 0) {
      slices.push({ ...item });
      continue;
    }
    const prev = slices[slices.length - 1];
    if (item.start < prev.end) {
      if (item.start > prev.start + 0.08) {
        prev.end = item.start;
        slices.push({ ...item });
      } else {
        const shiftedStart = prev.end;
        if (item.end > shiftedStart + 0.05) {
          slices.push({ ...item, start: shiftedStart });
        }
      }
    } else {
      slices.push({ ...item });
    }
  }

  return slices.filter((s) => s.end - s.start >= 0.03);
}

/**
 * Permanently burn rounded-corner phrase captions into the video using a single-pass
 * FFmpeg concat overlay stream (low memory, no multi-pass re-encoding, mobile-compatible).
 */
export async function burnCaptions(
  videoPath,
  outputPath,
  segments,
  metadata,
  workDir,
  captionOptions,
  onProgress
) {
  const { width, height, duration, hasAudio } = metadata;
  const evenWidth = Math.max(2, Math.floor((Number(width) || 1920) / 2) * 2);
  const evenHeight = Math.max(2, Math.floor((Number(height) || 1080) / 2) * 2);
  const metrics = getCaptionMetrics(evenWidth, evenHeight, captionOptions);

  const slices = buildTimelineSlices(segments);
  const tempFilesToClean = [];

  const isHighRes = Math.max(evenWidth, evenHeight) > 1920;
  const threads = isHighRes ? 1 : Math.min(2, Math.max(1, os.cpus().length || 2));
  const preset = isHighRes ? 'superfast' : 'veryfast';

  try {
    const args = ['-y', '-i', videoPath];

    if (slices.length > 0) {
      // Measure all unique phrases first so every PNG shares uniform strip dimensions
      const layoutCache = new Map();
      let stripHeight = 24;

      for (const slice of slices) {
        if (!layoutCache.has(slice.text)) {
          const layout = computeCaptionLayout(slice.text, evenWidth, evenHeight, captionOptions);
          if (layout) {
            layoutCache.set(slice.text, layout);
            if (layout.boxHeight > stripHeight) {
              stripHeight = layout.boxHeight;
            }
          }
        }
      }

      // Make stripHeight even as well for clean YUV overlay alignment
      stripHeight = Math.max(24, Math.ceil(stripHeight / 2) * 2);

      const blankName = 'blank.png';
      const blankPath = path.join(workDir, blankName);
      await fs.writeFile(blankPath, renderTransparentStripPng(evenWidth, stripHeight));
      tempFilesToClean.push(blankPath);

      const pngNameByText = new Map();
      let capIdx = 0;
      for (const [text, layout] of layoutCache.entries()) {
        const pngName = `cap_${capIdx++}.png`;
        const pngPath = path.join(workDir, pngName);
        const pngBuf = renderCaptionStripPng(layout, evenWidth, stripHeight);
        await fs.writeFile(pngPath, pngBuf);
        tempFilesToClean.push(pngPath);
        pngNameByText.set(text, pngName);
      }

      const concatLines = ['ffconcat version 1.0'];
      let cursor = 0;

      for (const slice of slices) {
        const pngName = pngNameByText.get(slice.text);
        if (!pngName) continue;

        if (slice.start > cursor + 0.005) {
          concatLines.push(`file '${blankName}'`, `duration ${(slice.start - cursor).toFixed(3)}`);
        }
        concatLines.push(`file '${pngName}'`, `duration ${(slice.end - slice.start).toFixed(3)}`);
        cursor = slice.end;
      }

      // End on blank so the final caption disappears cleanly at its end timestamp
      concatLines.push(`file '${blankName}'`, 'duration 0.100');

      const concatPath = path.join(workDir, 'captions.txt');
      await fs.writeFile(concatPath, concatLines.join('\n'), 'utf8');
      tempFilesToClean.push(concatPath);

      args.push('-f', 'concat', '-safe', '0', '-i', concatPath);
      args.push(
        '-filter_complex',
        `[0:v]scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[base];[base][1:v]overlay=x=0:y='max(8,min(H-h-8,H-h-(${metrics.bottomOffset})))':eof_action=pass[vout]`,
        '-map',
        '[vout]'
      );
    } else {
      args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-map', '0:v:0');
    }

    if (hasAudio) {
      args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-ar', '48000');
    }

    args.push(
      '-c:v',
      'libx264',
      '-preset',
      preset,
      '-crf',
      '20',
      '-threads',
      String(threads),
      '-pix_fmt',
      'yuv420p',
      '-max_muxing_queue_size',
      '1024',
      '-movflags',
      '+faststart',
      outputPath
    );

    if (onProgress) onProgress(5);
    await runBinary(ffmpegPath, args, {
      onProgress: onProgress ? (pct) => onProgress(Math.max(5, pct)) : undefined,
      durationSeconds: duration,
    });
    if (onProgress) onProgress(100);
  } finally {
    await Promise.all(
      tempFilesToClean.map((filePath) => fs.rm(filePath, { force: true }).catch(() => {}))
    );
  }
}
