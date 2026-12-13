import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import { getCaptionMetrics, normalizeCaptionText } from '../shared/captionStyle.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INTER_BOLD_PATH = path.join(__dirname, 'fonts', 'Inter-Bold.ttf');

const FALLBACK_SYSTEM_FONTS = [
  'C:\\Windows\\Fonts\\NirmalaB.ttf',
  'C:\\Windows\\Fonts\\arialbd.ttf',
  'C:\\Windows\\Fonts\\segoeuib.ttf',
].filter((p) => fs.existsSync(p));

function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function needsExtendedFont(text) {
  return /[^\u0000-\u024F\u1E00-\u1EFF\s.,!?;:'"()\-–—/%&$@#0-9]/u.test(text);
}

function getFontFilesForText(text) {
  if (needsExtendedFont(text) && FALLBACK_SYSTEM_FONTS.length > 0) {
    return [INTER_BOLD_PATH, ...FALLBACK_SYSTEM_FONTS];
  }
  return [INTER_BOLD_PATH];
}

function measureTextLine(line, fontSize, letterSpacingEm, fontFiles) {
  if (!line) return { width: 0, height: fontSize };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="400">
    <text x="0" y="200" font-family="Inter, Nirmala UI, Arial, sans-serif" font-weight="700" font-size="${fontSize}" letter-spacing="${letterSpacingEm}em">${escapeXml(line)}</text>
  </svg>`;
  const resvg = new Resvg(svg, {
    font: {
      fontFiles,
      loadSystemFonts: false,
    },
  });
  const box = resvg.getBBox();
  return {
    width: box ? Math.max(0, box.width) : line.length * fontSize * 0.55,
    height: box ? Math.max(0, box.height) : fontSize,
  };
}

/**
 * Compute text measurement, font sizing, and box geometry for a caption phrase.
 */
export function computeCaptionLayout(rawText, videoWidth, videoHeight, options) {
  const text = normalizeCaptionText(rawText);
  if (!text) return null;

  const metrics = getCaptionMetrics(videoWidth, videoHeight, options);
  const fontFiles = getFontFilesForText(text);

  let effectiveFontSize = metrics.fontSize;
  let measured = measureTextLine(text, effectiveFontSize, metrics.letterSpacingEm, fontFiles);

  if (measured.width > metrics.maxTextWidth && measured.width > 0) {
    effectiveFontSize = Math.max(
      10,
      Math.floor(metrics.fontSize * (metrics.maxTextWidth / measured.width))
    );
    measured = measureTextLine(text, effectiveFontSize, metrics.letterSpacingEm, fontFiles);
  }

  const effectiveLineHeight = Math.round(effectiveFontSize * 1.24);
  const boxWidth = Math.min(
    metrics.maxBoxWidth,
    Math.max(36, Math.ceil(measured.width + metrics.paddingX * 2))
  );
  const boxHeight = Math.max(22, Math.ceil(effectiveLineHeight + metrics.paddingY * 2));

  // Measure representative cap+descender metrics for optical vertical centering
  const refSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="500" height="300">
    <text x="0" y="150" font-family="Inter, Nirmala UI, Arial, sans-serif" font-weight="700" font-size="${effectiveFontSize}" letter-spacing="${metrics.letterSpacingEm}em">shuru tak.</text>
  </svg>`;
  const refBox = new Resvg(refSvg, {
    font: { fontFiles, loadSystemFonts: false },
  }).getBBox();
  const visualCenterRelativeToBaseline = refBox
    ? refBox.y + refBox.height / 2 - 150
    : -effectiveFontSize * 0.34;

  const slotCenterY = boxHeight / 2;
  const baselineY = slotCenterY - visualCenterRelativeToBaseline;

  return {
    text,
    metrics,
    fontFiles,
    effectiveFontSize,
    boxWidth,
    boxHeight,
    baselineY,
  };
}

function buildCaptionGroupSvg(layout, offsetX = 0, offsetY = 0) {
  const { text, metrics, effectiveFontSize, boxWidth, boxHeight, baselineY } = layout;
  return `<g transform="translate(${offsetX}, ${offsetY})">
  <rect x="0" y="0" width="${boxWidth}" height="${boxHeight}" rx="${metrics.borderRadius}" ry="${metrics.borderRadius}" fill="${metrics.backgroundColor}" fill-opacity="${metrics.backgroundOpacity}" />
  <text x="${boxWidth / 2}" y="${baselineY.toFixed(2)}" text-anchor="middle" font-family="Inter, Nirmala UI, Arial, sans-serif" font-weight="700" font-size="${effectiveFontSize}" letter-spacing="${metrics.letterSpacingEm}em" fill="${metrics.textColor}">${escapeXml(text)}</text>
</g>`;
}

/**
 * Render a single-line caption phrase to a transparent PNG buffer matching the
 * rounded black box style in the reference image.
 *
 * @param {string} rawText
 * @param {number} videoWidth
 * @param {number} videoHeight
 * @param {object} [options]
 * @returns {{ png: Buffer, width: number, height: number } | null}
 */
export function renderCaptionPng(rawText, videoWidth, videoHeight, options) {
  const layout = computeCaptionLayout(rawText, videoWidth, videoHeight, options);
  if (!layout) return null;

  const { boxWidth, boxHeight, fontFiles } = layout;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${boxWidth}" height="${boxHeight}" viewBox="0 0 ${boxWidth} ${boxHeight}">
  ${buildCaptionGroupSvg(layout, 0, 0)}
</svg>`;

  const rendered = new Resvg(svg, {
    font: {
      fontFiles,
      loadSystemFonts: false,
    },
  }).render();

  return {
    png: rendered.asPng(),
    width: boxWidth,
    height: boxHeight,
  };
}

/**
 * Render a fully transparent PNG strip of fixed dimensions for silent gaps in concat overlay.
 */
export function renderTransparentStripPng(stripWidth, stripHeight) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${stripWidth}" height="${stripHeight}" viewBox="0 0 ${stripWidth} ${stripHeight}"></svg>`;
  return new Resvg(svg).render().asPng();
}

/**
 * Render a caption phrase into a fixed-width/height transparent strip PNG so FFmpeg's
 * concat demuxer can stream all captions in a single pass with uniform frame dimensions.
 */
export function renderCaptionStripPng(layout, stripWidth, stripHeight) {
  const { metrics, fontFiles, boxWidth, boxHeight } = layout;
  const boxX = Math.max(
    8,
    Math.min(stripWidth - boxWidth - 8, Math.round((stripWidth - boxWidth) / 2 + metrics.xOffsetPx))
  );
  const boxY = Math.max(0, stripHeight - boxHeight);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${stripWidth}" height="${stripHeight}" viewBox="0 0 ${stripWidth} ${stripHeight}">
  ${buildCaptionGroupSvg(layout, boxX, boxY)}
</svg>`;

  const rendered = new Resvg(svg, {
    font: {
      fontFiles,
      loadSystemFonts: false,
    },
  }).render();

  return rendered.asPng();
}
