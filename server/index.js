import dotenv from 'dotenv';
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
} from './ffmpegService.js';
import { transcribeAudioWithGemini } from './geminiService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(__dirname, 'tmp');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PORT = Number(process.env.PORT) || 3001;

function loadEnvFile() {
  dotenv.config({ path: path.join(ROOT_DIR, '.env'), override: true });
}
loadEnvFile();

await fs.mkdir(TMP_ROOT, { recursive: true });

// In-memory map of uploaded video sessions so export avoids re-uploading large files
const videoSessions = new Map();
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

async function cleanupExpiredSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const sessions of [videoSessions]) {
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
    cb(null, `input${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 600 * 1024 * 1024 },
});

const app = express();
app.use(express.json({ limit: '10mb' }));

app.get('/api/health', (_req, res) => {
  loadEnvFile();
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

  loadEnvFile();
  const apiKey = (req.get('x-gemini-api-key') || process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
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
