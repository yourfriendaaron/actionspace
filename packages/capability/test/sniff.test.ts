/**
 * The type sniffer (`SEC-23`, `DATA-23`): each storable type from its first
 * 4 KiB, and markup refused as the type it claims to be (scenario 3, sniff part).
 */
import { describe, expect, it } from "vitest";
import {
  MARKUP_CONTENT_TYPES,
  SNIFF_BYTES,
  STORABLE_CONTENT_TYPES,
  compoundDirectoryInHead,
  compoundDirectoryRange,
  judgeContentType,
  sniffContentType,
} from "../src/index.js";

const enc = new TextEncoder();
const bytes = (...parts: (string | number[] | Uint8Array)[]): Uint8Array => {
  const chunks = parts.map((p) => (typeof p === "string" ? enc.encode(p) : Uint8Array.from(p)));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};
const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n: number) => [...u16(n & 0xffff), ...u16(n >>> 16)];

/** A ZIP's local file headers, entries stored uncompressed, as a writer lays them out. */
function zip(entries: { name: string; body: string | Uint8Array }[]): Uint8Array {
  return bytes(
    ...entries.flatMap(({ name, body }) => {
      const data = typeof body === "string" ? enc.encode(body) : body;
      const name8 = enc.encode(name);
      return [
        [0x50, 0x4b, 0x03, 0x04, ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0)],
        [...u32(0), ...u32(data.length), ...u32(data.length), ...u16(name8.length), ...u16(0)],
        name8,
        data,
      ];
    }),
  );
}

const CONTENT_TYPES_XML = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
const ooxml = (part: string) =>
  zip([
    { name: "[Content_Types].xml", body: CONTENT_TYPES_XML },
    { name: "_rels/.rels", body: "<Relationships/>" },
    { name: part, body: "<document/>" },
  ]);
const odf = (type: string) =>
  zip([
    { name: "mimetype", body: type },
    { name: "content.xml", body: "<office:document-content/>" },
  ]);

const padding = (n: number) => new Uint8Array(n).fill(0x41);

describe("sniffContentType: each storable type from its first 4 KiB", () => {
  const cases: [string, Uint8Array, string][] = [
    ["a PDF", bytes("%PDF-1.7\n%âã\n1 0 obj"), "application/pdf"],
    ["a PNG", bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13], "IHDR"), "image/png"],
    ["a JPEG", bytes([0xff, 0xd8, 0xff, 0xe0, 0, 16], "JFIF\0"), "image/jpeg"],
    ["a GIF89a", bytes("GIF89a", [1, 0, 1, 0]), "image/gif"],
    ["a GIF87a", bytes("GIF87a", [1, 0, 1, 0]), "image/gif"],
    ["a WebP", bytes("RIFF", u32(100), "WEBPVP8 "), "image/webp"],
    ["a Word document", ooxml("word/document.xml"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["an Excel workbook", ooxml("xl/workbook.xml"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["a PowerPoint deck", ooxml("ppt/presentation.xml"), "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
    ["an OpenDocument text", odf("application/vnd.oasis.opendocument.text"), "application/vnd.oasis.opendocument.text"],
    ["an OpenDocument sheet", odf("application/vnd.oasis.opendocument.spreadsheet"), "application/vnd.oasis.opendocument.spreadsheet"],
    ["an OpenDocument template is not the document", odf("application/vnd.oasis.opendocument.text-template"), "application/zip"],
    ["a plain ZIP", zip([{ name: "notes.txt", body: "hello" }]), "application/zip"],
    ["plain text", bytes("Invoice 1042\r\nTotal: 120.00 EUR\n"), "text/plain"],
    ["UTF-8 text with a byte-order mark", bytes([0xef, 0xbb, 0xbf], "Grüße, 東京"), "text/plain"],
  ];
  for (const [what, head, type] of cases) {
    it(`classifies ${what} as ${type}`, () => {
      expect(sniffContentType(head)).toBe(type);
    });
  }

  it("names every storable type it can return in the closed table", () => {
    for (const [, head] of cases) {
      const type = sniffContentType(head);
      expect([...STORABLE_CONTENT_TYPES, ...MARKUP_CONTENT_TYPES]).toContain(type);
    }
  });

  it("recognises an Office document whose [Content_Types].xml comes last", () => {
    const late = zip([
      { name: "word/document.xml", body: "<document/>" },
      { name: "[Content_Types].xml", body: CONTENT_TYPES_XML },
    ]);
    expect(sniffContentType(late)).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  });

  it("reads no further than 4 KiB: an Office part past it leaves a plain ZIP", () => {
    const late = zip([
      { name: "[Content_Types].xml", body: CONTENT_TYPES_XML },
      { name: "_rels/.rels", body: padding(SNIFF_BYTES) },
      { name: "word/document.xml", body: "<document/>" },
    ]);
    expect(sniffContentType(late)).toBe("application/zip");
    expect(sniffContentType(bytes(padding(SNIFF_BYTES), [0]))).toBe("text/plain");
  });

  it("reads a character cut by the 4 KiB boundary as the cut, not as binary", () => {
    const head = bytes(padding(SNIFF_BYTES - 1), "é").subarray(0, SNIFF_BYTES);
    expect(sniffContentType(head)).toBe("text/plain");
  });

  it("returns undefined for an empty read, bytes that are not UTF-8 and text with control characters", () => {
    expect(sniffContentType(new Uint8Array())).toBeUndefined();
    expect(sniffContentType(bytes([0xc3, 0x28, 0x41]))).toBeUndefined();
    expect(sniffContentType(bytes("MZ", [0x90, 0, 3, 0]))).toBeUndefined();
    expect(sniffContentType(bytes("text\0with a NUL"))).toBeUndefined();
  });
});

describe("sniffContentType: markup is named, so no allowlist admits it", () => {
  const cases: [string, string, string][] = [
    ["an HTML document", "<!DOCTYPE html><html><body>hi</body></html>", "text/html"],
    ["an HTML fragment behind whitespace", "\n\n  <script>alert(1)</script>", "text/html"],
    ["an SVG", '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "image/svg+xml"],
    ["an SVG with a prologue", '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>', "image/svg+xml"],
    ["an XML document", '<?xml version="1.0"?><note/>', "application/xml"],
  ];
  for (const [what, text, type] of cases) {
    it(`classifies ${what} as ${type}`, () => {
      expect(sniffContentType(enc.encode(text))).toBe(type);
    });
  }

  it("keeps markup types out of the storable set", () => {
    for (const type of MARKUP_CONTENT_TYPES) expect(STORABLE_CONTENT_TYPES as readonly string[]).not.toContain(type);
  });
});

describe("judgeContentType: confirm's check against the declared type and the allowlist (scenario 3)", () => {
  const pdf = bytes("%PDF-1.4\n");
  const html = enc.encode("<!doctype html><title>invoice.pdf</title><script>fetch('/x')</script>");
  const svg = enc.encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');

  it("admits a PDF declared as one, whatever the declared type's case and parameters", () => {
    expect(judgeContentType(pdf, "application/pdf", ["application/pdf"])).toEqual({ admitted: true, type: "application/pdf" });
    expect(judgeContentType(pdf, "Application/PDF; name=x", ["application/pdf"]).admitted).toBe(true);
  });

  it("refuses an HTML file renamed .pdf and declared application/pdf", () => {
    expect(judgeContentType(html, "application/pdf", ["application/pdf"])).toEqual({
      admitted: false,
      sniffed: "text/html",
      refusal: "not_allowed",
    });
  });

  it("refuses HTML and SVG declared as themselves", () => {
    expect(judgeContentType(html, "text/html", ["application/pdf", "text/plain"]).admitted).toBe(false);
    expect(judgeContentType(svg, "image/svg+xml", ["image/png"])).toMatchObject({ admitted: false, sniffed: "image/svg+xml" });
  });

  it("refuses an allowed type that is not the declared one, and bytes it cannot recognise", () => {
    const png = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(judgeContentType(png, "application/pdf", ["application/pdf", "image/png"])).toEqual({
      admitted: false,
      sniffed: "image/png",
      refusal: "not_declared",
    });
    expect(judgeContentType(bytes([0, 1, 2, 3]), "application/pdf", ["application/pdf"])).toEqual({
      admitted: false,
      sniffed: undefined,
      refusal: "unrecognised",
    });
  });
});

/** An OLE2 compound file whose directory starts at `sector`, naming `streams`: version 3 with 512-byte sectors, version 4 with 4096-byte ones at `shift` 12. */
function compound(streams: readonly string[], sector = 0, shift: 9 | 12 = 9): { file: Uint8Array; directory: Uint8Array } {
  const header = new Uint8Array(512);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  header.set([...u16(0x3e), ...u16(shift === 12 ? 4 : 3), 0xfe, 0xff, ...u16(shift), ...u16(6)], 0x18);
  header.set(u32(sector), 0x30);
  const entry = (name: string, type: number): Uint8Array => {
    const out = new Uint8Array(128);
    for (const [i, ch] of [...name].entries()) out.set(u16(ch.charCodeAt(0)), i * 2);
    out.set(u16((name.length + 1) * 2), 0x40);
    out[0x42] = type;
    return out;
  };
  const directory = bytes(entry("Root Entry", 5), ...streams.map((name) => entry(name, 2)));
  const gap = new Uint8Array(sector * 2 ** shift);
  return { file: bytes(header, gap, directory), directory };
}

/** An ISO base media file's `ftyp` box: its major brand, a minor version and the compatible brands. */
const ftyp = (major: string, ...compatible: string[]) => {
  const size = 16 + compatible.length * 4;
  return bytes([0, 0, 0, size], "ftyp", major, [0, 0, 0, 0], ...compatible, [0, 0, 0, 8], "meta");
};

describe("sniffContentType: legacy Office, RTF, HEIC/HEIF and iCalendar", () => {
  const cases: [string, Uint8Array, string][] = [
    ["a Word 97-2003 document", compound(["WordDocument", "1Table"]).file, "application/msword"],
    ["an Excel 97-2003 workbook", compound(["Workbook"]).file, "application/vnd.ms-excel"],
    ["an Excel 5 workbook", compound(["Book"]).file, "application/vnd.ms-excel"],
    ["a PowerPoint 97-2003 deck", compound(["Current User", "PowerPoint Document"]).file, "application/vnd.ms-powerpoint"],
    ["an RTF document", bytes("{\\rtf1\\ansi\\deff0 {\\fonttbl}Hello}"), "application/rtf"],
    ["a HEIC photo", ftyp("heic", "mif1", "heic"), "image/heic"],
    ["a HEIF image whose compatible brands name HEVC", ftyp("mif1", "mif1", "heic"), "image/heic"],
    ["a HEIF image", ftyp("mif1", "mif1"), "image/heif"],
    ["a HEIF sequence", ftyp("msf1", "msf1", "iso8"), "image/heif"],
    ["an iCalendar file", bytes("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Acme//EN\r\nEND:VCALENDAR\r\n"), "text/calendar"],
    ["an iCalendar file with a byte-order mark", bytes([0xef, 0xbb, 0xbf], "BEGIN:VCALENDAR\nVERSION:2.0\n"), "text/calendar"],
  ];
  for (const [what, head, type] of cases) {
    it(`classifies ${what} as ${type}`, () => {
      expect(sniffContentType(head)).toBe(type);
      expect(STORABLE_CONTENT_TYPES as readonly string[]).toContain(type);
    });
  }

  it("reads a compound file's directory past the head from the range it names", () => {
    const { file, directory } = compound(["WordDocument"], 20);
    const head = file.subarray(0, SNIFF_BYTES);
    expect(compoundDirectoryRange(head)).toEqual({ offset: 21 * 512, length: SNIFF_BYTES });
    expect(sniffContentType(head)).toBeUndefined();
    expect(sniffContentType(head, { directory })).toBe("application/msword");
    expect(judgeContentType(head, "application/msword", ["application/msword"], { directory })).toEqual({ admitted: true, type: "application/msword" });
  });

  it("reads a version-4 compound file's directory at 4096-byte sectors", () => {
    const sector = 1;
    const { file, directory } = compound(["WordDocument"], sector, 12);
    const head = file.subarray(0, SNIFF_BYTES);
    expect(compoundDirectoryRange(head)).toEqual({ offset: (sector + 1) * 4096, length: SNIFF_BYTES });
    expect(sniffContentType(head)).toBeUndefined();
    expect(sniffContentType(head, { directory })).toBe("application/msword");
    expect(judgeContentType(head, "application/msword", ["application/msword"], { directory })).toEqual({ admitted: true, type: "application/msword" });
  });

  it("says whether the head already holds the directory's first entry, the one predicate confirm and the sniff share", () => {
    const near = compound(["WordDocument"]).file.subarray(0, SNIFF_BYTES);
    const nearRange = compoundDirectoryRange(near);
    expect(nearRange !== undefined && compoundDirectoryInHead(near, nearRange)).toBe(true);
    const far = compound(["WordDocument"], 20).file.subarray(0, SNIFF_BYTES);
    const farRange = compoundDirectoryRange(far);
    expect(farRange !== undefined && compoundDirectoryInHead(far, farRange)).toBe(false);
    // One entry short of the head's end is still past it.
    expect(compoundDirectoryInHead(new Uint8Array(1024), { offset: 1024 - 127 })).toBe(false);
    expect(compoundDirectoryInHead(new Uint8Array(1024), { offset: 1024 - 128 })).toBe(true);
  });

  it("names no type for a compound file whose streams are none of Office's, nor for MP4, AVIF or other ISO media", () => {
    expect(sniffContentType(compound(["Contents"]).file)).toBeUndefined();
    expect(compoundDirectoryRange(bytes("%PDF-1.7"))).toBeUndefined();
    expect(sniffContentType(ftyp("isom", "isom", "mp41"))).toBeUndefined();
    expect(sniffContentType(ftyp("avif", "avif", "mif1", "miaf"))).toBeUndefined();
  });

  it("reads ftyp at offset 4 as a box only behind a box size: whole, inside the read and in whole brands", () => {
    // "<htm" is no box size: the file is the HTML it opens with, never a HEIC photo.
    const html = bytes("<htmftypheic0000heicmif1><script>alert(1)</script>\n");
    expect(sniffContentType(html)).toBe("text/html");
    expect(judgeContentType(html, "image/heic", ["image/heic"])).toMatchObject({ admitted: false });
    const box = (size: number) => bytes([0, 0, 0, size], "ftyp", "heic", [0, 0, 0, 0], "mif1", "heic");
    expect(sniffContentType(box(24))).toBe("image/heic");
    for (const size of [12, 22, 200]) expect(sniffContentType(box(size)), String(size)).not.toBe("image/heic");
  });

  it("keeps text that only mentions a calendar plain text", () => {
    expect(sniffContentType(bytes("Notes: BEGIN:VCALENDAR is how a calendar starts.\n"))).toBe("text/plain");
  });

  it("admits RTF declared under its other registered name", () => {
    const rtf = bytes("{\\rtf1 Hello}");
    expect(judgeContentType(rtf, "text/rtf", ["application/rtf"])).toEqual({ admitted: true, type: "application/rtf" });
    expect(judgeContentType(rtf, "constructor", ["application/rtf"])).toMatchObject({ admitted: false, refusal: "not_declared" });
  });
});
