import { createHash, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import sharp, { type Metadata } from 'sharp';
import { ApiError } from './http';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_ATTACHMENTS_PER_INVOICE = 5;
export const MAX_ATTACHMENT_CONTENT_LENGTH = 6_000_000;

export type AllowedAttachmentMime =
  | 'application/pdf'
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp';

export interface SniffedAttachment {
  contentType: AllowedAttachmentMime;
  ext: 'pdf' | 'png' | 'jpg' | 'webp';
  sha256: string;
  sizeBytes: number;
  sanitizedBuffer: Buffer;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const EMBEDDED_MARKUP_RE =
  /<(?:script|svg|!doctype\s+html|html|body|iframe|object|embed|meta)(?=[\s>/])/i;
const STRICT_LITERAL_MARKUP_RE =
  /<(?:script|!doctype\s+html|html|body|iframe|object|embed|meta)(?=[\s>/])|<svg(?:\s+[^>]*(?:onload|onerror|on\w+\s*=|xmlns\s*=|href\s*=)|\/[^\s>]*=)/i;

const ALWAYS_BLOCKED_PDF_NAMES = new Set([
  'JavaScript',
  'JS',
  'Launch',
  'SubmitForm',
  'ImportData',
  'RichMedia',
  'XFA',
  'EmbeddedFile',
  'GoToR',
  'GoToE',
  'Named',
  'Rendition',
  'Screen',
  'Movie',
  'Sound',
  '3D',
  'U3D',
  'PRC',
  'GoTo3DView',
  'MediaClip',
  'AcroForm',
  'Widget',
  'ResetForm',
  'Hide',
  'SetOCGState',
  'Filespec',
  'EF',
  'Encrypt',
  'Crypt',
]);
const ALLOWED_OPEN_ACTION_FIT_NAMES = new Set([
  'XYZ',
  'Fit',
  'FitH',
  'FitV',
  'FitR',
  'FitB',
  'FitBH',
  'FitBV',
]);
const RESOURCE_DICT_KEYS = new Set([
  'ExtGState',
  'Font',
  'XObject',
  'ColorSpace',
  'Pattern',
  'Shading',
  'Properties',
]);
const NON_RESOURCE_TYPES = new Set(['Catalog', 'Page', 'Pages', 'Annot', 'Sig']);
const FONT_STREAM_REF_KEYS = new Set(['FontFile', 'FontFile2', 'FontFile3']);
const NON_RESOURCE_KEYS = new Set([
  'FT',
  'Root',
  'Pages',
  'Kids',
  'Contents',
  'Annots',
  'AcroForm',
  'OpenAction',
  'Names',
  'Outlines',
  'Resources',
  'ExtGState',
]);
const ACTION_WIDGET_ANNOT_KEYS = new Set([
  'S',
  'Next',
  'URI',
  'A',
  'Rect',
  'F',
  'T',
  'V',
]);
const AA_VALUE_TRIGGER_AND_ACTION_KEYS = new Set([
  'O',
  'E',
  'X',
  'D',
  'U',
  'Fo',
  'Bl',
  'PO',
  'PC',
  'PV',
  'PI',
  'K',
  'F',
  'V',
  'C',
  'W',
  'S',
  'Next',
  'URI',
  'A',
]);
const VALID_IMAGE_FILTERS = new Set([
  'FlateDecode',
  'DCTDecode',
  'JPXDecode',
  'JBIG2Decode',
  'CCITTFaxDecode',
]);
const VALID_FONT_FILTERS = new Set(['FlateDecode']);
const MAX_PDF_DECOMPRESSED_STREAM_BYTES = 10 * 1024 * 1024;
const MAX_PDF_DECOMPRESSED_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_DICT_DEPTH = 64;
const MAX_PDF_STREAMS = 2_000;

function isPdfWhitespace(b: number): boolean {
  return (
    b === 0x00 ||
    b === 0x09 ||
    b === 0x0a ||
    b === 0x0c ||
    b === 0x0d ||
    b === 0x20
  );
}

function isPdfDelimiter(b: number): boolean {
  return (
    b === 0x28 || // (
    b === 0x29 || // )
    b === 0x3c || // <
    b === 0x3e || // >
    b === 0x5b || // [
    b === 0x5d || // ]
    b === 0x7b || // {
    b === 0x7d || // }
    b === 0x2f || // /
    b === 0x25    // %
  );
}

function isHexDigit(b: number): boolean {
  return (
    (b >= 0x30 && b <= 0x39) ||
    (b >= 0x41 && b <= 0x46) ||
    (b >= 0x61 && b <= 0x66)
  );
}

function decodePdfName(rawName: string): string {
  const decoded = rawName.includes('#')
    ? rawName.replace(/#([0-9A-Fa-f]{2})/g, (_m, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16))
      )
    : rawName;
  return decoded.replace(/\0/g, '');
}

function readPdfLiteralString(
  buf: Buffer,
  startIdx: number
): { text: string; nextIdx: number } {
  let i = startIdx + 1;
  let depth = 1;
  const bytes: number[] = [];
  while (i < buf.length && depth > 0) {
    const b = buf[i];
    if (b === 0x5c) {
      i += 1;
      if (i >= buf.length) break;
      const esc = buf[i];
      if (esc === 0x6e) {
        bytes.push(0x0a);
        i += 1;
      } else if (esc === 0x72) {
        bytes.push(0x0d);
        i += 1;
      } else if (esc === 0x74) {
        bytes.push(0x09);
        i += 1;
      } else if (esc === 0x62) {
        bytes.push(0x08);
        i += 1;
      } else if (esc === 0x66) {
        bytes.push(0x0c);
        i += 1;
      } else if (esc === 0x0d) {
        i += 1;
        if (i < buf.length && buf[i] === 0x0a) i += 1;
      } else if (esc === 0x0a) {
        i += 1;
      } else if (esc >= 0x30 && esc <= 0x37) {
        let oct = esc - 0x30;
        i += 1;
        for (let k = 0; k < 2 && i < buf.length; k += 1) {
          const d = buf[i];
          if (d >= 0x30 && d <= 0x37) {
            oct = (oct << 3) + (d - 0x30);
            i += 1;
          } else {
            break;
          }
        }
        bytes.push(oct & 0xff);
      } else {
        bytes.push(esc);
        i += 1;
      }
      continue;
    }
    if (b === 0x28) {
      depth += 1;
      bytes.push(b);
      i += 1;
      continue;
    }
    if (b === 0x29) {
      depth -= 1;
      if (depth > 0) {
        bytes.push(b);
      }
      i += 1;
      continue;
    }
    bytes.push(b);
    i += 1;
  }
  if (depth > 0) {
    throw new ApiError(400, 'validation_error', 'Invalid or malformed PDF file.');
  }
  return {
    text: Buffer.from(bytes).toString('latin1'),
    nextIdx: i,
  };
}

function validatePdfUriTarget(rawUri: string): void {
  if (/[\x00-\x1f\x7f]/.test(rawUri)) {
    throw new ApiError(
      400,
      'validation_error',
      'PDF contains unsupported active content or embedded scripts.'
    );
  }
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.startsWith('\\\\')) {
    throw new ApiError(
      400,
      'validation_error',
      'PDF contains unsupported active content or embedded scripts.'
    );
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return;
      }
    } catch {
      // fall through
    }
  } else if (/^mailto:/i.test(trimmed) && trimmed.length > 7) {
    return;
  }
  throw new ApiError(
    400,
    'validation_error',
    'PDF contains unsupported active content or embedded scripts.'
  );
}

function trySkipPdfHexString(buf: Buffer, startIdx: number): number {
  let j = startIdx + 1;
  while (j < buf.length) {
    const b = buf[j];
    if (b === 0x3e) {
      return j + 1;
    }
    if (!isHexDigit(b) && !isPdfWhitespace(b)) {
      return -1;
    }
    j += 1;
  }
  return -1;
}

function skipWhitespaceAndComments(
  buf: Buffer,
  latin1: string,
  startIdx: number
): number {
  let i = startIdx;
  while (i < buf.length) {
    const b = buf[i];
    if (isPdfWhitespace(b)) {
      i += 1;
      continue;
    }
    if (b === 0x25) {
      const lineStart = i;
      while (i < buf.length && buf[i] !== 0x0a && buf[i] !== 0x0d) {
        i += 1;
      }
      if (EMBEDDED_MARKUP_RE.test(latin1.slice(lineStart, i))) {
        throw new ApiError(
          400,
          'validation_error',
          'Unsupported or unsafe file content detected in PDF.'
        );
      }
      continue;
    }
    break;
  }
  return i;
}

function validateOpenActionDestination(
  buf: Buffer,
  latin1: string,
  startAfterOpenAction: number
): number {
  let i = skipWhitespaceAndComments(buf, latin1, startAfterOpenAction);
  if (i >= buf.length || buf[i] !== 0x5b) {
    throw new ApiError(
      400,
      'validation_error',
      'PDF contains unsupported active content or embedded scripts.'
    );
  }
  i += 1;

  let hasPageRef = false;
  let hasFitName = false;
  let tokenCount = 0;
  let prev2Int = false;
  let prev1Int = false;
  const maxEnd = Math.min(buf.length, i + 1024);

  while (i < maxEnd) {
    i = skipWhitespaceAndComments(buf, latin1, i);
    if (i >= maxEnd) break;
    const b = buf[i];
    if (b === 0x5d) {
      if (!hasPageRef || !hasFitName) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported active content or embedded scripts.'
        );
      }
      return i + 1;
    }
    if (isPdfDelimiter(b) && b !== 0x2f) {
      throw new ApiError(
        400,
        'validation_error',
        'PDF contains unsupported active content or embedded scripts.'
      );
    }

    tokenCount += 1;
    if (tokenCount > 32) {
      throw new ApiError(
        400,
        'validation_error',
        'PDF contains unsupported active content or embedded scripts.'
      );
    }

    if (b === 0x2f) {
      const nameStart = i + 1;
      let j = nameStart;
      while (j < maxEnd && !isPdfWhitespace(buf[j]) && !isPdfDelimiter(buf[j])) {
        j += 1;
      }
      const name = decodePdfName(latin1.slice(nameStart, j));
      if (!ALLOWED_OPEN_ACTION_FIT_NAMES.has(name)) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported active content or embedded scripts.'
        );
      }
      hasFitName = true;
      prev2Int = false;
      prev1Int = false;
      i = j;
      continue;
    }

    const tokStart = i;
    while (i < maxEnd && !isPdfWhitespace(buf[i]) && !isPdfDelimiter(buf[i])) {
      i += 1;
    }
    const tok = latin1.slice(tokStart, i);
    if (tok === 'R') {
      if (!prev2Int || !prev1Int) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported active content or embedded scripts.'
        );
      }
      hasPageRef = true;
      prev2Int = false;
      prev1Int = false;
    } else if (/^\d+$/.test(tok)) {
      prev2Int = prev1Int;
      prev1Int = true;
    } else if (tok === 'null' || /^(?:-?\d+(?:\.\d+)?|\.\d+)$/.test(tok)) {
      prev2Int = false;
      prev1Int = false;
    } else {
      throw new ApiError(
        400,
        'validation_error',
        'PDF contains unsupported active content or embedded scripts.'
      );
    }
  }

  throw new ApiError(
    400,
    'validation_error',
    'PDF contains unsupported active content or embedded scripts.'
  );
}

interface PdfDictFrame {
  parentKey: string | null;
  pendingKey: string | null;
  tokensSinceKey: number;
  tentativeInt1: number | null;
  tentativeInt2: number | null;
  arrayDepth: number;
  arrayTentativeInt1: number | null;
  arrayTentativeInt2: number | null;
  arrayTokensSinceInt: number;
  isFlate: boolean;
  isImageSubtype: boolean;
  isXmlMetadata: boolean;
  isObjStm: boolean;
  filters: string[];
  hasUnsupportedFilter: boolean;
  hasIndirectFilter: boolean;
  hasDecodeParms: boolean;
  hasAaKey: boolean;
  hasActionOrWidgetKey: boolean;
  inAaValueSubtree: boolean;
  isInlineAaIndirectResources: boolean;
  directLength: number | null;
}

interface PdfSharedScanState {
  resourcesDictObjNums: Set<number>;
  resourceSubdictObjNums: Set<number>;
  pendingIndirectResourceSubdictPairs: Array<[number, number]>;
  fontStreamObjNums: Set<number>;
  typedNonResourceObjs: Set<number>;
  nonResourceRefObjNums: Set<number>;
  aaCandidateObjNums: Set<number>;
  aaValueObjNums: Set<number>;
  objsWithAaTriggerKeys: Set<number>;
  inlineAaIndirectResourcesCandidates: Set<number>;
}

interface PdfStreamMeta {
  isFlate: boolean;
  isImageSubtype: boolean;
  isXmlMetadata: boolean;
  isObjStm: boolean;
  filters: string[];
  hasUnsupportedFilter: boolean;
  hasIndirectFilter: boolean;
  hasDecodeParms: boolean;
  directLength: number | null;
}

function isValidImageFilter(meta: PdfStreamMeta): boolean {
  if (meta.hasIndirectFilter || meta.hasUnsupportedFilter) return false;
  if (meta.filters.length === 0) return false;
  return meta.filters.every((f) => VALID_IMAGE_FILTERS.has(f));
}

function isValidFontFilter(meta: PdfStreamMeta): boolean {
  if (meta.hasIndirectFilter || meta.hasUnsupportedFilter) return false;
  return meta.filters.every((f) => VALID_FONT_FILTERS.has(f));
}

function findPdfEndstream(
  buf: Buffer,
  streamStart: number,
  directLength: number | null
): { streamEnd: number; nextIdx: number } {
  let searchFrom = streamStart;
  while (searchFrom < buf.length) {
    const idx = buf.indexOf('endstream', searchFrom, 'ascii');
    if (idx === -1) break;
    const prevOk =
      idx === streamStart ||
      buf[idx - 1] === 0x0a ||
      buf[idx - 1] === 0x0d ||
      isPdfWhitespace(buf[idx - 1]);
    const afterIdx = idx + 9;
    const nextOk =
      afterIdx >= buf.length ||
      isPdfWhitespace(buf[afterIdx]) ||
      isPdfDelimiter(buf[afterIdx]);
    if (prevOk && nextOk) {
      let streamEnd = idx;
      if (streamEnd > streamStart && buf[streamEnd - 1] === 0x0a) {
        streamEnd -= 1;
        if (streamEnd > streamStart && buf[streamEnd - 1] === 0x0d) {
          streamEnd -= 1;
        }
      } else if (streamEnd > streamStart && buf[streamEnd - 1] === 0x0d) {
        streamEnd -= 1;
      }

      if (directLength !== null) {
        if (directLength < 0 || streamStart + directLength > idx) {
          throw new ApiError(400, 'validation_error', 'Invalid or malformed PDF file.');
        }
      }

      return { streamEnd, nextIdx: afterIdx };
    }
    searchFrom = idx + 9;
  }

  throw new ApiError(400, 'validation_error', 'Invalid or malformed PDF file.');
}

function scanPdfTokens(
  buf: Buffer,
  options: {
    isStreamPayload: boolean;
    totalDecompressedRef: { bytes: number };
    streamCountRef: { count: number };
    depth: number;
    shared?: PdfSharedScanState;
  }
): void {
  const latin1 = buf.toString('latin1');
  const dictStack: PdfDictFrame[] = [];
  let lastClosedTopDict: PdfStreamMeta | null = null;
  let currentObjNum: number | null = null;
  let topInt1: number | null = null;
  let topInt2: number | null = null;

  const shared: PdfSharedScanState = options.shared ?? {
    resourcesDictObjNums: new Set<number>(),
    resourceSubdictObjNums: new Set<number>(),
    pendingIndirectResourceSubdictPairs: [],
    fontStreamObjNums: new Set<number>(),
    typedNonResourceObjs: new Set<number>(),
    nonResourceRefObjNums: new Set<number>(),
    aaCandidateObjNums: new Set<number>(),
    aaValueObjNums: new Set<number>(),
    objsWithAaTriggerKeys: new Set<number>(),
    inlineAaIndirectResourcesCandidates: new Set<number>(),
  };
  const {
    resourcesDictObjNums,
    resourceSubdictObjNums,
    pendingIndirectResourceSubdictPairs,
    fontStreamObjNums,
    typedNonResourceObjs,
    nonResourceRefObjNums,
    aaCandidateObjNums,
    aaValueObjNums,
    objsWithAaTriggerKeys,
    inlineAaIndirectResourcesCandidates,
  } = shared;
  const binaryStreamRanges: Array<[number, number]> = [];
  const deferredStreams: Array<{
    objNum: number | null;
    streamStart: number;
    streamEnd: number;
    meta: PdfStreamMeta;
  }> = [];

  const finalizePendingValue = (frame: PdfDictFrame) => {
    if (frame.pendingKey === 'Length' && frame.tokensSinceKey === 1 && frame.tentativeInt1 !== null) {
      frame.directLength = frame.tentativeInt1;
    }
    frame.pendingKey = null;
    frame.tokensSinceKey = 0;
    frame.tentativeInt1 = null;
    frame.tentativeInt2 = null;
  };

  let i = 0;
  while (i < buf.length) {
    const b = buf[i];

    if (isPdfWhitespace(b)) {
      i += 1;
      continue;
    }

    // PDF comment %...
    if (b === 0x25) {
      const lineStart = i;
      while (i < buf.length && buf[i] !== 0x0a && buf[i] !== 0x0d) {
        i += 1;
      }
      if (EMBEDDED_MARKUP_RE.test(latin1.slice(lineStart, i))) {
        throw new ApiError(
          400,
          'validation_error',
          'Unsupported or unsafe file content detected in PDF.'
        );
      }
      continue;
    }

    // PDF literal string (...)
    if (b === 0x28) {
      const frame = dictStack[dictStack.length - 1];
      if (frame) {
        if (frame.arrayDepth === 0 && frame.pendingKey !== null) {
          if (frame.pendingKey === 'Filter') {
            frame.hasUnsupportedFilter = true;
          }
          finalizePendingValue(frame);
        } else if (frame.arrayDepth > 0) {
          frame.arrayTentativeInt1 = null;
          frame.arrayTentativeInt2 = null;
          frame.arrayTokensSinceInt = 0;
          if (frame.pendingKey === 'Filter') {
            frame.hasUnsupportedFilter = true;
          }
        }
      }
      topInt1 = null;
      topInt2 = null;
      const lit = readPdfLiteralString(buf, i);
      if (STRICT_LITERAL_MARKUP_RE.test(lit.text)) {
        throw new ApiError(
          400,
          'validation_error',
          'Unsupported or unsafe file content detected in PDF.'
        );
      }
      i = lit.nextIdx;
      continue;
    }

    // Unexpected closing )
    if (b === 0x29) {
      i += 1;
      continue;
    }

    // Dictionary open << or hex string <...> or raw markup <script>/<svg>/<!doctype
    if (b === 0x3c) {
      if (i + 1 < buf.length && buf[i + 1] === 0x3c) {
        if (dictStack.length >= MAX_DICT_DEPTH) {
          throw new ApiError(400, 'validation_error', 'Invalid or malformed PDF file.');
        }
        const parent = dictStack[dictStack.length - 1];
        let parentKey: string | null = null;
        let inAaValueSubtree = false;
        if (parent) {
          parentKey = parent.pendingKey;
          inAaValueSubtree =
            parent.inAaValueSubtree || parent.pendingKey === 'AA';
          if (parent.arrayDepth === 0 && parent.pendingKey !== null) {
            if (parent.pendingKey === 'Filter') {
              parent.hasUnsupportedFilter = true;
            }
            finalizePendingValue(parent);
          } else if (parent.arrayDepth > 0) {
            parent.arrayTentativeInt1 = null;
            parent.arrayTentativeInt2 = null;
            parent.arrayTokensSinceInt = 0;
            if (parent.pendingKey === 'Filter') {
              parent.hasUnsupportedFilter = true;
            }
          }
        }
        dictStack.push({
          parentKey,
          pendingKey: null,
          tokensSinceKey: 0,
          tentativeInt1: null,
          tentativeInt2: null,
          arrayDepth: 0,
          arrayTentativeInt1: null,
          arrayTentativeInt2: null,
          arrayTokensSinceInt: 0,
          isFlate: false,
          isImageSubtype: false,
          isXmlMetadata: false,
          isObjStm: false,
          filters: [],
          hasUnsupportedFilter: false,
          hasIndirectFilter: false,
          hasDecodeParms: false,
          hasAaKey: false,
          hasActionOrWidgetKey: false,
          inAaValueSubtree,
          isInlineAaIndirectResources: false,
          directLength: null,
        });
        topInt1 = null;
        topInt2 = null;
        i += 2;
        continue;
      }

      const hexEnd = trySkipPdfHexString(buf, i);
      if (hexEnd !== -1) {
        const frame = dictStack[dictStack.length - 1];
        if (frame) {
          if (frame.arrayDepth === 0 && frame.pendingKey !== null) {
            if (frame.pendingKey === 'Filter') {
              frame.hasUnsupportedFilter = true;
            }
            finalizePendingValue(frame);
          } else if (frame.arrayDepth > 0) {
            frame.arrayTentativeInt1 = null;
            frame.arrayTentativeInt2 = null;
            frame.arrayTokensSinceInt = 0;
            if (frame.pendingKey === 'Filter') {
              frame.hasUnsupportedFilter = true;
            }
          }
        }
        topInt1 = null;
        topInt2 = null;
        i = hexEnd;
        continue;
      }

      if (EMBEDDED_MARKUP_RE.test(latin1.slice(i, i + 64))) {
        throw new ApiError(
          400,
          'validation_error',
          'Unsupported or unsafe file content detected in PDF.'
        );
      }
      i += 1;
      continue;
    }

    // Dictionary close >>
    if (b === 0x3e) {
      if (i + 1 < buf.length && buf[i + 1] === 0x3e) {
        const popped = dictStack.pop();
        if (popped) {
          if (popped.pendingKey !== null) {
            finalizePendingValue(popped);
          }
          if (popped.hasAaKey && popped.hasActionOrWidgetKey) {
            throw new ApiError(
              400,
              'validation_error',
              'PDF contains unsupported active content or embedded scripts.'
            );
          }
          if (popped.parentKey === 'AA' && popped.hasActionOrWidgetKey) {
            throw new ApiError(
              400,
              'validation_error',
              'PDF contains unsupported active content or embedded scripts.'
            );
          }
          if (popped.isInlineAaIndirectResources && currentObjNum !== null) {
            inlineAaIndirectResourcesCandidates.add(currentObjNum);
          }
          if (dictStack.length === 0) {
            lastClosedTopDict = {
              isFlate: popped.isFlate,
              isImageSubtype: popped.isImageSubtype,
              isXmlMetadata: popped.isXmlMetadata,
              isObjStm: popped.isObjStm,
              filters: popped.filters,
              hasUnsupportedFilter: popped.hasUnsupportedFilter,
              hasIndirectFilter: popped.hasIndirectFilter,
              hasDecodeParms: popped.hasDecodeParms,
              directLength: popped.directLength,
            };
          }
        }
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // Array delimiters [ ]
    if (b === 0x5b) {
      const frame = dictStack[dictStack.length - 1];
      if (frame) {
        if (frame.arrayDepth === 0 && frame.tokensSinceKey > 0) {
          finalizePendingValue(frame);
        }
        frame.arrayDepth += 1;
        frame.arrayTentativeInt1 = null;
        frame.arrayTentativeInt2 = null;
        frame.arrayTokensSinceInt = 0;
        if (frame.arrayDepth > 1 && frame.pendingKey === 'Filter') {
          frame.hasUnsupportedFilter = true;
        }
      }
      topInt1 = null;
      topInt2 = null;
      i += 1;
      continue;
    }

    if (b === 0x5d) {
      const frame = dictStack[dictStack.length - 1];
      if (frame && frame.arrayDepth > 0) {
        frame.arrayDepth -= 1;
        frame.arrayTentativeInt1 = null;
        frame.arrayTentativeInt2 = null;
        frame.arrayTokensSinceInt = 0;
        if (frame.arrayDepth === 0) {
          finalizePendingValue(frame);
        }
      }
      topInt1 = null;
      topInt2 = null;
      i += 1;
      continue;
    }

    // Brace delimiters { }
    if (b === 0x7b || b === 0x7d) {
      i += 1;
      continue;
    }

    // PDF Name token /...
    if (b === 0x2f) {
      const nameStart = i + 1;
      let j = nameStart;
      while (j < buf.length && !isPdfWhitespace(buf[j]) && !isPdfDelimiter(buf[j])) {
        j += 1;
      }
      const name = decodePdfName(latin1.slice(nameStart, j));
      topInt1 = null;
      topInt2 = null;

      if (ALWAYS_BLOCKED_PDF_NAMES.has(name)) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported active content or embedded scripts.'
        );
      }

      if (name === 'OpenAction') {
        const frame = dictStack[dictStack.length - 1];
        if (frame && frame.arrayDepth === 0 && frame.pendingKey !== null && frame.tokensSinceKey > 0) {
          finalizePendingValue(frame);
        }
        i = validateOpenActionDestination(buf, latin1, j);
        if (frame && frame.arrayDepth === 0) {
          frame.pendingKey = null;
          frame.tokensSinceKey = 0;
        }
        continue;
      }

      const frame = dictStack[dictStack.length - 1];
      if (name === 'URI' && !(frame && frame.arrayDepth === 0 && frame.pendingKey === 'S')) {
        const afterUri = skipWhitespaceAndComments(buf, latin1, j);
        if (afterUri < buf.length && buf[afterUri] === 0x28) {
          const lit = readPdfLiteralString(buf, afterUri);
          validatePdfUriTarget(lit.text);
        } else if (
          afterUri < buf.length &&
          buf[afterUri] === 0x3c &&
          afterUri + 1 < buf.length &&
          buf[afterUri + 1] === 0x3c
        ) {
          // /URI << /Base (...) >> in Catalog is allowed
        } else {
          throw new ApiError(
            400,
            'validation_error',
            'PDF contains unsupported active content or embedded scripts.'
          );
        }
      }

      if (name === 'AA' && frame) {
        if (frame.arrayDepth > 0 || frame.pendingKey !== null) {
          throw new ApiError(
            400,
            'validation_error',
            'PDF contains unsupported active content or embedded scripts.'
          );
        }
        const parentFrame =
          dictStack.length >= 2 ? dictStack[dictStack.length - 2] : undefined;
        const inDirectResourcesSubdict =
          frame.parentKey !== null &&
          RESOURCE_DICT_KEYS.has(frame.parentKey) &&
          parentFrame?.parentKey === 'Resources';
        const inIndirectResourcesSubdict =
          !options.isStreamPayload &&
          dictStack.length === 2 &&
          frame.parentKey !== null &&
          RESOURCE_DICT_KEYS.has(frame.parentKey) &&
          parentFrame?.parentKey === null &&
          currentObjNum !== null;

        if (inDirectResourcesSubdict) {
          frame.hasAaKey = true;
        } else if (inIndirectResourcesSubdict) {
          frame.hasAaKey = true;
          frame.isInlineAaIndirectResources = true;
        } else if (
          !options.isStreamPayload &&
          dictStack.length === 1 &&
          currentObjNum !== null
        ) {
          frame.hasAaKey = true;
          aaCandidateObjNums.add(currentObjNum);
        } else {
          throw new ApiError(
            400,
            'validation_error',
            'PDF contains unsupported active content or embedded scripts.'
          );
        }
      }

      if (frame) {
        if (frame.arrayDepth === 0) {
          if (frame.pendingKey !== null && frame.tokensSinceKey > 0) {
            finalizePendingValue(frame);
          }
          if (frame.pendingKey === null) {
            frame.pendingKey = name;
            frame.tokensSinceKey = 0;
            if (name === 'DecodeParms' || name === 'DP') {
              frame.hasDecodeParms = true;
            }
            if (
              frame.inAaValueSubtree &&
              AA_VALUE_TRIGGER_AND_ACTION_KEYS.has(name)
            ) {
              throw new ApiError(
                400,
                'validation_error',
                'PDF contains unsupported active content or embedded scripts.'
              );
            }
            if (
              !options.isStreamPayload &&
              currentObjNum !== null &&
              AA_VALUE_TRIGGER_AND_ACTION_KEYS.has(name)
            ) {
              objsWithAaTriggerKeys.add(currentObjNum);
            }
            if (ACTION_WIDGET_ANNOT_KEYS.has(name)) {
              frame.hasActionOrWidgetKey = true;
              if (dictStack.length === 1 && currentObjNum !== null) {
                typedNonResourceObjs.add(currentObjNum);
              }
            }
            if (
              dictStack.length === 1 &&
              NON_RESOURCE_KEYS.has(name) &&
              currentObjNum !== null
            ) {
              typedNonResourceObjs.add(currentObjNum);
            }
          } else {
            // `name` is the Name value for `frame.pendingKey`
            if (frame.pendingKey === 'Type') {
              if (NON_RESOURCE_TYPES.has(name) && currentObjNum !== null) {
                typedNonResourceObjs.add(currentObjNum);
              } else if (name === 'Metadata') {
                frame.isXmlMetadata = true;
              } else if (name === 'ObjStm') {
                frame.isObjStm = true;
              }
            } else if (frame.pendingKey === 'Subtype') {
              if (name === 'Image') {
                frame.isImageSubtype = true;
              } else if (name === 'XML') {
                frame.isXmlMetadata = true;
              } else if (name === 'Widget') {
                frame.hasActionOrWidgetKey = true;
                if (dictStack.length === 1 && currentObjNum !== null) {
                  typedNonResourceObjs.add(currentObjNum);
                }
              }
            } else if (frame.pendingKey === 'Filter') {
              frame.filters.push(name);
              if (name === 'FlateDecode') {
                frame.isFlate = true;
              }
            }
            finalizePendingValue(frame);
          }
        } else {
          frame.arrayTentativeInt1 = null;
          frame.arrayTentativeInt2 = null;
          frame.arrayTokensSinceInt = 0;
          if (frame.pendingKey === 'Filter') {
            frame.filters.push(name);
            if (name === 'FlateDecode') {
              frame.isFlate = true;
            }
          }
        }
      }

      i = j;
      continue;
    }

    // Regular word / keyword / number token
    const tokStart = i;
    while (i < buf.length && !isPdfWhitespace(buf[i]) && !isPdfDelimiter(buf[i])) {
      i += 1;
    }
    const tok = latin1.slice(tokStart, i);

    if (
      !options.isStreamPayload &&
      dictStack.length > 0 &&
      (tok === 'obj' || tok === 'endobj' || tok === 'stream')
    ) {
      throw new ApiError(400, 'validation_error', 'Invalid or malformed PDF file.');
    }

    if (!options.isStreamPayload && dictStack.length === 0) {
      if (/^\d+$/.test(tok)) {
        topInt2 = topInt1;
        topInt1 = Number.parseInt(tok, 10);
      } else if (tok === 'obj' && topInt2 !== null) {
        currentObjNum = topInt2;
        lastClosedTopDict = null;
        topInt1 = null;
        topInt2 = null;
      } else if (tok === 'endobj') {
        currentObjNum = null;
        lastClosedTopDict = null;
        topInt1 = null;
        topInt2 = null;
      } else if (tok === 'stream' && lastClosedTopDict !== null) {
        topInt1 = null;
        topInt2 = null;
        options.streamCountRef.count += 1;
        if (options.streamCountRef.count > MAX_PDF_STREAMS) {
          throw new ApiError(
            400,
            'validation_error',
            'PDF exceeds maximum stream count.'
          );
        }

        let streamStart = i;
        if (streamStart < buf.length && buf[streamStart] === 0x0d) {
          streamStart += 1;
          if (streamStart < buf.length && buf[streamStart] === 0x0a) {
            streamStart += 1;
          }
        } else if (streamStart < buf.length && buf[streamStart] === 0x0a) {
          streamStart += 1;
        }

        const { streamEnd, nextIdx } = findPdfEndstream(
          buf,
          streamStart,
          lastClosedTopDict.directLength
        );
        const meta = lastClosedTopDict;
        lastClosedTopDict = null;

        if (
          !meta.isObjStm &&
          !meta.isXmlMetadata &&
          meta.isImageSubtype &&
          isValidImageFilter(meta)
        ) {
          binaryStreamRanges.push([streamStart, streamEnd]);
        } else {
          deferredStreams.push({
            objNum: currentObjNum,
            streamStart,
            streamEnd,
            meta,
          });
        }

        i = nextIdx;
        continue;
      } else {
        topInt1 = null;
        topInt2 = null;
      }
    } else {
      const frame = dictStack[dictStack.length - 1];
      if (frame && frame.arrayDepth === 0 && frame.pendingKey !== null) {
        if (/^\d+$/.test(tok)) {
          const val = Number.parseInt(tok, 10);
          if (frame.tokensSinceKey === 0) {
            frame.tentativeInt1 = val;
            frame.tokensSinceKey = 1;
          } else if (frame.tokensSinceKey === 1) {
            frame.tentativeInt2 = val;
            frame.tokensSinceKey = 2;
          } else {
            if (frame.pendingKey === 'Filter') {
              frame.hasUnsupportedFilter = true;
            }
            finalizePendingValue(frame);
          }
        } else if (tok === 'R' && frame.tokensSinceKey === 2 && frame.tentativeInt1 !== null) {
          if (frame.pendingKey === 'Filter') {
            frame.hasIndirectFilter = true;
          } else if (frame.pendingKey === 'Resources') {
            resourcesDictObjNums.add(frame.tentativeInt1);
          } else if (RESOURCE_DICT_KEYS.has(frame.pendingKey)) {
            if (frame.parentKey === 'Resources') {
              resourceSubdictObjNums.add(frame.tentativeInt1);
            } else if (
              !options.isStreamPayload &&
              dictStack.length === 1 &&
              currentObjNum !== null
            ) {
              pendingIndirectResourceSubdictPairs.push([
                currentObjNum,
                frame.tentativeInt1,
              ]);
            } else {
              nonResourceRefObjNums.add(frame.tentativeInt1);
            }
          } else if (FONT_STREAM_REF_KEYS.has(frame.pendingKey)) {
            fontStreamObjNums.add(frame.tentativeInt1);
            nonResourceRefObjNums.add(frame.tentativeInt1);
          } else if (frame.pendingKey === 'AA') {
            aaValueObjNums.add(frame.tentativeInt1);
            nonResourceRefObjNums.add(frame.tentativeInt1);
          } else {
            nonResourceRefObjNums.add(frame.tentativeInt1);
          }
          finalizePendingValue(frame);
        } else {
          if (frame.pendingKey === 'Filter') {
            frame.hasUnsupportedFilter = true;
          }
          finalizePendingValue(frame);
        }
      } else if (frame && frame.arrayDepth > 0) {
        if (/^\d+$/.test(tok)) {
          const val = Number.parseInt(tok, 10);
          if (frame.arrayTokensSinceInt === 0) {
            frame.arrayTentativeInt1 = val;
            frame.arrayTokensSinceInt = 1;
          } else if (frame.arrayTokensSinceInt === 1) {
            frame.arrayTentativeInt2 = val;
            frame.arrayTokensSinceInt = 2;
          } else {
            frame.arrayTentativeInt1 = null;
            frame.arrayTentativeInt2 = null;
            frame.arrayTokensSinceInt = 0;
          }
          if (frame.pendingKey === 'Filter') {
            frame.hasUnsupportedFilter = true;
          }
        } else if (
          tok === 'R' &&
          frame.arrayTokensSinceInt === 2 &&
          frame.arrayTentativeInt1 !== null
        ) {
          if (frame.pendingKey === 'Filter') {
            frame.hasIndirectFilter = true;
          } else if (frame.pendingKey && FONT_STREAM_REF_KEYS.has(frame.pendingKey)) {
            fontStreamObjNums.add(frame.arrayTentativeInt1);
            nonResourceRefObjNums.add(frame.arrayTentativeInt1);
          } else {
            nonResourceRefObjNums.add(frame.arrayTentativeInt1);
          }
          frame.arrayTentativeInt1 = null;
          frame.arrayTentativeInt2 = null;
          frame.arrayTokensSinceInt = 0;
        } else {
          frame.arrayTentativeInt1 = null;
          frame.arrayTentativeInt2 = null;
          frame.arrayTokensSinceInt = 0;
          if (frame.pendingKey === 'Filter') {
            frame.hasUnsupportedFilter = true;
          }
        }
      }
    }
  }

  if (!options.isStreamPayload && dictStack.length > 0) {
    throw new ApiError(400, 'validation_error', 'Invalid or malformed PDF file.');
  }

  const processDeferredStream = (s: {
    objNum: number | null;
    streamStart: number;
    streamEnd: number;
    meta: PdfStreamMeta;
  }) => {
    if (s.meta.isObjStm) {
      if (
        s.meta.hasIndirectFilter ||
        s.meta.hasUnsupportedFilter ||
        s.meta.hasDecodeParms ||
        s.meta.filters.length > 1 ||
        (s.meta.filters.length === 1 && s.meta.filters[0] !== 'FlateDecode')
      ) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported compressed object stream filter.'
        );
      }
    } else {
      const isValidatedFontStream =
        !s.meta.isXmlMetadata &&
        s.objNum !== null &&
        fontStreamObjNums.has(s.objNum) &&
        isValidFontFilter(s.meta);
      if (isValidatedFontStream) {
        binaryStreamRanges.push([s.streamStart, s.streamEnd]);
        return;
      }
      if (s.meta.hasDecodeParms) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported compressed stream filter parameters.'
        );
      }
    }

    const streamSlice = buf.subarray(s.streamStart, s.streamEnd);
    if (streamSlice.includes(ZIP_MAGIC)) {
      throw new ApiError(
        400,
        'validation_error',
        'Unsupported or unsafe file content detected in PDF.'
      );
    }

    let payloadToInspect: Buffer;
    if (s.meta.isFlate) {
      if (s.meta.hasIndirectFilter || s.meta.hasUnsupportedFilter || s.meta.filters.length > 1) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported compressed stream filter.'
        );
      }
      const remaining =
        MAX_PDF_DECOMPRESSED_TOTAL_BYTES - options.totalDecompressedRef.bytes;
      const limit = Math.min(MAX_PDF_DECOMPRESSED_STREAM_BYTES, remaining);
      if (limit <= 0) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF compressed stream exceeds safety limit.'
        );
      }
      try {
        payloadToInspect = inflateSync(streamSlice, { maxOutputLength: limit });
        options.totalDecompressedRef.bytes += payloadToInspect.byteLength;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ApiError(
            400,
            'validation_error',
            'PDF compressed stream exceeds safety limit.'
          );
        }
        throw new ApiError(
          400,
          'validation_error',
          'Invalid or corrupted compressed stream in PDF.'
        );
      }
    } else {
      payloadToInspect = streamSlice;
    }

    if (s.meta.isXmlMetadata) {
      if (
        EMBEDDED_MARKUP_RE.test(payloadToInspect.toString('latin1')) ||
        payloadToInspect.includes(ZIP_MAGIC)
      ) {
        throw new ApiError(
          400,
          'validation_error',
          'Unsupported or unsafe file content detected in PDF.'
        );
      }
    } else if (options.depth < 2) {
      if (payloadToInspect.includes(ZIP_MAGIC)) {
        throw new ApiError(
          400,
          'validation_error',
          'Unsupported or unsafe file content detected in PDF.'
        );
      }
      scanPdfTokens(payloadToInspect, {
        isStreamPayload: true,
        totalDecompressedRef: options.totalDecompressedRef,
        streamCountRef: options.streamCountRef,
        depth: options.depth + 1,
        shared,
      });
    }
  };

  // Process ObjStm first so any /FontFile* refs inside object streams are collected
  // before evaluating font streams in the outer PDF.
  for (const s of deferredStreams) {
    if (s.meta.isObjStm) {
      processDeferredStream(s);
    }
  }
  for (const s of deferredStreams) {
    if (!s.meta.isObjStm) {
      processDeferredStream(s);
    }
  }

  if (!options.isStreamPayload) {
    let zipPos = buf.indexOf(ZIP_MAGIC);
    while (zipPos !== -1) {
      const inBinaryStream = binaryStreamRanges.some(
        ([start, end]) => zipPos >= start && zipPos < end
      );
      if (!inBinaryStream) {
        throw new ApiError(
          400,
          'validation_error',
          'Unsupported or unsafe file content detected in PDF.'
        );
      }
      zipPos = buf.indexOf(ZIP_MAGIC, zipPos + 4);
    }

    for (const [resObj, subObj] of pendingIndirectResourceSubdictPairs) {
      if (
        resourcesDictObjNums.has(resObj) &&
        !nonResourceRefObjNums.has(resObj) &&
        !typedNonResourceObjs.has(resObj)
      ) {
        resourceSubdictObjNums.add(subObj);
      } else {
        nonResourceRefObjNums.add(subObj);
      }
    }

    for (const objNum of inlineAaIndirectResourcesCandidates) {
      if (
        !resourcesDictObjNums.has(objNum) ||
        nonResourceRefObjNums.has(objNum) ||
        typedNonResourceObjs.has(objNum)
      ) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported active content or embedded scripts.'
        );
      }
    }

    for (const objNum of aaCandidateObjNums) {
      if (
        !resourceSubdictObjNums.has(objNum) ||
        nonResourceRefObjNums.has(objNum) ||
        typedNonResourceObjs.has(objNum)
      ) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported active content or embedded scripts.'
        );
      }
    }

    for (const objNum of aaValueObjNums) {
      if (objsWithAaTriggerKeys.has(objNum)) {
        throw new ApiError(
          400,
          'validation_error',
          'PDF contains unsupported active content or embedded scripts.'
        );
      }
    }
  }
}

function validatePdfBuffer(buf: Buffer): void {
  const tail = buf
    .subarray(Math.max(0, buf.byteLength - 4096))
    .toString('latin1');
  if (!tail.includes('%%EOF')) {
    throw new ApiError(
      400,
      'validation_error',
      'Invalid or incomplete PDF file (missing %%EOF marker).'
    );
  }

  const lastEofIdx = buf.lastIndexOf('%%EOF', undefined, 'ascii');
  if (lastEofIdx !== -1) {
    const postEofTail = buf.subarray(lastEofIdx + 5).toString('latin1');
    if (EMBEDDED_MARKUP_RE.test(postEofTail)) {
      throw new ApiError(
        400,
        'validation_error',
        'Unsupported or unsafe file content detected in PDF.'
      );
    }
  }

  scanPdfTokens(buf, {
    isStreamPayload: false,
    totalDecompressedRef: { bytes: 0 },
    streamCountRef: { count: 0 },
    depth: 0,
  });
}

function startsWithUnsafeMarkupOrBinary(buf: Buffer): boolean {
  const headText = buf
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
    return true;
  }

  // Reject ZIP / Office containers (PK\x03\x04), PE/MZ executables, ELF binaries, Mach-O, shebang scripts
  if (buf.byteLength >= 2) {
    if (buf[0] === 0x50 && buf[1] === 0x4b) return true; // PK (ZIP/DOCX/XLSX)
    if (buf[0] === 0x4d && buf[1] === 0x5a) return true; // MZ (EXE/DLL)
    if (buf[0] === 0x23 && buf[1] === 0x21) return true; // #! script
  }
  if (buf.byteLength >= 4) {
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
      return true; // ELF
    }
  }

  return false;
}

function sniffMagicBytes(
  buf: Buffer
): { contentType: AllowedAttachmentMime; ext: 'pdf' | 'png' | 'jpg' | 'webp'; sharpFormat?: 'png' | 'jpeg' | 'webp' } | null {
  if (buf.byteLength >= 5 && buf.subarray(0, 5).equals(PDF_MAGIC)) {
    return { contentType: 'application/pdf', ext: 'pdf' };
  }
  if (buf.byteLength >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return { contentType: 'image/png', ext: 'png', sharpFormat: 'png' };
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { contentType: 'image/jpeg', ext: 'jpg', sharpFormat: 'jpeg' };
  }
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { contentType: 'image/webp', ext: 'webp', sharpFormat: 'webp' };
  }
  return null;
}

/**
 * Validates attachment size, magic bytes, and image integrity (blocking HTML/SVG/executables/polyglots).
 */
export async function validateAttachmentBuffer(buf: Buffer): Promise<SniffedAttachment> {
  if (buf.byteLength === 0) {
    throw new ApiError(400, 'validation_error', 'Uploaded attachment file is empty.');
  }
  if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
    throw new ApiError(
      413,
      'payload_too_large',
      'Attachment file must be 5 MB or smaller.'
    );
  }

  const sniffed = sniffMagicBytes(buf);
  if (sniffed?.contentType !== 'application/pdf' && startsWithUnsafeMarkupOrBinary(buf)) {
    throw new ApiError(
      400,
      'validation_error',
      'Unsupported or unsafe file type. Only PDF, PNG, JPEG, and WebP files are allowed.'
    );
  }

  if (!sniffed) {
    throw new ApiError(
      400,
      'validation_error',
      'Unsupported file format. Only PDF, PNG, JPEG, and WebP files are allowed.'
    );
  }

  let sanitizedBuffer: Buffer = buf;

  if (sniffed.sharpFormat) {
    let metadata: Metadata;
    try {
      metadata = await sharp(buf, {
        limitInputPixels: 25_000_000,
        failOn: 'error',
      }).metadata();
    } catch {
      throw new ApiError(
        400,
        'validation_error',
        'Corrupted or invalid image file. Only valid PNG, JPEG, and WebP images are allowed.'
      );
    }

    if (metadata.format !== sniffed.sharpFormat) {
      throw new ApiError(
        400,
        'validation_error',
        'Image content does not match a valid PNG, JPEG, or WebP format.'
      );
    }

    try {
      if (sniffed.sharpFormat === 'png') {
        sanitizedBuffer = await sharp(buf, {
          limitInputPixels: 25_000_000,
          failOn: 'error',
        })
          .rotate()
          .png({
            palette: Boolean(metadata.isPalette),
            compressionLevel: 9,
          })
          .toBuffer();
      } else {
        for (const quality of [90, 80, 68]) {
          const rotated = sharp(buf, {
            limitInputPixels: 25_000_000,
            failOn: 'error',
          }).rotate();
          sanitizedBuffer =
            sniffed.sharpFormat === 'jpeg'
              ? await rotated.jpeg({ quality }).toBuffer()
              : await rotated.webp({ quality }).toBuffer();
          if (sanitizedBuffer.byteLength <= MAX_ATTACHMENT_BYTES) {
            break;
          }
        }
      }
    } catch {
      throw new ApiError(
        400,
        'validation_error',
        'Corrupted or invalid image file. Only valid PNG, JPEG, and WebP images are allowed.'
      );
    }

    if (
      sanitizedBuffer.byteLength === 0 ||
      sanitizedBuffer.byteLength > MAX_ATTACHMENT_BYTES
    ) {
      throw new ApiError(
        413,
        'payload_too_large',
        'Attachment file must be 5 MB or smaller.'
      );
    }
  } else if (sniffed.contentType === 'application/pdf') {
    validatePdfBuffer(buf);
  }

  const sha256 = createHash('sha256').update(sanitizedBuffer).digest('hex');
  return {
    contentType: sniffed.contentType,
    ext: sniffed.ext,
    sha256,
    sizeBytes: sanitizedBuffer.byteLength,
    sanitizedBuffer,
  };
}

/**
 * Strips path separators, quotes, semicolons, newlines, bidi overrides, and ASCII control characters
 * so filenames are safe inside `Content-Disposition: attachment; filename="..."`.
 */
export function sanitizeAttachmentFileName(
  rawName: string | undefined | null,
  fallbackExt: 'pdf' | 'png' | 'jpg' | 'webp' = 'pdf'
): string {
  const base = (rawName || '')
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[\r\n";/\\]/g, '_')
    .trim()
    .replace(/^\.+/, '');

  const cleaned = base.slice(0, 180).trim();
  if (!cleaned) {
    return `attachment.${fallbackExt}`;
  }
  return cleaned;
}

export function makeAttachmentStorageKey(
  organizationId: string,
  invoiceId: string,
  ext: 'pdf' | 'png' | 'jpg' | 'webp'
): string {
  const safeOrg = organizationId.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeInv = invoiceId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeOrg || !safeInv) {
    throw new Error('Invalid organizationId or invoiceId for attachment key');
  }
  return `attachments/${safeOrg}/${safeInv}/${randomUUID()}.${ext}`;
}

export function buildAttachmentDownloadHeaders(
  fileName: string,
  contentType: string,
  options?: { disposition?: 'inline' | 'attachment' }
): Record<string, string> {
  const safeName = sanitizeAttachmentFileName(fileName);
  const asciiName =
    safeName
      .replace(/[^\x20-\x7E]/g, '_')
      .replace(/["\\;/\r\n]/g, '_')
      .replace(/^\.+/, '')
      .trim() || 'attachment';

  const wellFormedName =
    typeof safeName.toWellFormed === 'function'
      ? safeName.toWellFormed()
      : safeName.replace(/[\uD800-\uDFFF]/g, '_');

  const encodedName = encodeURIComponent(wellFormedName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

  const safeMime =
    contentType === 'application/pdf' ||
    contentType === 'image/png' ||
    contentType === 'image/jpeg' ||
    contentType === 'image/webp'
      ? contentType
      : 'application/octet-stream';

  const disposition = options?.disposition === 'inline' ? 'inline' : 'attachment';

  return {
    'Content-Type': safeMime,
    'Content-Disposition': `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
  };
}
