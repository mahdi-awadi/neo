// Bidi helpers shared by the server renderer (format.ts) and the console bundle (web/text-lines.ts):
// one rule for "numbers stay left-to-right in Arabic text". Pure, no dependencies, so the browser
// bundle can import it.

/** Arabic or Hebrew script anywhere in the text. */
export const RTL_SCRIPT = /[֐-ࣿיִ-﷿ﹰ-﻿]/;

/** A number in prose: not inside a word (E2E stays), with its separators ("10:30", "1,250", "2026-10-20", "40%"). */
const NUMBER = String.raw`(?<![\p{L}\d_])\d(?:[\d,.:/%-]*\d)?%?(?![\p{L}\d_])`;
const NUMBER_HTML = new RegExp(String.raw`&#?\w+;|${NUMBER}`, "gu");
const NUMBER_TEXT = new RegExp(NUMBER, "gu");

/** Numbers in prose of an RTL line become an isolated LTR run, so "10:30" or "1,250" never flips in Arabic.
 *  Applied to already-escaped text: entities are skipped, a digit inside a word (E2E) is left alone. */
export function numbersLtr(escaped: string): string {
  return escaped.replace(NUMBER_HTML, (m) => (m.startsWith("&") ? m : `<bdi dir="ltr" class="n">${m}</bdi>`));
}

/** The same rule for plain text (a Telegram line without markup): each number between the Unicode
 *  LEFT-TO-RIGHT ISOLATE and POP DIRECTIONAL ISOLATE marks. */
export function numbersLtrText(text: string): string {
  return text.replace(NUMBER_TEXT, (m) => `\u2066${m}\u2069`);
}

/** One run of text (a hash, a command, a count) as an isolated LTR run: the Unicode LEFT-TO-RIGHT ISOLATE
 *  and POP DIRECTIONAL ISOLATE marks around it. The one wrapper for engine text (no per-module copy). */
export function ltrIsolate(s: string | number): string {
  return `\u2066${s}\u2069`;
}

/** Worker-supplied text as one safe line: control characters (line breaks included), the Unicode line and paragraph
 *  separators and every bidi mark (embeddings, overrides, isolates, LRM/RLM/ALM) each become a space, so a worker
 *  cannot forge a line or reorder text on an approval card. */
export function stripControl(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
}
