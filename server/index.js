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

// In-memory map of uploaded video sessions (backed by meta.json on disk for restart resilience)
const videoSessions = new Map();
const exportJobs = new Map();
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const EXPORT_TTL_MS = 15 * 60 * 1000;

// Serialize FFmpeg export jobs to prevent concurrent renders from exhausting container RAM
let exportQueueTail = Promise.resolve();
function enqueueExportTask(task) {
  const next = exportQueueTail.then(task, task);
  exportQueueTail = next.catch(() => {});
  return next;
}

async function cleanupStartupTempDirs() {
  const sessionCutoff = Date.now() - SESSION_TTL_MS;
  const exportCutoff = Date.now() - EXPORT_TTL_MS;
  const entries = await fs.readdir(TMP_ROOT, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(TMP_ROOT, entry.name);
    if (entry.name.startsWith('export_') || entry.name.startsWith('test_')) {
      await fs.rm(fullPath, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    const hasMeta = await fs.access(path.join(fullPath, 'meta.json')).then(() => true).catch(() => false);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (stat && stat.mtimeMs < (hasMeta ? sessionCutoff : exportCutoff)) {
      await fs.rm(fullPath, { recursive: true, force: true }).catch(() => {});
    }
  }
}

await cleanupStartupTempDirs();

async function cleanupExpiredResources() {
  const now = Date.now();
  const sessionCutoff = now - SESSION_TTL_MS;
  for (const [id, session] of videoSessions.entries()) {
    if (session.createdAt < sessionCutoff) {
      videoSessions.delete(id);
      await fs.rm(session.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  for (const [jobId, job] of exportJobs.entries()) {
    const expired =
      job.finishedAt
        ? now - job.finishedAt > EXPORT_TTL_MS
        : now - job.createdAt > SESSION_TTL_MS;
    if (expired && job.status !== 'processing' && job.status !== 'queued') {
      exportJobs.delete(jobId);
      if (job.workDir) {
        await fs.rm(job.workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}

setInterval(() => {
  cleanupExpiredResources().catch(() => {});
}, 5 * 60 * 1000).unref();

async function getOrRestoreSession(videoId) {
  if (!videoId || typeof videoId !== 'string') return null;
  if (!/^[a-zA-Z0-9_-]{8,80}$/.test(videoId)) return null;

  const existing = videoSessions.get(videoId);
  if (existing) {
    const exists = await fs.access(existing.videoPath).then(() => true).catch(() => false);
    if (exists) return existing;
    videoSessions.delete(videoId);
  }

  const sessionDir = path.join(TMP_ROOT, videoId);
  const metaPath = path.join(sessionDir, 'meta.json');
  try {
    const raw = await fs.readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed?.videoFileName) return null;
    const videoPath = path.join(sessionDir, parsed.videoFileName);
    await fs.access(videoPath);
    const restored = {
      id: videoId,
      dir: sessionDir,
      videoPath,
      originalName: parsed.originalName || 'video.mp4',
      metadata: parsed.metadata,
      createdAt: parsed.createdAt || Date.now(),
    };
    videoSessions.set(videoId, restored);
    return restored;
  } catch {
    return null;
  }
}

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
    const safeExt = ext.replace(/[^a-zA-Z0-9.]/g, '') || '.mp4';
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

    const session = {
      id: videoId,
      dir: uploadDir,
      videoPath,
      originalName: req.file.originalname,
      metadata,
      createdAt: Date.now(),
    };
    videoSessions.set(videoId, session);

    await fs.writeFile(
      path.join(uploadDir, 'meta.json'),
      JSON.stringify({
        id: videoId,
        videoFileName: path.basename(videoPath),
        originalName: req.file.originalname,
        metadata,
        createdAt: session.createdAt,
      }),
      'utf8'
    ).catch(() => {});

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

/**
 * Start an asynchronous video export job and return immediately so long videos
 * and mobile connections never time out waiting on a single HTTP POST.
 */
app.post('/api/export', upload.single('video'), async (req, res) => {
  let exportWorkDir = null;
  let uploadedInputPath = null;

  try {
    let videoPath;
    let metadata;
    let originalName = 'video.mp4';
    let rawSegments = [];
    let captionOptions = undefined;
    const jobId = crypto.randomUUID();

    if (req.file) {
      videoPath = req.file.path;
      uploadedInputPath = req.file.path;
      exportWorkDir = req._uploadDir;
      originalName = req.file.originalname || 'video.mp4';
      rawSegments = JSON.parse(req.body.segments || '[]');
      captionOptions = req.body.captionOptions ? JSON.parse(req.body.captionOptions) : undefined;
      metadata = await probeVideo(videoPath);
    } else {
      const { videoId, segments, captionOptions: bodyOptions } = req.body || {};
      const session = await getOrRestoreSession(videoId);
      if (!session) {
        return res.status(404).json({
          error: 'Video session expired. Re-uploading video to export…',
        });
      }
      videoPath = session.videoPath;
      metadata = session.metadata;
      originalName = session.originalName || 'video.mp4';
      rawSegments = Array.isArray(segments) ? segments : [];
      captionOptions = bodyOptions;
      exportWorkDir = path.join(TMP_ROOT, `export_${jobId}`);
      await fs.mkdir(exportWorkDir, { recursive: true });
    }

    const baseName = path.basename(originalName, path.extname(originalName)) || 'video';
    const downloadName = `${baseName}-captioned.mp4`.replace(/[^a-zA-Z0-9._-]/g, '_');
    const outputPath = path.join(exportWorkDir, 'captioned-output.mp4');

    const job = {
      id: jobId,
      status: 'queued',
      progress: 0,
      stage: 'Queued for export…',
      outputPath,
      downloadName,
      workDir: exportWorkDir,
      error: null,
      createdAt: Date.now(),
      finishedAt: null,
    };
    exportJobs.set(jobId, job);

    enqueueExportTask(async () => {
      job.status = 'processing';
      job.stage = 'Rendering captions…';
      try {
        await burnCaptions(
          videoPath,
          outputPath,
          rawSegments,
          metadata,
          exportWorkDir,
          captionOptions,
          (pct) => {
            job.progress = pct;
            job.stage = pct < 10 ? 'Preparing captions…' : 'Encoding video…';
          }
        );

        // Remove temporary uploaded source file inside exportWorkDir once output is ready
        if (uploadedInputPath) {
          await fs.rm(uploadedInputPath, { force: true }).catch(() => {});
        }

        job.progress = 100;
        job.stage = 'Ready';
        job.status = 'done';
        job.finishedAt = Date.now();
      } catch (err) {
        console.error('Export job error:', err);
        job.status = 'error';
        job.error = err?.message || 'Failed to export captioned video.';
        job.stage = 'Failed';
        job.finishedAt = Date.now();
        await fs.rm(exportWorkDir, { recursive: true, force: true }).catch(() => {});
        job.workDir = null;
      }
    });

    return res.status(202).json({
      jobId,
      status: job.status,
      progress: job.progress,
    });
  } catch (err) {
    console.error('Export setup error:', err);
    if (exportWorkDir) {
      await fs.rm(exportWorkDir, { recursive: true, force: true }).catch(() => {});
    }
    return res.status(500).json({
      error: err?.message || 'Failed to start video export.',
    });
  }
});

app.get('/api/export/:jobId/status', (req, res) => {
  const job = exportJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Export job not found or expired.' });
  }
  return res.json({
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    error: job.error,
    filename: job.downloadName,
    downloadUrl: job.status === 'done' ? `/api/export/${job.id}/download` : null,
  });
});

app.get('/api/export/:jobId/download', async (req, res) => {
  const job = exportJobs.get(req.params.jobId);
  if (!job || job.status !== 'done') {
    return res.status(404).json({ error: 'Exported video is not ready or has expired.' });
  }

  const exists = await fs.access(job.outputPath).then(() => true).catch(() => false);
  if (!exists) {
    return res.status(404).json({ error: 'Exported video file is no longer available.' });
  }

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'video/mp4');
  return res.download(job.outputPath, job.downloadName, (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({ error: 'Failed to stream exported video.' });
    }
  });
});

// Return JSON errors for Multer upload limits & malformed JSON instead of HTML error pages
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: 'Video file exceeds the 600 MB upload limit.',
      });
    }
    return res.status(400).json({ error: err.message || 'Invalid file upload.' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid request payload.' });
  }
  console.error('Unhandled server error:', err);
  return res.status(err?.status || 500).json({
    error: err?.message || 'Unexpected server error.',
  });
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

const server = app.listen(PORT, () => {
  console.log(`AutoCaption API listening on http://localhost:${PORT}`);
});

// Allow slow mobile uploads of large videos without premature Node socket timeouts
server.requestTimeout = 0;
server.headersTimeout = 120_000;
server.keepAliveTimeout = 65_000;
