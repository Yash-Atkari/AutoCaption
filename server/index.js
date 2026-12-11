import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  burnCaptions,
  extractAudioForGemini,
  probeVideo,
  renderRoughCut,
} from './ffmpegService.js';
import { analyzeClipForRoughCut, transcribeAudioWithGemini } from './geminiService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(__dirname, 'tmp');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PORT = Number(process.env.PORT) || 3001;

await fs.mkdir(TMP_ROOT, { recursive: true });

// In-memory map of uploaded video sessions so export avoids re-uploading large files
const videoSessions = new Map();
const roughCutSessions = new Map();
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

async function cleanupExpiredSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const sessions of [videoSessions, roughCutSessions]) {
    for (const [id, session] of sessions.entries()) {
      if (session.createdAt < cutoff) {
        sessions.delete(id);
        await fs.rm(session.dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}
setInterval(() => {
  cleanupExpiredSessions().catch(() => {});
}, 15 * 60 * 1000).unref();

const storage = multer.diskStorage({
  destination: async (req, _file, cb) => {
    if (req._roughCutDir) {
      cb(null, req._roughCutDir);
      return;
    }
    try {
      const id = crypto.randomUUID();
      const dir = path.join(TMP_ROOT, id);
      await fs.mkdir(dir, { recursive: true });
      req._uploadId = id;
      req._uploadDir = dir;
      cb(null, dir);
    } catch (err) {
      cb(err);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp4';
    const safeExt = ext.replace(/[^a-zA-Z0-9.]/g, '');
    cb(null, _req._roughCutDir ? `clip-${crypto.randomUUID()}${safeExt}` : `input${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 600 * 1024 * 1024 },
});

const app = express();
app.use(express.json({ limit: '10mb' }));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    hasEnvKey: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()),
  });
});

app.post('/api/transcribe', upload.single('video'), async (req, res) => {
  const uploadDir = req._uploadDir;
  const videoId = req._uploadId;

  if (!req.file || !uploadDir || !videoId) {
    return res.status(400).json({ error: 'No video file was uploaded.' });
  }

  const apiKey = req.get('x-gemini-api-key') || process.env.GEMINI_API_KEY || '';
  if (!apiKey.trim()) {
    await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    return res.status(400).json({
      error: 'Gemini API key is required. Paste your key in the top bar or set GEMINI_API_KEY in .env.',
    });
  }

  const videoPath = req.file.path;
  const audioPath = path.join(uploadDir, 'audio.mp3');

  try {
    const metadata = await probeVideo(videoPath);
    if (!metadata.hasAudio) {
      await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
      return res.status(400).json({
        error: 'This video does not contain an audio track to transcribe.',
      });
    }

    await extractAudioForGemini(videoPath, audioPath);
    const segments = await transcribeAudioWithGemini(audioPath, apiKey, metadata.duration);
    await fs.rm(audioPath, { force: true }).catch(() => {});

    videoSessions.set(videoId, {
      id: videoId,
      dir: uploadDir,
      videoPath,
      originalName: req.file.originalname,
      metadata,
      createdAt: Date.now(),
    });

    return res.json({
      videoId,
      width: metadata.width,
      height: metadata.height,
      duration: metadata.duration,
      hasAudio: metadata.hasAudio,
      segments,
    });
  } catch (err) {
    console.error('Transcription error:', err);
    await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    return res.status(500).json({
      error: err?.message || 'Failed to transcribe video.',
    });
  }
});

app.post('/api/rough-cut/sessions', async (req, res) => {
  const script = typeof req.body?.script === 'string' ? req.body.script : '';
  const scriptLines = script
    .split(/\r?\n/)
    .flatMap((paragraph) => paragraph.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g) || [paragraph])
    .map((line) => line.trim())
    .filter(Boolean);
  if (scriptLines.length === 0) {
    return res.status(400).json({ error: 'Paste a script with at least one non-empty line.' });
  }
  if (scriptLines.length > 500) {
    return res.status(400).json({ error: 'The script is too long to analyze in one rough cut.' });
  }

  const sessionId = crypto.randomUUID();
  const dir = path.join(TMP_ROOT, `rough-cut-${sessionId}`);
  await fs.mkdir(dir, { recursive: true });
  roughCutSessions.set(sessionId, {
    id: sessionId,
    dir,
    scriptLines,
    clips: new Map(),
    createdAt: Date.now(),
  });
  return res.json({ sessionId, scriptLines });
});

app.post('/api/rough-cut/sessions/:sessionId/clips', (req, res, next) => {
  const session = roughCutSessions.get(req.params.sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Rough-cut session expired. Start the analysis again.' });
  }
  req._roughCutDir = session.dir;
  upload.single('clip')(req, res, (error) => {
    if (error) return res.status(400).json({ error: error.message || 'Could not upload this clip.' });
    next();
  });
}, async (req, res) => {
  const session = roughCutSessions.get(req.params.sessionId);
  if (!session || !req.file) {
    return res.status(400).json({ error: 'No clip was uploaded.' });
  }

  const apiKey = req.get('x-gemini-api-key') || process.env.GEMINI_API_KEY || '';
  if (!apiKey.trim()) {
    await fs.rm(req.file.path, { force: true }).catch(() => {});
    return res.status(400).json({
      error: 'Gemini API key is required. Paste your key in the top bar or set GEMINI_API_KEY in .env.',
    });
  }

  const audioPath = path.join(session.dir, `audio-${crypto.randomUUID()}.mp3`);
  try {
    const metadata = await probeVideo(req.file.path);
    if (!metadata.hasAudio) {
      await fs.rm(req.file.path, { force: true }).catch(() => {});
      return res.status(400).json({ error: `${req.file.originalname} does not contain an audio track.` });
    }

    await extractAudioForGemini(req.file.path, audioPath);
    const { words, matches } = await analyzeClipForRoughCut(
      audioPath,
      apiKey,
      metadata.duration,
      session.scriptLines
    );
    const clipId = path.parse(req.file.filename).name;
    const clip = {
      id: clipId,
      videoPath: req.file.path,
      originalName: req.file.originalname,
      metadata,
      words,
    };
    session.clips.set(clipId, clip);

    const candidates = matches.map((match) => ({
      id: `${clipId}-${match.lineIndex}-${match.startWordIndex}`,
      clipId,
      lineIndex: match.lineIndex,
      start: words[match.startWordIndex].start,
      end: words[match.endWordIndex].end,
      completeness: match.completeness,
      clarity: match.clarity,
      audioQuality: match.audioQuality,
      matchConfidence: match.matchConfidence,
      notes: match.notes,
    }));

    return res.json({
      clip: {
        id: clipId,
        name: req.file.originalname,
        duration: metadata.duration,
        width: metadata.width,
        height: metadata.height,
      },
      candidates,
      wordCount: words.length,
    });
  } catch (err) {
    console.error('Rough-cut analysis error:', err);
    await fs.rm(audioPath, { force: true }).catch(() => {});
    await fs.rm(req.file.path, { force: true }).catch(() => {});
    return res.status(500).json({
      error: err?.message || `Failed to analyze ${req.file.originalname}.`,
    });
  } finally {
    await fs.rm(audioPath, { force: true }).catch(() => {});
  }
});

app.post('/api/rough-cut/export', async (req, res) => {
  const { sessionId, segments, removeFillers = true } = req.body || {};
  const session = typeof sessionId === 'string' ? roughCutSessions.get(sessionId) : null;
  if (!session) {
    return res.status(404).json({ error: 'Rough-cut session expired. Analyze the clips again.' });
  }
  if (!Array.isArray(segments) || segments.length === 0) {
    return res.status(400).json({ error: 'Select at least one script segment to export.' });
  }

  const selectedSegments = [];
  for (const segment of segments) {
    const clip = session.clips.get(segment?.clipId);
    const start = Number(segment?.start);
    const end = Number(segment?.end);
    if (!clip || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 ||
      end <= start || end > clip.metadata.duration) {
      return res.status(400).json({ error: 'A selected segment has invalid clip or trim values.' });
    }
    selectedSegments.push({ clipId: clip.id, start, end });
  }

  const exportDir = path.join(TMP_ROOT, `rough-cut-export-${crypto.randomUUID()}`);
  await fs.mkdir(exportDir, { recursive: true });
  const outputPath = path.join(exportDir, 'rough-cut.mp4');
  try {
    await renderRoughCut(selectedSegments, session.clips, outputPath, exportDir, removeFillers !== false);
    const downloadName = 'script-rough-cut.mp4';
    res.download(outputPath, downloadName, async (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'Failed to send the rendered rough cut.' });
      }
      await fs.rm(exportDir, { recursive: true, force: true }).catch(() => {});
    });
  } catch (err) {
    console.error('Rough-cut export error:', err);
    await fs.rm(exportDir, { recursive: true, force: true }).catch(() => {});
    return res.status(500).json({ error: err?.message || 'Failed to export rough cut.' });
  }
});

app.post('/api/export', upload.single('video'), async (req, res) => {
  let exportWorkDir = null;
  let cleanupUploadDir = false;

  try {
    let videoPath;
    let metadata;
    let originalName = 'video.mp4';
    let rawSegments = [];
    let captionOptions = undefined;

    if (req.file) {
      // Direct multipart upload fallback
      videoPath = req.file.path;
      exportWorkDir = req._uploadDir;
      cleanupUploadDir = true;
      originalName = req.file.originalname || 'video.mp4';
      rawSegments = JSON.parse(req.body.segments || '[]');
      captionOptions = req.body.captionOptions ? JSON.parse(req.body.captionOptions) : undefined;
      metadata = await probeVideo(videoPath);
    } else {
      const { videoId, segments, captionOptions: bodyOptions } = req.body || {};
      const session = videoId ? videoSessions.get(videoId) : null;
      if (!session) {
        return res.status(404).json({
          error: 'Video session expired. Please re-upload or click Generate Captions again.',
        });
      }
      videoPath = session.videoPath;
      metadata = session.metadata;
      originalName = session.originalName || 'video.mp4';
      rawSegments = Array.isArray(segments) ? segments : [];
      captionOptions = bodyOptions;
      exportWorkDir = path.join(TMP_ROOT, `export_${crypto.randomUUID()}`);
      await fs.mkdir(exportWorkDir, { recursive: true });
      cleanupUploadDir = true;
    }

    const outputPath = path.join(exportWorkDir, 'captioned-output.mp4');
    await burnCaptions(videoPath, outputPath, rawSegments, metadata, exportWorkDir, captionOptions);

    const baseName = path.basename(originalName, path.extname(originalName)) || 'video';
    const downloadName = `${baseName}-captioned.mp4`.replace(/[^a-zA-Z0-9._-]/g, '_');

    res.download(outputPath, downloadName, async (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'Failed to send exported video.' });
      }
      if (cleanupUploadDir && exportWorkDir) {
        await fs.rm(exportWorkDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  } catch (err) {
    console.error('Export error:', err);
    if (cleanupUploadDir && exportWorkDir) {
      await fs.rm(exportWorkDir, { recursive: true, force: true }).catch(() => {});
    }
    return res.status(500).json({
      error: err?.message || 'Failed to export captioned video.',
    });
  }
});

// Serve built frontend in production if available
try {
  await fs.access(DIST_DIR);
  app.use(express.static(DIST_DIR));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
} catch {
  // Dev mode uses Vite dev server
}

app.listen(PORT, () => {
  console.log(`AutoCaption API listening on http://localhost:${PORT}`);
});
