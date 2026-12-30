import { z } from "zod";
import { SupportError } from "./support-errors";
import { decodeSupportMedia, prepareSupportMedia, SUPPORT_INGRESS_BYTES, supportHash } from "./support-media";
import type { SupportIngress } from "./support-types";

export { SupportError } from "./support-errors";
export { decodeSupportMedia, supportMediaDownload, SUPPORT_INGRESS_BYTES } from "./support-media";

const envelope = z.strictObject({
  channel: z.enum(["email", "whatsapp"]).default("email"),
  from: z.string().trim().min(1).max(512),
  fromName: z.string().max(512).default(""),
  to: z.string().trim().max(512).default(""),
  subject: z.string().max(2048).default(""),
  text: z.string().max(64 * 1024).default(""),
  html: z.string().max(64 * 1024).default(""),
  messageId: z.string().trim().max(1024).default(""),
});

export async function readSupportJson(request: Request, limit: number): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new SupportError("too-large");
  if (!request.body || request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new SupportError("invalid");
  }
  const reader = request.body.getReader();
  let bytes = new Uint8Array(Math.min(limit, 4096));
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const needed = used + value.byteLength;
      if (needed > limit) throw new SupportError("too-large");
      if (needed > bytes.length) {
        const expanded = new Uint8Array(Math.min(limit, Math.max(needed, bytes.length * 2)));
        expanded.set(bytes);
        bytes = expanded;
      }
      bytes.set(value, used);
      used = needed;
    }
    if (declared !== null && used !== Number(declared)) throw new SupportError("invalid");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)));
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    if (error instanceof SupportError) throw error;
    throw new SupportError("invalid");
  } finally { reader.releaseLock(); }
}

function parseSupportIngress(value: unknown): SupportIngress {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SupportError("invalid");
  const { media, ...fields } = value as Record<string, unknown>;
  const parsed = envelope.safeParse(fields);
  if (!parsed.success) throw new SupportError("invalid");
  return { ...parsed.data, media: media === undefined ? [] : decodeSupportMedia(media) };
}

export async function readSupportIngress(request: Request): Promise<SupportIngress> {
  return parseSupportIngress(await readSupportJson(request, SUPPORT_INGRESS_BYTES));
}

const voiceEnvelope = envelope.extend({ channel: z.literal("voice") });
export async function readGatewaySupportIngress(request: Request) {
  const value = await readSupportJson(request, SUPPORT_INGRESS_BYTES);
  if (value && typeof value === "object" && "channel" in value && value.channel === "voice") {
    const voice = voiceEnvelope.safeParse(value);
    if (!voice.success) throw new SupportError("invalid");
    return voice.data;
  }
  return parseSupportIngress(value);
}

export function supportDeliveryIdentity(channel: string, from: string, to: string, messageId: string) {
  const upstream = messageId.trim();
  return upstream ? supportHash(JSON.stringify(["gateway", channel, from.trim(), to.trim(), upstream])) : null;
}

export function supportDeliveryDigest(item: z.output<typeof envelope>, attachments: ReadonlyArray<{ mime: string; digest: string }> = []) {
  return supportHash(JSON.stringify([item, attachments.map(({ mime, digest }) => [mime, digest])]));
}

export function prepareSupportIngress(input: SupportIngress) {
  const { media = [], ...fields } = input;
  const parsed = envelope.safeParse(fields);
  if (!parsed.success) throw new SupportError("invalid");
  const item = parsed.data;
  const attachments = prepareSupportMedia(media);
  // Preserve address case, upstream ID spelling and attachment order. Distinct
  // raw identifiers must survive as distinct receipts until an operator groups them.
  const key = supportDeliveryIdentity(item.channel, item.from, item.to, item.messageId);
  const digest = supportDeliveryDigest(item, attachments);
  return { item, key, digest, attachments };
}
