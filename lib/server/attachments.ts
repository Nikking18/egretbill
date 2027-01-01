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
const EMBEDDED_MARKUP_RE = /<(?:script|svg|!doctype\s+html)(?=[\s>/])/i;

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
const BINARY_RESOURCE_SUBTYPES = new Set([
  'Image',
  'Type1C',
  'CIDFontType0C',
  'OpenType',
]);
const NON_FLATE_BINARY_FILTERS = new Set([
  'DCTDecode',
  'JPXDecode',
  'JBIG2Decode',
  'CCITTFaxDecode',
  'LZWDecode',
  'RunLengthDecode',
]);
const MAX_PDF_DECOMPRESSED_STREAM_BYTES = 10 * 1024 * 1024;
const MAX_PDF_DECOMPRESSED_TOTAL_BYTES = 32 * 1024 * 1024;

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

function skipPdfLiteralString(buf: Buffer, startIdx: number): number {
  let i = startIdx + 1;
  let depth = 1;
  while (i < buf.length && depth > 0) {
    const b = buf[i];
    if (b === 0x5c) {
      i += 2;
      continue;
    }
    if (b === 0x28) {
      depth += 1;
    } else if (b === 0x29) {
      depth -= 1;
    }
    i += 1;
  }
  if (depth > 0) {
    throw new ApiError(400, 'validation_error', 'Invalid or malformed PDF file.');
  }
  return i;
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
  isFlate: boolean;
  isBinaryResourceStream: boolean;
  isXmlMetadata: boolean;
  isObjStm: boolean;
  directLength: number | null;
}

interface PdfStreamMeta {
  isFlate: boolean;
  isBinaryResourceStream: boolean;
  isXmlMetadata: boolean;
  isObjStm: boolean;
  directLength: number | null;
}

function isBinaryFontHeader(buf: Buffer): boolean {
  if (buf.byteLength < 4) return false;
  // TrueType (\x00\x01\x00\x00), Apple TrueType ('true'), OpenType ('OTTO'), TrueType Collection ('ttcf'), WOFF ('wOFF')
  if (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) return true;
  const tag = buf.subarray(0, 4).toString('ascii');
  return tag === 'true' || tag === 'OTTO' || tag === 'ttcf' || tag === 'wOFF';
}

function findPdfEndstream(
  buf: Buffer,
  streamStart: number,
  directLength: number | null
): { streamEnd: number; nextIdx: number } {
  if (directLength !== null && directLength >= 0) {
    const expectedEnd = streamStart + directLength;
    if (expectedEnd <= buf.length) {
      let k = expectedEnd;
      while (k < buf.length && (buf[k] === 0x20 || buf[k] === 0x09)) k += 1;
      if (buf[k] === 0x0d) k += 1;
      if (buf[k] === 0x0a) k += 1;
      while (k < buf.length && (buf[k] === 0x20 || buf[k] === 0x09)) k += 1;
      if (
        buf.subarray(k, k + 9).toString('ascii') === 'endstream' &&
        (k + 9 >= buf.length ||
          isPdfWhitespace(buf[k + 9]) ||
          isPdfDelimiter(buf[k + 9]))
      ) {
        return { streamEnd: expectedEnd, nextIdx: k + 9 };
      }
    }
  }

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
    depth: number;
  }
): void {
  const latin1 = buf.toString('latin1');
  const dictStack: PdfDictFrame[] = [];
  let lastClosedTopDict: PdfStreamMeta | null = null;
  let currentObjNum: number | null = null;
  let topInt1: number | null = null;
  let topInt2: number | null = null;

  const resourceDictObjNums = new Set<number>();
  const fontStreamObjNums = new Set<number>();
  const typedNonResourceObjs = new Set<number>();
  const aaCandidateObjNums = new Set<number>();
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
      if (frame && frame.arrayDepth === 0 && frame.pendingKey !== null) {
        finalizePendingValue(frame);
      }
      topInt1 = null;
      topInt2 = null;
      i = skipPdfLiteralString(buf, i);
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
        const parent = dictStack[dictStack.length - 1];
        let parentKey: string | null = null;
        if (parent) {
          parentKey = parent.pendingKey;
          if (parent.arrayDepth === 0 && parent.pendingKey !== null) {
            finalizePendingValue(parent);
          }
        }
        dictStack.push({
          parentKey,
          pendingKey: null,
          tokensSinceKey: 0,
          tentativeInt1: null,
          tentativeInt2: null,
          arrayDepth: 0,
          isFlate: false,
          isBinaryResourceStream: false,
          isXmlMetadata: false,
          isObjStm: false,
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
        if (frame && frame.arrayDepth === 0 && frame.pendingKey !== null) {
          finalizePendingValue(frame);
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
          if (dictStack.length === 0) {
            lastClosedTopDict = {
              isFlate: popped.isFlate,
              isBinaryResourceStream: popped.isBinaryResourceStream,
              isXmlMetadata: popped.isXmlMetadata,
              isObjStm: popped.isObjStm,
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
      if (name === 'AA' && frame) {
        const inResourceDict =
          frame.parentKey !== null && RESOURCE_DICT_KEYS.has(frame.parentKey);
        if (!inResourceDict) {
          if (
            !options.isStreamPayload &&
            dictStack.length === 1 &&
            currentObjNum !== null
          ) {
            aaCandidateObjNums.add(currentObjNum);
          } else {
            throw new ApiError(
              400,
              'validation_error',
              'PDF contains unsupported active content or embedded scripts.'
            );
          }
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
            if (name === 'Length1' || name === 'Length2' || name === 'Length3') {
              frame.isBinaryResourceStream = true;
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
              if (BINARY_RESOURCE_SUBTYPES.has(name)) {
                frame.isBinaryResourceStream = true;
              } else if (name === 'XML') {
                frame.isXmlMetadata = true;
              }
            } else if (frame.pendingKey === 'Filter') {
              if (name === 'FlateDecode') {
                frame.isFlate = true;
              } else if (NON_FLATE_BINARY_FILTERS.has(name)) {
                frame.isBinaryResourceStream = true;
              }
            }
            finalizePendingValue(frame);
          }
        } else if (frame.pendingKey === 'Filter') {
          if (name === 'FlateDecode') {
            frame.isFlate = true;
          } else if (NON_FLATE_BINARY_FILTERS.has(name)) {
            frame.isBinaryResourceStream = true;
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

        if (meta.isBinaryResourceStream) {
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
            finalizePendingValue(frame);
          }
        } else if (tok === 'R' && frame.tokensSinceKey === 2 && frame.tentativeInt1 !== null) {
          if (RESOURCE_DICT_KEYS.has(frame.pendingKey)) {
            resourceDictObjNums.add(frame.tentativeInt1);
          } else if (FONT_STREAM_REF_KEYS.has(frame.pendingKey)) {
            fontStreamObjNums.add(frame.tentativeInt1);
          }
          finalizePendingValue(frame);
        } else {
          finalizePendingValue(frame);
        }
      }
    }
  }

  for (const s of deferredStreams) {
    const isFontStream =
      !s.meta.isObjStm &&
      s.objNum !== null &&
      fontStreamObjNums.has(s.objNum);
    if (isFontStream) {
      binaryStreamRanges.push([s.streamStart, s.streamEnd]);
      continue;
    }

    const streamSlice = buf.subarray(s.streamStart, s.streamEnd);
    if (streamSlice.includes(ZIP_MAGIC)) {
      throw new ApiError(
        400,
        'validation_error',
        'Unsupported or unsafe file content detected in PDF.'
      );
    }

    let payloadToInspect: Buffer | null = null;
    if (s.meta.isFlate) {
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
        payloadToInspect = null;
      }
    } else {
      payloadToInspect = streamSlice;
    }

    if (payloadToInspect) {
      if (!s.meta.isObjStm && isBinaryFontHeader(payloadToInspect)) {
        binaryStreamRanges.push([s.streamStart, s.streamEnd]);
        continue;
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
          depth: options.depth + 1,
        });
      }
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
  }

  for (const objNum of aaCandidateObjNums) {
    if (!resourceDictObjNums.has(objNum) || typedNonResourceObjs.has(objNum)) {
      throw new ApiError(
        400,
        'validation_error',
        'PDF contains unsupported active content or embedded scripts.'
      );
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

  scanPdfTokens(buf, {
    isStreamPayload: false,
    totalDecompressedRef: { bytes: 0 },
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
