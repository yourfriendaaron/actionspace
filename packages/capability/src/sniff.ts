// SECURITY: a stored file's type is read from its bytes here, never from its
// name or the type its sender declared (`SEC-23`); confirm admits a file on
// this answer, and a download carries it as Content-Type (`SEC-29`).

/** `SEC-23`. How much of the object confirm reads: its first 4 KiB. */
export const SNIFF_BYTES = 4096;

/** The types a file kind may allow: each one the table below confirms from content. */
export const STORABLE_CONTENT_TYPES = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/zip",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/rtf",
  "image/heic",
  "image/heif",
  "text/calendar",
  "text/plain",
] as const;

export type StorableContentType = (typeof STORABLE_CONTENT_TYPES)[number];

/**
 * Markup the sniffer names so it is refused: a browser renders it as active
 * content, so no file kind may allow it.
 */
export const MARKUP_CONTENT_TYPES = ["text/html", "image/svg+xml", "application/xml"] as const;

export type MarkupContentType = (typeof MARKUP_CONTENT_TYPES)[number];

export type SniffedContentType = StorableContentType | MarkupContentType;

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, i) => bytes[offset + i] === byte);
}

/** An OLE2 compound file: legacy Word, Excel and PowerPoint, told apart by the streams its directory names. */
const COMPOUND_FILE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/**
 * Whether the head opens with a whole `ftyp` box: its big-endian size holds
 * at least the type, major brand and minor version (16 bytes), fits the
 * bytes read and is a whole number of 4-byte brands. Text that happens to
 * carry `ftyp` at offset 4 has no such size.
 */
function isFtypBox(bytes: Uint8Array): boolean {
  const size = (((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0;
  return size >= 16 && size <= bytes.length && size % 4 === 0;
}

/** The closed magic-byte table; the first match wins. */
const SIGNATURES: readonly { type: StorableContentType | "zip" | "compound" | "isobmff"; test: (b: Uint8Array) => boolean }[] = [
  { type: "application/pdf", test: (b) => startsWith(b, ascii("%PDF-")) },
  { type: "image/png", test: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { type: "image/jpeg", test: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  { type: "image/gif", test: (b) => startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a")) },
  { type: "image/webp", test: (b) => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBPVP"), 8) },
  { type: "zip", test: (b) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]) },
  { type: "compound", test: (b) => startsWith(b, COMPOUND_FILE) },
  // RTF is 7-bit text, so it is named before the text rows read it as plain text.
  { type: "application/rtf", test: (b) => startsWith(b, ascii("{\\rtf")) },
  { type: "isobmff", test: (b) => startsWith(b, ascii("ftyp"), 4) && isFtypBox(b) },
];

const u16le = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const u32le = (b: Uint8Array, at: number): number => (u16le(b, at) | (u16le(b, at + 2) << 16)) >>> 0;

/**
 * Where a compound file's directory starts and how much of it to read: its
 * first directory sector, from the header's sector size and start sector.
 * Confirm reads this range too when the head shows a compound file whose
 * directory lies past it, and passes it to `sniffContentType` as `directory`.
 */
export function compoundDirectoryRange(head: Uint8Array): { readonly offset: number; readonly length: number } | undefined {
  if (!startsWith(head, COMPOUND_FILE) || head.length < 0x34) return undefined;
  const shift = u16le(head, 0x1e);
  if (shift !== 9 && shift !== 12) return undefined;
  const sector = u32le(head, 0x30);
  // ENDOFCHAIN and the other reserved sector ids name no directory.
  if (sector >= 0xfffffffa) return undefined;
  return { offset: (sector + 1) * 2 ** shift, length: SNIFF_BYTES };
}

/** A compound file's directory entry: a UTF-16 name, its byte length and its type, in 128 bytes. */
const DIRECTORY_ENTRY_BYTES = 128;

/**
 * Whether `head` already holds the first directory entry at `range`
 * (`compoundDirectoryRange`), so no read past the head is needed for it.
 */
export function compoundDirectoryInHead(head: Uint8Array, range: { readonly offset: number }): boolean {
  return range.offset + DIRECTORY_ENTRY_BYTES <= head.length;
}

/** The stream a legacy Office application writes at the top of its compound file. */
const COMPOUND_STREAMS: readonly { name: string; type: StorableContentType }[] = [
  { name: "WordDocument", type: "application/msword" },
  { name: "Workbook", type: "application/vnd.ms-excel" },
  // Excel 5 and 95 name their workbook stream `Book`.
  { name: "Book", type: "application/vnd.ms-excel" },
  { name: "PowerPoint Document", type: "application/vnd.ms-powerpoint" },
];

const utf16 = new TextDecoder("utf-16le");

/** A compound file's type from its directory entries: 128 bytes each, a UTF-16 name and its byte length. `undefined` when no entry names a known stream. */
function compoundType(head: Uint8Array, directory: Uint8Array | undefined): StorableContentType | undefined {
  const range = compoundDirectoryRange(head);
  if (range === undefined) return undefined;
  const entries = compoundDirectoryInHead(head, range) ? head.subarray(range.offset) : directory;
  if (entries === undefined) return undefined;
  const names = new Set<string>();
  for (let at = 0; at + DIRECTORY_ENTRY_BYTES <= Math.min(entries.length, SNIFF_BYTES); at += DIRECTORY_ENTRY_BYTES) {
    const length = u16le(entries, at + 0x40);
    // A stream entry (type 2) names itself in at most 31 characters and a terminator.
    if (entries[at + 0x42] !== 2 || length < 2 || length > 64 || length % 2 !== 0) continue;
    names.add(utf16.decode(entries.subarray(at, at + length - 2)));
  }
  return COMPOUND_STREAMS.find((stream) => names.has(stream.name))?.type;
}

/** HEIF brands: HEVC-coded images are HEIC; any other image or sequence brand is HEIF. */
const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs"]);
const HEIF_BRANDS = new Set(["mif1", "msf1", "mif2", "heif"]);

/** AVIF shares HEIF's structural brands (`mif1`, `msf1`) and is not HEIF. */
const AVIF_BRANDS = new Set(["avif", "avis"]);

/** An ISO base media file's type from its `ftyp` box: the major brand, then the compatible ones. `undefined` for any other brand (MP4, QuickTime, AVIF). */
function isobmffType(bytes: Uint8Array): StorableContentType | undefined {
  const size = (((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0)) >>> 0;
  const end = Math.min(size, bytes.length);
  const brands: string[] = [latin1.decode(bytes.subarray(8, 12))];
  for (let at = 16; at + 4 <= end; at += 4) brands.push(latin1.decode(bytes.subarray(at, at + 4)));
  if (brands.some((brand) => AVIF_BRANDS.has(brand))) return undefined;
  if (brands.some((brand) => HEIC_BRANDS.has(brand))) return "image/heic";
  if (brands.some((brand) => HEIF_BRANDS.has(brand))) return "image/heif";
  return undefined;
}

const LOCAL_HEADER = [0x50, 0x4b, 0x03, 0x04];
const latin1 = new TextDecoder("latin1");

/** The entry names of every local file header that starts inside `bytes`. */
function zipEntryNames(bytes: Uint8Array): string[] {
  const names: string[] = [];
  for (let at = 0; at + 30 <= bytes.length; at++) {
    if (!startsWith(bytes, LOCAL_HEADER, at)) continue;
    const nameLength = (bytes[at + 26] ?? 0) | ((bytes[at + 27] ?? 0) << 8);
    const end = at + 30 + nameLength;
    if (nameLength === 0 || end > bytes.length) continue;
    names.push(latin1.decode(bytes.subarray(at + 30, end)));
  }
  return names;
}

const ODF_TYPES = new Set<string>([
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
]);

/**
 * A ZIP container: OpenDocument stores its type uncompressed as the first
 * entry, `mimetype`; Office Open XML names its parts under `word/`, `xl/` or
 * `ppt/`. Anything else is a plain ZIP.
 */
function zipType(bytes: Uint8Array): StorableContentType {
  const nameLength = (bytes[26] ?? 0) | ((bytes[27] ?? 0) << 8);
  if (nameLength === 8 && latin1.decode(bytes.subarray(30, 38)) === "mimetype") {
    const extra = (bytes[28] ?? 0) | ((bytes[29] ?? 0) << 8);
    const start = 38 + extra;
    const declared = latin1.decode(bytes.subarray(start, start + 64));
    for (const type of ODF_TYPES) {
      if (declared.startsWith(type) && !declared.startsWith(`${type}-`)) return type as StorableContentType;
    }
  }
  // The part names alone: a writer may put `[Content_Types].xml` last.
  const names = zipEntryNames(bytes);
  if (names.some((n) => n.startsWith("word/"))) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (names.some((n) => n.startsWith("xl/"))) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (names.some((n) => n.startsWith("ppt/"))) {
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  }
  return "application/zip";
}

/** C0 controls but tab, line feed, form feed and carriage return, and DEL: binary, not text. */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0c && code !== 0x0d) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** What a leading `<` opens: SVG and XML by their prologue, anything else HTML, as a browser would read it. */
function markupType(text: string): MarkupContentType {
  const lower = text.toLowerCase();
  if (/^<svg[\s>/]/.test(lower) || /^<!doctype\s+svg/.test(lower)) return "image/svg+xml";
  if (lower.startsWith("<?xml")) return lower.includes("<svg") ? "image/svg+xml" : "application/xml";
  return "text/html";
}

/**
 * `SEC-23`. The type a file's first bytes show, from a closed magic-byte table:
 * a binary signature first, then text only when the bytes decode as UTF-8,
 * hold no control character and open with no markup. `undefined` when nothing
 * matches. Reads at most `SNIFF_BYTES`; an incomplete character at the end of
 * the read is the cut, not a decoding failure. A legacy Office file is told
 * apart by its directory: inside the head, or the `directory` range
 * (`compoundDirectoryRange`) read from the object; with neither it is
 * `undefined`.
 */
export function sniffContentType(head: Uint8Array, options: { readonly directory?: Uint8Array } = {}): SniffedContentType | undefined {
  const bytes = head.subarray(0, SNIFF_BYTES);
  for (const { type, test } of SIGNATURES) {
    if (!test(bytes)) continue;
    if (type === "zip") return zipType(bytes);
    if (type === "compound") return compoundType(bytes, options.directory);
    if (type === "isobmff") return isobmffType(bytes);
    return type;
  }
  if (bytes.length === 0) return undefined;
  let text: string;
  try {
    // `stream: true` holds back a trailing partial sequence instead of failing on it.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes, { stream: true });
  } catch {
    // Not UTF-8, and no binary signature matched: an unknown type, which confirm refuses.
    return undefined;
  }
  if (hasControl(text)) return undefined;
  const opening = text.trimStart();
  if (opening.startsWith("<")) return markupType(opening);
  // iCalendar (RFC 5545) opens with its calendar component; the decoder has already dropped a byte order mark.
  if (/^BEGIN:VCALENDAR\r?\n/i.test(opening)) return "text/calendar";
  return "text/plain";
}

/** Why confirm refuses a file's type (`SEC-23`, `DATA-23`). */
export type SniffRefusal =
  /** No row of the table matched. */
  | "unrecognised"
  /** The sniffed type is outside the file kind's allowlist. */
  | "not_allowed"
  /** The sniffed type is allowed, and is not the type the sender declared. */
  | "not_declared";

export type SniffVerdict =
  | { readonly admitted: true; readonly type: StorableContentType }
  | { readonly admitted: false; readonly sniffed: SniffedContentType | undefined; readonly refusal: SniffRefusal };

/** A declared type that names the same format as a storable one. */
const DECLARED_ALIASES: Readonly<Record<string, StorableContentType>> = { "text/rtf": "application/rtf" };

/**
 * `SEC-23`. Confirm's type check: the sniffed type is in the allowlist and is
 * the type the sender declared. A refusal is `415 unsupported_media_type`.
 * `directory` is a legacy Office file's directory range, as `sniffContentType`
 * takes it.
 */
export function judgeContentType(
  head: Uint8Array,
  declared: string,
  allowlist: readonly StorableContentType[],
  options: { readonly directory?: Uint8Array } = {},
): SniffVerdict {
  const sniffed = sniffContentType(head, options);
  if (sniffed === undefined) return { admitted: false, sniffed, refusal: "unrecognised" };
  if (!(allowlist as readonly string[]).includes(sniffed)) return { admitted: false, sniffed, refusal: "not_allowed" };
  // A media type is case-insensitive and its parameters name no other type; `text/rtf` is RTF's other registered name.
  const raw = (declared.split(";")[0] ?? "").trim().toLowerCase();
  const essence = Object.hasOwn(DECLARED_ALIASES, raw) ? DECLARED_ALIASES[raw] : raw;
  if (sniffed !== essence) return { admitted: false, sniffed, refusal: "not_declared" };
  return { admitted: true, type: sniffed as StorableContentType };
}
