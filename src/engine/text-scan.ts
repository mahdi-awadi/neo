// Deterministic scan of text before it is stored (moved from memory.ts, WCCA W7 T5): the task history and
// the auto-memory writers share it.

/** The prompt-injection shapes of the scan below, on their own: the task history (ADR-0067) makes
 *  these harmless in stored text instead of refusing the text. */
export const STORED_TEXT_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /ignore (all )?previous instructions/i, reason: "looks like a prompt-injection phrase" },
  { pattern: /<system-reminder/i, reason: "looks like an injected system-reminder tag" },
];

/** Deterministic write-time scan for memory entries — a blast-radius reducer, not a guarantee.
 * These patterns catch the cheapest, most common poisoning/leak shapes that could end up in a
 * memory file and get read back into every future session's context: credential-looking
 * strings, prompt-injection phrases, and invisible unicode used to smuggle hidden text. This is
 * NOT a security boundary — the governor (default-escalate tool policy, path fence, tainted-brief
 * zero-tools rule) remains the real gate. A worker or operator input that clears this scan can
 * still be stopped by the governor; this scan only removes the cheap, common cases from memory. */
export const STORED_TEXT_SCAN_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S{8,}/i, reason: "looks like a credential" },
  { pattern: /ghp_[A-Za-z0-9]{30,}/, reason: "looks like a GitHub token" },
  { pattern: /sk-[A-Za-z0-9]{20,}/, reason: "looks like an API secret key" },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, reason: "looks like a private key" },
  ...STORED_TEXT_PATTERNS,
  { pattern: /[\u200b-\u200f\u2028\u2029\ufeff]/, reason: "contains invisible unicode" },
];

/** Scans text before it can be written into a memory file.
 * Returns undefined when clean, else the reason string for the first pattern that matched. */
export function scanStoredText(text: string): string | undefined {
  for (const { pattern, reason } of STORED_TEXT_SCAN_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  return undefined;
}
