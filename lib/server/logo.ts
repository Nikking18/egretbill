import { randomUUID } from 'node:crypto';
import sharp, { type Metadata } from 'sharp';
import { ApiError, sanitizeErrorForLog } from './http';
import { getObjectStorage } from './storage';

export const MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB raw input cap
const MAX_INPUT_PIXELS = 25_000_000; // Blocks decompression bombs (e.g. 5000x5000 max)
const ALLOWED_FORMATS = new Set(['png', 'jpeg', 'webp']);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isSupportedLogoMagicAndSafe(raw: Buffer): boolean {
  const headText = raw
    .subarray(0, 512)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();

  if (
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<script') ||
    headText.startsWith('<svg') ||
    headText.startsWith('<?xml') ||
    headText.includes('<script') ||
    headText.includes('<svg') ||
    headText.includes('<html')
  ) {
    return false;
  }

  if (raw.byteLength >= 2) {
    if (raw[0] === 0x50 && raw[1] === 0x4b) return false; // PK
    if (raw[0] === 0x4d && raw[1] === 0x5a) return false; // MZ
    if (raw[0] === 0x23 && raw[1] === 0x21) return false; // #!
  }
  if (
    raw.byteLength >= 4 &&
    raw[0] === 0x7f &&
    raw[1] === 0x45 &&
    raw[2] === 0x4c &&
    raw[3] === 0x46
  ) {
    return false; // ELF
  }

  const isPng = raw.byteLength >= 8 && raw.subarray(0, 8).equals(PNG_MAGIC);
  const isJpeg =
    raw.byteLength >= 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff;
  const isWebp =
    raw.byteLength >= 12 &&
    raw.subarray(0, 4).toString('ascii') === 'RIFF' &&
    raw.subarray(8, 12).toString('ascii') === 'WEBP';

  return isPng || isJpeg || isWebp;
}

/**
 * Decodes, validates format (rejects SVG/GIF/polyglots), auto-orients, strips all EXIF/XMP,
 * bounds to 600x240, and re-encodes as PNG (guaranteed embeddable by @react-pdf/renderer).
 */
export async function sanitizeLogoBuffer(raw: Buffer): Promise<Buffer> {
  if (raw.byteLength === 0) {
    throw new ApiError(400, 'validation_error', 'Logo file is empty.');
  }
  if (raw.byteLength > MAX_LOGO_BYTES) {
    throw new ApiError(413, 'payload_too_large', 'Logo file must be under 2 MB.');
  }
  if (!isSupportedLogoMagicAndSafe(raw)) {
    throw new ApiError(
      400,
      'validation_error',
      'Only PNG, JPEG, and WebP logos are allowed.'
    );
  }

  let metadata: Metadata;
  try {
    metadata = await sharp(raw, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: 'error',
    }).metadata();
  } catch {
    throw new ApiError(
      400,
      'validation_error',
      'Unsupported or corrupted image file. Use PNG, JPEG, or WebP.'
    );
  }

  if (!metadata.format || !ALLOWED_FORMATS.has(metadata.format)) {
    throw new ApiError(
      400,
      'validation_error',
      'Only PNG, JPEG, and WebP logos are allowed.'
    );
  }

  try {
    return await sharp(raw, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: 'error',
    })
      .rotate()
      .resize({ width: 600, height: 240, fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9, palette: false })
      .toBuffer();
  } catch {
    throw new ApiError(
      400,
      'validation_error',
      'Could not process the logo image. Please upload a valid PNG, JPEG, or WebP file.'
    );
  }
}

export function decodeLogoDataUrl(dataUrl: string): Buffer {
  const match = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/i.exec(
    dataUrl.trim()
  );
  if (!match) {
    throw new ApiError(
      400,
      'validation_error',
      'Logo must be a valid PNG, JPEG, or WebP image.'
    );
  }
  const buf = Buffer.from(match[2], 'base64');
  if (buf.byteLength === 0) {
    throw new ApiError(400, 'validation_error', 'Logo file is empty.');
  }
  if (buf.byteLength > MAX_LOGO_BYTES) {
    throw new ApiError(413, 'payload_too_large', 'Logo file must be under 2 MB.');
  }
  return buf;
}

export function makeLogoStorageKey(organizationId: string): string {
  const safeOrg = organizationId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeOrg) {
    throw new Error('Invalid organizationId for logo key');
  }
  return `logos/${safeOrg}/${randomUUID()}.png`;
}

/** Loads an org's sanitized cloud logo as a PNG data URI for @react-pdf/renderer. */
export async function loadOrgLogoDataUri(
  logoStorageKey: string | null | undefined
): Promise<string> {
  if (!logoStorageKey) return '';
  try {
    const obj = await getObjectStorage().get(logoStorageKey);
    if (!obj) return '';
    return `data:image/png;base64,${obj.body.toString('base64')}`;
  } catch (err) {
    console.error('[logo] failed loading cloud logo for PDF render:', sanitizeErrorForLog(err));
    return '';
  }
}
