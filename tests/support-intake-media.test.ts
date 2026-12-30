import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openInbox } from "../src/engine/inbox";
import { readSupportIngress, readSupportJson, supportMediaDownload } from "../src/engine/support-intake";
import { supportHash } from "../src/engine/support-media";

const operator = { role: "operator", id: "operator" } as const;
const scope = { project: "fixture", folder: "/work/fixture", checkout: "e".repeat(64), customerId: crypto.randomUUID() };
const png = readFileSync(join(import.meta.dir, "fixtures/support/screenshot.png"));
const video = readFileSync(join(import.meta.dir, "fixtures/support/observation.webm"));
const image = { name: "صورة.png", mime: "image/png", base64: png.toString("base64") };
const clip = { name: "recording.webm", mime: "video/webm", base64: video.toString("base64") };
const message = { channel: "email", from: "sender@example.test", fromName: "Sender", to: "support@example.test",
  subject: "Support test", text: "Cannot save changes", html: "<b>Cannot save</b>", messageId: "<fixture@example.test>" };

function req(body: unknown) {
  return new Request("https://neo.example.test/inbox", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

test("actual image and video bytes stay scoped and only download as private opaque attachments", async () => {
  const support = openInbox(":memory:", { supportEnabled: true }).support;
  const input = await readSupportIngress(req({ ...message, media: [image, clip] }));
  const receipt = support.ingest("gateway", input);
  expect(support.ingest("gateway", input)).toEqual({ ...receipt, status: "replay" });
  const source = support.sources(receipt.caseId).items[0]!;
  expect(source.item?.html).toBe("");
  expect(source.media.map(item => [item.mime, item.digest])).toEqual([
    ["image/png", supportHash(png)], ["video/webm", supportHash(video)],
  ]);
  const mediaId = source.media[1]!.id;
  expect(support.media(receipt.caseId, scope, mediaId)).toBeUndefined();
  support.assign(operator, receipt.caseId, 1, scope);
  expect(support.media(receipt.caseId, { ...scope, customerId: crypto.randomUUID() }, mediaId)).toBeUndefined();
  expect(support.media(receipt.caseId, { ...scope, checkout: "a".repeat(64) }, mediaId)).toBeUndefined();
  expect(support.media(crypto.randomUUID(), scope, mediaId)).toBeUndefined();
  const response = supportMediaDownload(support.media(receipt.caseId, scope, mediaId)!);
  expect(response.headers.get("content-disposition")).toStartWith("attachment;");
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(video);
});

test("paths, URLs, MIME mismatches, malformed base64 and limits never create partial intake or media", async () => {
  const support = openInbox(":memory:", { supportEnabled: true }).support;
  const invalid = [
    { ...image, name: "../secret.png" },
    { ...image, mime: "video/webm" },
    { ...image, base64: Buffer.from("<html>wrong format</html>").toString("base64") },
    { ...image, base64: "Zm9=" },
    { name: "file.png", mime: "image/png", url: "https://example.test/a.png" },
  ];
  for (const media of invalid) {
    await expect(async () => support.ingest("gateway", await readSupportIngress(req({ ...message, media: [clip, media] }))))
      .toThrow("media");
  }
  await expect(readSupportIngress(req({ ...message, project: "spoofed" }))).rejects.toThrow("invalid");
  await expect(readSupportIngress(req({ ...message, media: [image, image, image, image, image] }))).rejects.toThrow("media");
  await expect(readSupportIngress(req({ ...message, media: [{ ...image, base64: Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64") }] })))
    .rejects.toThrow("too-large");
  expect(support.list().items).toHaveLength(0);
  expect(support.audit().actions).toHaveLength(0);

  const receipt = support.ingest("gateway", await readSupportIngress(req(message)));
  support.assign(operator, receipt.caseId, 1, scope);
  const bytes = [{ name: "valid.png", mime: "image/png", bytes: png }, { name: "invalid.webm", mime: "video/webm", bytes: png }];
  expect(() => support.attach(operator, receipt.caseId, 2, receipt.requestId, bytes)).toThrow("media");
  expect(support.sources(receipt.caseId).items[0]?.media).toHaveLength(0);
  expect(support.get(receipt.caseId)?.revision).toBe(2);
  expect(support.attach(operator, receipt.caseId, 2, receipt.requestId, bytes.slice(0, 1)).revision).toBe(3);
  expect(() => support.attach(operator, receipt.caseId, 2, receipt.requestId, bytes.slice(0, 1))).toThrow("stale");
});

test("streamed JSON caps bytes without Content-Length and rejects a wrong length or invalid UTF-8", async () => {
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(8).fill(32)); },
    cancel() { canceled = true; },
  });
  const headers = { "content-type": "application/json" };
  const make = (body: BodyInit, contentLength?: number) => new Request("https://neo.example.test/inbox", {
    method: "POST", body, headers: contentLength === undefined ? headers : { ...headers, "content-length": String(contentLength) },
  });
  await expect(readSupportJson(make(stream), 19)).rejects.toThrow("too-large");
  expect(canceled).toBe(true);
  await expect(readSupportJson(make("{}", 3), 4)).rejects.toThrow("invalid");
  await expect(readSupportJson(make(new Uint8Array([0x22, 0xff, 0x22])), 8)).rejects.toThrow("invalid");
});
