import { z } from "zod";

export const segment = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);
export const digits = z.string().regex(/^[1-9]\d{0,18}$/);
export const repository = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9][\w.-]{0,99}$/);
export const commit = z.string().regex(/^[a-f0-9]{40}$/);
export const ensure: (ok: boolean) => asserts ok = (ok) => { if (!ok) throw Error("mismatch"); };
export const measure = z.number().int().nonnegative().max(999_999_999_999);
export const sampledTime = z.number().int().positive();
