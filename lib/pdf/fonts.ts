import path from 'node:path';
import { Font } from '@react-pdf/renderer';
import type { HyphenatedPart } from '@react-pdf/font';

const IDEOGRAPH_RE = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Bopomofo}]/u;
const TOKEN_URL_OR_EMAIL_SEP_RE = /[/?&=@_]/;
const TOKEN_SEGMENT_RE =
  /(?:[/?&=_.@:#-]+)?[^/?&=_.@:#-]+(?:[/?&=_.@:#-]+|$)|[/?&=_.@:#-]+/g;
const MAX_INTACT_WORD_LEN = 20;
const MAX_UNBROKEN_CHUNK_LEN = 12;

/**
 * Keeps normal words (<= 20 chars without URL/email separators) intact,
 * while splitting oversized unspaced tokens (URLs, long emails, long invoice
 * numbers, unbroken identifiers) into zero-hyphen breakable chunks so
 * `@react-pdf/renderer` wraps them cleanly inside table and header cells.
 */
export function splitPdfWord(
  word: string,
  fallback?: (w: string) => string[]
): (string | HyphenatedPart)[] {
  if (!word) return [word];
  if (IDEOGRAPH_RE.test(word)) {
    return fallback ? fallback(word) : [word];
  }
  if (word.length <= MAX_UNBROKEN_CHUNK_LEN) {
    return [word];
  }
  if (word.length <= MAX_INTACT_WORD_LEN && !TOKEN_URL_OR_EMAIL_SEP_RE.test(word)) {
    return [word];
  }

  const segments = word.match(TOKEN_SEGMENT_RE) ?? [word];
  const parts: HyphenatedPart[] = [];
  for (const seg of segments) {
    const chars = Array.from(seg);
    if (chars.length <= MAX_UNBROKEN_CHUNK_LEN) {
      parts.push({ string: seg, hyphen: null });
    } else {
      for (let i = 0; i < chars.length; i += MAX_UNBROKEN_CHUNK_LEN) {
        parts.push({
          string: chars.slice(i, i + MAX_UNBROKEN_CHUNK_LEN).join(''),
          hyphen: null,
        });
      }
    }
  }
  return parts.length > 0 ? parts : [word];
}

export const PDF_FONT_SANS: string[] = [
  'NotoSans',
  'NotoSansArabic',
  'NotoSansHebrew',
  'NotoSansCJK',
];

export const PDF_FONT_SERIF: string[] = [
  'NotoSerif',
  'NotoSansArabic',
  'NotoSansHebrew',
  'NotoSansCJK',
];

export function pdfFontFamily(base: 'NotoSans' | 'NotoSerif'): string[] {
  return base === 'NotoSerif' ? PDF_FONT_SERIF : PDF_FONT_SANS;
}

let registered = false;

/**
 * Register bundled Unicode fonts so currency symbols (₹ € £ ¥) as well as
 * Latin, Arabic, Hebrew, and CJK scripts render without missing glyphs.
 */
export function registerPdfFonts(): void {
  if (registered) return;
  const dir = path.join(process.cwd(), 'assets', 'fonts');

  Font.register({
    family: 'NotoSans',
    fonts: [
      { src: path.join(dir, 'NotoSans-Regular.ttf'), fontWeight: 400 },
      { src: path.join(dir, 'NotoSans-Bold.ttf'), fontWeight: 700 },
    ],
  });
  Font.register({
    family: 'NotoSerif',
    fonts: [
      { src: path.join(dir, 'NotoSerif-Regular.ttf'), fontWeight: 400 },
      { src: path.join(dir, 'NotoSerif-Bold.ttf'), fontWeight: 700 },
    ],
  });
  Font.register({
    family: 'NotoSansArabic',
    fonts: [
      { src: path.join(dir, 'NotoSansArabic-Regular.ttf'), fontWeight: 400 },
      { src: path.join(dir, 'NotoSansArabic-Bold.ttf'), fontWeight: 700 },
    ],
  });
  Font.register({
    family: 'NotoSansHebrew',
    fonts: [
      { src: path.join(dir, 'NotoSansHebrew-Regular.ttf'), fontWeight: 400 },
      { src: path.join(dir, 'NotoSansHebrew-Bold.ttf'), fontWeight: 700 },
    ],
  });
  Font.register({
    family: 'NotoSansCJK',
    fonts: [
      { src: path.join(dir, 'MPLUS1p-Regular.ttf'), fontWeight: 400 },
      { src: path.join(dir, 'MPLUS1p-Bold.ttf'), fontWeight: 700 },
    ],
  });

  // Keep normal words intact, but allow zero-hyphen wrapping on oversized URLs, emails, and IDs
  Font.registerHyphenationCallback((word, fallback) => splitPdfWord(word, fallback));
  registered = true;
}
