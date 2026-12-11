import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { getCaptionMetrics, normalizeCaptionText } from '../shared/captionStyle.js';
import { renderCaptionPng } from './captionRenderer.js';

const ffprobePath = ffprobeStatic.path;

function runBinary(binPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(binPath, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const err = new Error(`${path.basename(binPath)} exited with code ${code}: ${stderr.slice(-1200)}`);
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
    'quiet',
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

async function runOverlayBatch(inputVideoPath, outputVideoPath, batchItems, workDir, batchIdx, metrics, hasAudio, isFinalPass) {
  const args = ['-y', '-i', inputVideoPath];
  for (const item of batchItems) {
    args.push('-i', item.pngPath);
  }

  const filterLines = [];
  let prevLabel = '0:v';

  batchItems.forEach((item, idx) => {
    const inputIdx = idx + 1;
    const outLabel = idx === batchItems.length - 1 ? 'vout' : `v${idx}`;
    const start = item.start.toFixed(3);
    const end = item.end.toFixed(3);
    filterLines.push(
      `[${prevLabel}][${inputIdx}:v]overlay=x='max(8,min(W-w-8,(W-w)/2+(${metrics.xOffsetPx})))':y='max(8,min(H-h-8,H-h-(${metrics.bottomOffset})))':enable='between(t,${start},${end})':eof_action=repeat[${outLabel}]`
    );
    prevLabel = outLabel;
  });

  const filterScriptPath = path.join(workDir, `filter_${batchIdx}.txt`);
  await fs.writeFile(filterScriptPath, filterLines.join(';\n'), 'utf8');

  args.push('-filter_complex_script', filterScriptPath);
  args.push('-map', '[vout]');
  if (hasAudio) {
    args.push('-map', '0:a:0');
    args.push('-c:a', isFinalPass ? 'aac' : 'copy');
    if (isFinalPass) {
      args.push('-b:a', '192k');
    }
  }

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    isFinalPass ? 'medium' : 'ultrafast',
    '-crf',
    isFinalPass ? '18' : '12',
    '-pix_fmt',
    'yuv420p'
  );

  if (isFinalPass) {
    args.push('-movflags', '+faststart');
  }

  args.push(outputVideoPath);
  await runBinary(ffmpegPath, args);
}

/**
 * Permanently burn rounded-corner phrase captions into the video using FFmpeg.
 */
export async function burnCaptions(videoPath, outputPath, segments, metadata, workDir, captionOptions) {
  const { width, height, hasAudio } = metadata;
  const metrics = getCaptionMetrics(width, height, captionOptions);

  const activeItems = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const cleanText = normalizeCaptionText(seg.text);
    const start = Math.max(0, Number(seg.start));
    const end = Math.max(start + 0.05, Number(seg.end));
    if (!cleanText || !Number.isFinite(start) || !Number.isFinite(end)) continue;

    const rendered = renderCaptionPng(cleanText, width, height, captionOptions);
    if (!rendered) continue;

    const pngPath = path.join(workDir, `cap_${i}.png`);
    await fs.writeFile(pngPath, rendered.png);
    activeItems.push({ pngPath, start, end });
  }

  if (activeItems.length === 0) {
    const args = ['-y', '-i', videoPath, '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p'];
    if (hasAudio) {
      args.push('-c:a', 'aac', '-b:a', '192k');
    }
    args.push('-movflags', '+faststart', outputPath);
    await runBinary(ffmpegPath, args);
    return;
  }

  // Batch overlays in chunks of 45 so FFmpeg never hits open-file or filter depth limits on long videos
  const BATCH_SIZE = 45;
  const batches = [];
  for (let i = 0; i < activeItems.length; i += BATCH_SIZE) {
    batches.push(activeItems.slice(i, i + BATCH_SIZE));
  }

  let currentInput = videoPath;
  for (let b = 0; b < batches.length; b++) {
    const isFinal = b === batches.length - 1;
    const passOut = isFinal ? outputPath : path.join(workDir, `pass_${b}.mp4`);
    await runOverlayBatch(currentInput, passOut, batches[b], workDir, b, metrics, hasAudio, isFinal);
    if (b > 0 && currentInput !== videoPath) {
      await fs.rm(currentInput, { force: true }).catch(() => {});
    }
    currentInput = passOut;
  }
}

function speechRanges(start, end, words, removeFillers) {
  const fillerPattern = /^(?:um+|uh+|erm+|hmm+|mm+|ah+|eh+|uh-huh)$/i;
  const wordsInRange = words.filter((word) => word.end > start && word.start < end);
  const fillerWords = removeFillers
    ? wordsInRange.filter((word) => fillerPattern.test(word.text.replace(/[.,!?]+$/g, '')))
    : [];
  const selectedWords = wordsInRange.filter(
    (word) => !(removeFillers && fillerPattern.test(word.text.replace(/[.,!?]+$/g, '')))
  );
  if (selectedWords.length === 0) {
    return removeFillers && wordsInRange.length > 0 ? [] : [{ start, end }];
  }

  const ranges = [];
  let rangeStart = Math.max(start, selectedWords[0].start - 0.06);
  let rangeEnd = Math.min(end, selectedWords[0].end + 0.06);

  for (let i = 1; i < selectedWords.length; i++) {
    const word = selectedWords[i];
    const wordStart = Math.max(start, word.start - 0.06);
    const wordEnd = Math.min(end, word.end + 0.06);
    if (wordStart - rangeEnd > 1.2) {
      rangeEnd = Math.min(end, rangeEnd + 0.25);
      if (rangeEnd > rangeStart) ranges.push({ start: rangeStart, end: rangeEnd });
      rangeStart = Math.max(start, wordStart - 0.25);
    }
    rangeEnd = Math.max(rangeEnd, wordEnd);
  }

  rangeEnd = Math.min(end, rangeEnd + 0.06);
  if (rangeEnd > rangeStart) ranges.push({ start: rangeStart, end: rangeEnd });

  return fillerWords.reduce((remainingRanges, word) => {
    const excludeStart = Math.max(start, word.start - 0.03);
    const excludeEnd = Math.min(end, word.end + 0.03);
    return remainingRanges.flatMap((range) => {
      if (excludeEnd <= range.start || excludeStart >= range.end) return [range];
      return [
        ...(excludeStart > range.start ? [{ start: range.start, end: excludeStart }] : []),
        ...(excludeEnd < range.end ? [{ start: excludeEnd, end: range.end }] : []),
      ];
    });
  }, ranges).filter((range) => range.end - range.start >= 0.08);
}

/**
 * Assemble selected script ranges into a single video, keeping source files intact.
 */
export async function renderRoughCut(segments, clips, outputPath, workDir, removeFillers = true) {
  const pieces = [];
  for (const segment of segments) {
    const clip = clips.get(segment.clipId);
    if (!clip) throw new Error('A selected rough-cut clip is no longer available.');
    const ranges = speechRanges(segment.start, segment.end, clip.words, removeFillers);
    for (const range of ranges) {
      if (range.end - range.start >= 0.08) {
        pieces.push({ videoPath: clip.videoPath, ...range });
      }
    }
  }

  if (pieces.length === 0) {
    throw new Error('No speech ranges are available to export.');
  }

  const firstClip = clips.get(segments[0].clipId);
  const width = Math.max(2, Math.floor(firstClip.metadata.width / 2) * 2);
  const height = Math.max(2, Math.floor(firstClip.metadata.height / 2) * 2);
  const args = ['-y'];
  const inputPaths = [];
  for (const piece of pieces) {
    if (!inputPaths.includes(piece.videoPath)) {
      inputPaths.push(piece.videoPath);
      args.push('-i', piece.videoPath);
    }
  }

  const filters = [];
  pieces.forEach((piece, index) => {
    const inputIndex = inputPaths.indexOf(piece.videoPath);
    filters.push(
      `[${inputIndex}:v]trim=start=${piece.start.toFixed(3)}:end=${piece.end.toFixed(3)},setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${index}]`
    );
    filters.push(
      `[${inputIndex}:a:0]atrim=start=${piece.start.toFixed(3)}:end=${piece.end.toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[a${index}]`
    );
  });
  const concatInputs = pieces.map((_, index) => `[v${index}][a${index}]`).join('');
  filters.push(`${concatInputs}concat=n=${pieces.length}:v=1:a=1[outv][outa]`);

  const filterPath = path.join(workDir, 'rough-cut-filter.txt');
  await fs.writeFile(filterPath, filters.join(';\n'), 'utf8');
  args.push(
    '-filter_complex_script',
    filterPath,
    '-map',
    '[outv]',
    '-map',
    '[outa]',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '18',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    outputPath
  );
  await runBinary(ffmpegPath, args);
}
