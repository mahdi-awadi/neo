// The view and the served type of a sent file, from its name and its first bytes (ADR-0073, spec §3.1).
// Pure. The extension and the bytes must agree for every view but `download`; a disagreement is a download
// with `application/octet-stream`, so a file named `.png` that holds HTML is never served as an image.

export type FileView = "markdown" | "text" | "image" | "svg" | "pdf" | "video" | "audio" | "download";
export interface FileKind {
  view: FileView;
  mime: string;
  lang?: string;
}

/** How many leading bytes the caller reads for `fileKind`. */
export const SNIFF_BYTES = 8192;

const TEXT_MIME = "text/plain; charset=utf-8";
const DOWNLOAD: FileKind = { view: "download", mime: "application/octet-stream" };
const PDF_WINDOW = 1024;

const ascii = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));
const startsWith = (head: Uint8Array, sig: number[], at = 0): boolean =>
  head.length >= at + sig.length && sig.every((b, i) => head[at + i] === b);
const brand = (head: Uint8Array): string | undefined =>
  startsWith(head, ascii("ftyp"), 4) && head.length >= 12 ? String.fromCharCode(...head.subarray(8, 12)) : undefined;
const contains = (head: Uint8Array, text: string, limit = head.length): boolean => {
  const sig = ascii(text);
  const end = Math.min(limit, head.length) - sig.length;
  for (let i = 0; i <= end; i++) if (startsWith(head, sig, i)) return true;
  return false;
};

/** UTF-8 without NUL in `head` (a sequence cut at the end of `head` is allowed; a UTF-8 BOM is allowed). */
export function isTextHead(head: Uint8Array): boolean {
  if (head.includes(0)) return false;
  let end = head.length;
  // Drop one multi-byte sequence that the head cuts short.
  for (let i = head.length - 1; i >= Math.max(0, head.length - 4); i--) {
    const b = head[i]!;
    if ((b & 0xc0) === 0x80) continue; // a continuation byte: look further back
    if (b >= 0xc0) {
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
      if (head.length - i < need) end = i;
    }
    break;
  }
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(head.subarray(0, end));
    return true;
  } catch {
    return false;
  }
}

/** Does the text hold an `<svg` root, after an optional BOM, XML declaration, comments, doctype and blanks? */
function hasSvgRoot(head: Uint8Array): boolean {
  let s = new TextDecoder().decode(head).replace(/^﻿/, "");
  for (;;) {
    const t = s.replace(/^\s+/, "");
    const next = t
      .replace(/^<\?[\s\S]*?\?>/, "")
      .replace(/^<!--[\s\S]*?-->/, "")
      .replace(/^<!DOCTYPE[^>]*>/i, "");
    if (next === t) return /^<svg[\s>/]/i.test(t);
    s = next;
  }
}

type Check = (head: Uint8Array) => boolean;
interface Row {
  view: FileView;
  mime: string;
  ok: Check;
}

const isFtyp = (head: Uint8Array, ...brands: string[]) => {
  const b = brand(head);
  return b !== undefined && brands.includes(b);
};
const OTHER_BRANDS = ["qt  ", "M4A ", "avif", "avis"];

const SIGNED: Record<string, Row> = {
  png: { view: "image", mime: "image/png", ok: (h) => startsWith(h, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  jpg: { view: "image", mime: "image/jpeg", ok: (h) => startsWith(h, [0xff, 0xd8, 0xff]) },
  gif: { view: "image", mime: "image/gif", ok: (h) => startsWith(h, ascii("GIF87a")) || startsWith(h, ascii("GIF89a")) },
  webp: { view: "image", mime: "image/webp", ok: (h) => startsWith(h, ascii("RIFF")) && startsWith(h, ascii("WEBP"), 8) },
  avif: { view: "image", mime: "image/avif", ok: (h) => isFtyp(h, "avif", "avis") },
  pdf: { view: "pdf", mime: "application/pdf", ok: (h) => indexWithin(h, "%PDF-", PDF_WINDOW) },
  mp4: { view: "video", mime: "video/mp4", ok: (h) => brand(h) !== undefined && !isFtyp(h, ...OTHER_BRANDS) },
  mov: { view: "video", mime: "video/quicktime", ok: (h) => isFtyp(h, "qt  ") },
  webm: { view: "video", mime: "video/webm", ok: (h) => startsWith(h, [0x1a, 0x45, 0xdf, 0xa3]) && contains(h, "webm") },
  mp3: {
    view: "audio",
    mime: "audio/mpeg",
    ok: (h) => startsWith(h, ascii("ID3")) || (h.length >= 2 && h[0] === 0xff && (h[1]! & 0xe0) === 0xe0),
  },
  m4a: { view: "audio", mime: "audio/mp4", ok: (h) => isFtyp(h, "M4A ") },
  ogg: { view: "audio", mime: "audio/ogg", ok: (h) => startsWith(h, ascii("OggS")) },
  wav: { view: "audio", mime: "audio/wav", ok: (h) => startsWith(h, ascii("RIFF")) && startsWith(h, ascii("WAVE"), 8) },
  flac: { view: "audio", mime: "audio/flac", ok: (h) => startsWith(h, ascii("fLaC")) },
};

/** `%PDF-` must START inside the first 1,024 bytes. */
function indexWithin(head: Uint8Array, text: string, window: number): boolean {
  const sig = ascii(text);
  for (let i = 0; i < Math.min(window, head.length); i++) if (startsWith(head, sig, i)) return true;
  return false;
}

/** Extension → the key of its signature row. */
const ALIAS: Record<string, string> = {
  jpeg: "jpg",
  m4v: "mp4",
  oga: "ogg",
  opus: "ogg",
};

const TEXT_EXTENSIONS = new Set(
  (
    "txt log csv tsv json jsonl ndjson yaml yml toml ini cfg conf sql ts tsx mts js jsx mjs cjs go py sh bash zsh rs " +
    "java kt swift rb php css scss less html htm xhtml xml diff patch proto graphql gql mdx"
  ).split(" "),
);
const TEXT_NAMES = new Map(["Dockerfile", "Makefile", "LICENSE", "README"].map((n) => [n, n.toLowerCase()]));
const BINARY_EXTENSIONS = new Set(
  (
    "zip gz tgz bz2 xz 7z rar tar docx xlsx pptx doc xls ppt odt ods odp exe dll so dylib bin dmg iso jar wasm " +
    "heic heif tif tiff bmp ico svgz class pyc woff woff2 ttf otf"
  ).split(" "),
);

/** The view and the served type of a file from its name and its first bytes (see the module header). */
export function fileKind(name: string, head: Uint8Array): FileKind {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";

  const row = SIGNED[ALIAS[ext] ?? ext];
  if (row) return row.ok(head) ? { view: row.view, mime: row.mime } : DOWNLOAD;

  if (ext === "svg") {
    if (!isTextHead(head)) return DOWNLOAD;
    return hasSvgRoot(head) ? { view: "svg", mime: "image/svg+xml" } : { view: "text", mime: TEXT_MIME, lang: "svg" };
  }
  if (ext === "md" || ext === "markdown") return isTextHead(head) ? { view: "markdown", mime: TEXT_MIME } : DOWNLOAD;
  if (BINARY_EXTENSIONS.has(ext)) return DOWNLOAD;

  if (!isTextHead(head)) return DOWNLOAD;
  if (TEXT_EXTENSIONS.has(ext)) return { view: "text", mime: TEXT_MIME, lang: ext };
  const named = TEXT_NAMES.get(base);
  if (named) return { view: "text", mime: TEXT_MIME, lang: named };
  return { view: "text", mime: TEXT_MIME };
}
