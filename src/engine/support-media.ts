// The support store treats media as opaque private bytes. Sniffing never opens or executes a file.
import { createHash } from "node:crypto";
import { z } from "zod";
import { fileKind, SNIFF_BYTES } from "./file-kind";
import { SupportError } from "./support-errors";
import type { SupportMedia, SupportMediaInput } from "./support-types";

import { SUPPORT_MEDIA_COUNT, SUPPORT_MEDIA_BYTES, SUPPORT_MEDIA_MIME, SUPPORT_VIDEO_BYTES, supportMediaByteLimit } from "./support-media-limits";

export { SUPPORT_MEDIA_COUNT, SUPPORT_MEDIA_BYTES } from "./support-media-limits";
export const SUPPORT_INGRESS_BYTES = Math.ceil(SUPPORT_MEDIA_BYTES * 4 / 3) + 512 * 1024;
const fileFields = {
  name: z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,119}$/u),
  mime: z.enum(SUPPORT_MEDIA_MIME),
};
const encodedFiles = z.array(z.strictObject({
  ...fileFields, base64: z.string().max(Math.ceil(SUPPORT_VIDEO_BYTES / 3) * 4),
})).max(SUPPORT_MEDIA_COUNT);
const rawFiles = z.array(z.strictObject({ ...fileFields, bytes: z.instanceof(Uint8Array) })).max(SUPPORT_MEDIA_COUNT);
const invalidBase64Char = /[^A-Za-z0-9+/]/;

export const supportHash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export function decodeSupportMedia(value: unknown): SupportMediaInput[] {
  const files = encodedFiles.safeParse(value);
  if (!files.success) throw new SupportError("media");
  let total = 0;
  return files.data.map(({ name, mime, base64 }) => {
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    if (!base64 || base64.length % 4 !== 0 || invalidBase64Char.test(base64.slice(0, base64.length - padding))) {
      throw new SupportError("media");
    }
    const size = base64.length / 4 * 3 - padding;
    total += size;
    if (size > supportMediaByteLimit(mime) || total > SUPPORT_MEDIA_BYTES) throw new SupportError("too-large");
    const bytes = Buffer.from(base64, "base64");
    if (bytes.toString("base64") !== base64) throw new SupportError("media");
    return { name, mime, bytes };
  });
}

export function prepareSupportMedia(value: unknown): Array<SupportMedia & { bytes: Uint8Array }> {
  const files = rawFiles.safeParse(value);
  if (!files.success) throw new SupportError("media");
  let total = 0;
  return files.data.map(({ name, mime, bytes }) => {
    const size = bytes.length;
    total += size;
    if (size > supportMediaByteLimit(mime) || total > SUPPORT_MEDIA_BYTES) throw new SupportError("too-large");
    const kind = fileKind(name, bytes.subarray(0, SNIFF_BYTES));
    if ((kind.view !== "image" && kind.view !== "video") || kind.mime !== mime) throw new SupportError("media");
    return { id: crypto.randomUUID(), mime, size, digest: supportHash(bytes), bytes };
  });
}

export function supportMediaDownload(bytes: Uint8Array): Response {
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": 'attachment; filename="support-media.bin"',
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}
