/**
 * Shared caption styling & timestamp utilities used by both the React preview
 * and the server-side PNG/FFmpeg burn-in renderer so preview and export match.
 */

/**
 * Normalize caption text to match the lowercase-style reference aesthetic.
 * @param {string} text
 * @returns {string}
 */
export function normalizeCaptionText(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export const DEFAULT_CAPTION_OPTIONS = {
  sizeScale: 1,
  verticalPosition: 8.5, // percentage from bottom edge (2..90)
  horizontalOffset: 0, // percentage from center (-35..35)
};

export function sanitizeCaptionOptions(options) {
  const raw = options || {};
  const sizeScale = Number.isFinite(Number(raw.sizeScale))
    ? Math.max(0.6, Math.min(1.8, Number(raw.sizeScale)))
    : DEFAULT_CAPTION_OPTIONS.sizeScale;
  const verticalPosition = Number.isFinite(Number(raw.verticalPosition))
    ? Math.max(2, Math.min(90, Number(raw.verticalPosition)))
    : DEFAULT_CAPTION_OPTIONS.verticalPosition;
  const horizontalOffset = Number.isFinite(Number(raw.horizontalOffset))
    ? Math.max(-35, Math.min(35, Number(raw.horizontalOffset)))
    : DEFAULT_CAPTION_OPTIONS.horizontalOffset;

  return {
    sizeScale: Number(sizeScale.toFixed(2)),
    verticalPosition: Number(verticalPosition.toFixed(1)),
    horizontalOffset: Number(horizontalOffset.toFixed(1)),
  };
}

/**
 * Compute consistent pixel metrics for a given native video resolution.
 * @param {number} videoWidth
 * @param {number} videoHeight
 * @param {{ sizeScale?: number, verticalPosition?: number, horizontalOffset?: number }} [options]
 */
export function getCaptionMetrics(videoWidth, videoHeight, options) {
  const w = Math.max(1, Number(videoWidth) || 1920);
  const h = Math.max(1, Number(videoHeight) || 1080);
  const baseDim = Math.min(w, h);
  const opts = sanitizeCaptionOptions(options);

  const fontSize = Math.max(11, Math.round(baseDim * 0.032 * opts.sizeScale));
  const lineHeight = Math.round(fontSize * 1.24);
  const paddingX = Math.max(7, Math.round(fontSize * 0.56));
  const paddingY = Math.max(3, Math.round(fontSize * 0.24));
  const borderRadius = Math.max(3, Math.round(fontSize * 0.26));
  const bottomOffset = Math.max(8, Math.round(h * (opts.verticalPosition / 100)));
  const xOffsetPx = Math.round(w * (opts.horizontalOffset / 100));
  const maxBoxWidth = Math.round(w * 0.88);
  const maxTextWidth = Math.max(80, maxBoxWidth - paddingX * 2);

  return {
    fontSize,
    lineHeight,
    paddingX,
    paddingY,
    borderRadius,
    bottomOffset,
    xOffsetPx,
    maxBoxWidth,
    maxTextWidth,
    letterSpacingEm: -0.015,
    fontFamily: '"Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    fontWeight: 700,
    textColor: '#ffffff',
    backgroundColor: '#000000',
    backgroundOpacity: 0.72,
  };
}

/**
 * Format seconds into MM:SS.d (or HH:MM:SS.d if >= 1 hour).
 * @param {number} seconds
 * @returns {string}
 */
export function formatTimestamp(seconds) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const secStr = secs.toFixed(2).padStart(5, '0');
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${secStr}`;
  }
  return `${String(mins).padStart(2, '0')}:${secStr}`;
}

/**
 * Parse timestamps like "01:23.45", "1:23", "00:01:23.4", or "83.45" into seconds.
 * Returns null if invalid.
 * @param {string | number} value
 * @returns {number | null}
 */
export function parseTimestamp(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  const str = String(value ?? '').trim();
  if (!str) return null;

  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    return Number.isFinite(num) && num >= 0 ? num : null;
  }

  const parts = str.split(':');
  if (parts.length < 2 || parts.length > 3) return null;

  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;

  if (parts.length === 2) {
    const [m, s] = nums;
    return m * 60 + s;
  }
  const [h, m, s] = nums;
  return h * 3600 + m * 60 + s;
}
