import path from 'node:path';
import { Font } from '@react-pdf/renderer';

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

  // Never hyphenate words (invoice numbers, emails, addresses)
  Font.registerHyphenationCallback((word) => [word]);
  registered = true;
}
