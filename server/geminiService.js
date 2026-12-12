import { GoogleGenAI, Type, createPartFromUri, createUserContent } from '@google/genai';
import { normalizeCaptionText } from '../shared/captionStyle.js';

const TRANSCRIPT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    segments: {
      type: Type.ARRAY,
      description: 'Chronological list of short phrase-by-phrase captions synchronized to speech.',
      items: {
        type: Type.OBJECT,
        properties: {
          startSeconds: {
            type: Type.NUMBER,
            description: 'Start time in seconds (e.g. 1.25) when the phrase begins.',
          },
          endSeconds: {
            type: Type.NUMBER,
            description: 'End time in seconds (e.g. 2.80) when the phrase finishes.',
          },
          text: {
            type: Type.STRING,
            description: 'Short single-line lowercase spoken phrase (strictly 2 to 4 words, max 24 characters).',
          },
        },
        required: ['startSeconds', 'endSeconds', 'text'],
      },
    },
  },
  required: ['segments'],
};

const TRANSCRIPTION_PROMPT = `Transcribe all spoken dialogue in this audio track into very short, single-line synchronized caption phrases.

Rules:
1. STRICTLY keep each caption to a short single-line chunk of 2 to 4 words (maximum ~24 characters per segment, ~0.5 to 1.6 seconds each). NEVER put a whole long sentence into one segment.
   Example: split "for example, sirf 100 customers agar monthly 1000 pay kar rahe hai" into separate consecutive segments:
   - "for example,"
   - "sirf 100 customers"
   - "agar monthly 1000"
   - "pay kar rahe hai"
2. Provide accurate startSeconds and endSeconds aligned tightly to when each short phrase is spoken.
3. Write all text in lowercase (keeping natural punctuation like periods, commas, apostrophes, or question marks).
4. Transcribe verbatim in the language spoken. If the speaker uses Hinglish / Hindi-English mix in conversational speech, transcribe naturally in readable lowercase Latin script (e.g., "shuru se aakhir tak.").
5. Omit silent gaps, background music, or non-speech noises.
6. Ensure segments are strictly ordered chronologically and do not overlap.`;

const MAX_CHUNK_WORDS = 4;
const MAX_CHUNK_CHARS = 24;

function splitIntoSingleLineChunks(text) {
  const words = text.split(' ').filter(Boolean);
  if (words.length <= MAX_CHUNK_WORDS && text.length <= MAX_CHUNK_CHARS) {
    return [text];
  }

  const chunks = [];
  let current = [];
  let currentLen = 0;

  for (const word of words) {
    const nextLen = current.length === 0 ? word.length : currentLen + 1 + word.length;
    if (
      current.length > 0 &&
      (current.length >= MAX_CHUNK_WORDS || nextLen > MAX_CHUNK_CHARS)
    ) {
      chunks.push(current.join(' '));
      current = [word];
      currentLen = word.length;
    } else {
      current.push(word);
      currentLen = nextLen;
    }
  }
  if (current.length > 0) {
    chunks.push(current.join(' '));
  }
  return chunks;
}

function sanitizeSegments(rawSegments, maxDuration) {
  if (!Array.isArray(rawSegments)) return [];

  const durationCap = Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : 36000;
  const cleaned = [];

  for (const item of rawSegments) {
    const text = normalizeCaptionText(item?.text);
    let start = Number(item?.startSeconds);
    let end = Number(item?.endSeconds);

    if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;

    start = Math.max(0, Math.min(start, durationCap));
    end = Math.max(start + 0.15, Math.min(end, durationCap));
    if (end <= start) continue;

    const chunks = splitIntoSingleLineChunks(text);
    if (chunks.length === 1) {
      cleaned.push({
        id: `seg_${cleaned.length + 1}_${Math.round(start * 1000)}`,
        start: Number(start.toFixed(2)),
        end: Number(end.toFixed(2)),
        text: chunks[0],
      });
    } else {
      const totalWeight = chunks.reduce((sum, c) => sum + Math.max(1, c.length), 0);
      const totalDuration = end - start;
      let cursor = start;

      for (let i = 0; i < chunks.length; i++) {
        const weight = Math.max(1, chunks[i].length);
        const sliceDur =
          i === chunks.length - 1 ? end - cursor : (totalDuration * weight) / totalWeight;
        const segStart = Number(cursor.toFixed(2));
        const segEnd = Number(Math.min(durationCap, Math.max(segStart + 0.12, cursor + sliceDur)).toFixed(2));
        cleaned.push({
          id: `seg_${cleaned.length + 1}_${Math.round(segStart * 1000)}`,
          start: segStart,
          end: segEnd,
          text: chunks[i],
        });
        cursor = segEnd;
      }
    }
  }

  cleaned.sort((a, b) => a.start - b.start);

  // Prevent overlapping timestamps between consecutive phrases
  for (let i = 1; i < cleaned.length; i++) {
    if (cleaned[i].start < cleaned[i - 1].end) {
      if (cleaned[i].start > cleaned[i - 1].start + 0.15) {
        cleaned[i - 1].end = Number(cleaned[i].start.toFixed(2));
      } else {
        cleaned[i].start = Number(cleaned[i - 1].end.toFixed(2));
        if (cleaned[i].end <= cleaned[i].start) {
          cleaned[i].end = Number(Math.min(durationCap, cleaned[i].start + 0.25).toFixed(2));
        }
      }
    }
  }

  return cleaned.filter((seg) => seg.end > seg.start);
}

/**
 * Transcribe an extracted audio file with Gemini 2.5 Flash.
 */
export async function transcribeAudioWithGemini(audioPath, apiKey, duration) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('Missing Gemini API key. Add GEMINI_API_KEY to .env or paste it in the app.');
  }

  const ai = new GoogleGenAI({ apiKey: apiKey.trim() });
  let uploadedFile = null;

  try {
    uploadedFile = await ai.files.upload({
      file: audioPath,
      config: { mimeType: 'audio/mp3' },
    });

    // Wait if file is still processing
    let fileState = uploadedFile.state;
    let attempts = 0;
    while (fileState === 'PROCESSING' && attempts < 20) {
      await new Promise((r) => setTimeout(r, 1000));
      const fetched = await ai.files.get({ name: uploadedFile.name });
      fileState = fetched.state;
      uploadedFile = fetched;
      attempts++;
    }

    if (fileState === 'FAILED') {
      throw new Error('Gemini failed to process the uploaded audio file.');
    }

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: createUserContent([
        createPartFromUri(uploadedFile.uri, uploadedFile.mimeType || 'audio/mp3'),
        TRANSCRIPTION_PROMPT,
      ]),
      config: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: TRANSCRIPT_SCHEMA,
      },
    });

    const parsed = JSON.parse(response.text || '{}');
    return sanitizeSegments(parsed.segments, duration);
  } finally {
    if (uploadedFile?.name) {
      await ai.files.delete({ name: uploadedFile.name }).catch(() => {});
    }
  }
}

