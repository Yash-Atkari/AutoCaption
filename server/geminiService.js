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

const ROUGH_CUT_TRANSCRIPT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    words: {
      type: Type.ARRAY,
      description: 'Every spoken word in chronological order with precise audio timestamps.',
      items: {
        type: Type.OBJECT,
        properties: {
          text: { type: Type.STRING },
          startSeconds: { type: Type.NUMBER },
          endSeconds: { type: Type.NUMBER },
        },
        required: ['text', 'startSeconds', 'endSeconds'],
      },
    },
  },
  required: ['words'],
};

const ROUGH_CUT_MATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    matches: {
      type: Type.ARRAY,
      description: 'Script lines that have a spoken match in this clip.',
      items: {
        type: Type.OBJECT,
        properties: {
          lineIndex: { type: Type.INTEGER },
          startWordIndex: { type: Type.INTEGER },
          endWordIndex: { type: Type.INTEGER },
          completeness: { type: Type.NUMBER },
          clarity: { type: Type.NUMBER },
          audioQuality: { type: Type.NUMBER },
          matchConfidence: { type: Type.NUMBER },
          notes: { type: Type.STRING },
        },
        required: [
          'lineIndex',
          'startWordIndex',
          'endWordIndex',
          'completeness',
          'clarity',
          'audioQuality',
          'matchConfidence',
          'notes',
        ],
      },
    },
  },
  required: ['matches'],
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

/**
 * Transcribe rough-cut source audio at word granularity, then ask Gemini to
 * align the transcript to the user's script while it can still hear the clip.
 */
export async function analyzeClipForRoughCut(audioPath, apiKey, duration, scriptLines) {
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

      let fileState = uploadedFile.state;
      let attempts = 0;
      while (fileState === 'PROCESSING' && attempts < 20) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        uploadedFile = await ai.files.get({ name: uploadedFile.name });
        fileState = uploadedFile.state;
        attempts++;
      }

      if (fileState === 'FAILED' || fileState === 'PROCESSING') {
        throw new Error('Gemini could not finish processing the uploaded audio.');
      }

      const audioPart = createPartFromUri(uploadedFile.uri, uploadedFile.mimeType || 'audio/mp3');
      const transcriptResponse = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: createUserContent([
          audioPart,
          `Transcribe every audible spoken word in this clip verbatim, including repetitions and filler words. Return word-level start and end timestamps in seconds, tightly aligned to the audio. Do not include music or non-speech sounds. Preserve the language spoken. The clip duration is ${duration} seconds.`,
        ]),
        config: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: ROUGH_CUT_TRANSCRIPT_SCHEMA,
        },
      });

      const transcript = JSON.parse(transcriptResponse.text || '{}');
      const words = (Array.isArray(transcript.words) ? transcript.words : [])
        .map((word) => ({
          text: String(word?.text || '').trim(),
          start: Math.max(0, Math.min(Number(word?.startSeconds), duration)),
          end: Math.max(0, Math.min(Number(word?.endSeconds), duration)),
        }))
        .filter(
          (word) =>
            word.text &&
            Number.isFinite(word.start) &&
            Number.isFinite(word.end) &&
            word.end > word.start
        )
        .sort((a, b) => a.start - b.start);

      if (words.length === 0) {
        return { words, matches: [] };
      }

      const matchResponse = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: createUserContent([
          audioPart,
          `Find the best spoken takes for the supplied script. The script describes the intended meaning and story, so do not require exact words or phrase overlap: match a line when the speaker expresses the same idea using different wording, a paraphrase, or a clearly equivalent expression. Use the whole script and neighboring lines as context to resolve references and understand how each beat fits the story, but only match a passage when its spoken meaning is supported by the audio; do not make a match from a vague topic or guess.

For every supported line, return the transcript word indexes for the passage that expresses it (inclusive startWordIndex and endWordIndex). Lines may be found in any source clip or recording order; the editor will arrange selected takes in script order. Return multiple distinct matches when there are retakes. Score completeness, spoken clarity, and audio quality independently from 0 to 1 based on the audible take. Omit lines with no clearly related spoken passage.

Transcript words and indexes: ${JSON.stringify(words.map((word, index) => ({ index, text: word.text, start: word.start, end: word.end })))}. Script lines in intended story order: ${JSON.stringify(scriptLines.map((text, index) => ({ index, text })))}`,
        ]),
        config: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: ROUGH_CUT_MATCH_SCHEMA,
        },
      });

      const alignment = JSON.parse(matchResponse.text || '{}');
      const matches = (Array.isArray(alignment.matches) ? alignment.matches : [])
        .map((match) => ({
          lineIndex: Math.trunc(Number(match?.lineIndex)),
          startWordIndex: Math.trunc(Number(match?.startWordIndex)),
          endWordIndex: Math.trunc(Number(match?.endWordIndex)),
          completeness: clampScore(match?.completeness),
          clarity: clampScore(match?.clarity),
          audioQuality: clampScore(match?.audioQuality),
          matchConfidence: clampScore(match?.matchConfidence),
          notes: String(match?.notes || ''),
        }))
        .filter(
          (match) =>
            Number.isFinite(match.lineIndex) &&
            match.lineIndex >= 0 &&
            match.lineIndex < scriptLines.length &&
            Number.isFinite(match.startWordIndex) &&
            Number.isFinite(match.endWordIndex) &&
            match.startWordIndex >= 0 &&
            match.endWordIndex >= match.startWordIndex &&
            match.startWordIndex < words.length &&
            match.endWordIndex < words.length &&
            match.matchConfidence >= 0.4
        );

      return { words, matches };
    } finally {
      if (uploadedFile?.name) {
        await ai.files.delete({ name: uploadedFile.name }).catch(() => {});
      }
    }
}

function clampScore(value) {
  const score = Number(value);
  return Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 0;
}
