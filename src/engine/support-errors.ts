export type SupportErrorCode = "invalid" | "too-large" | "media" | "not-found" | "stale" | "scope" | "busy" | "held";

export class SupportError extends Error {
  constructor(readonly code: SupportErrorCode) {
    super(code);
    this.name = "SupportError";
  }
}
