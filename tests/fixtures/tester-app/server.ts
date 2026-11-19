// The app under test for the tester fixtures (ADR-0115 P1b T7, S8.4 and S8.5). A tiny Bun server on loopback:
// `/health`, an EN page, an AR page and `/api/item`. The AR page carries a PLANTED DEFECT for item a2: the phone
// number sits in RTL text with no LTR isolate, so it reads mirrored. Do not fix it; the planted-defect tests need it.
const arg = process.argv.indexOf("--port");
const port = Number(arg >= 0 ? process.argv[arg + 1] : process.env.PORT);
if (!Number.isInteger(port) || port <= 0) { console.error("tester-app: no port"); process.exit(2); }
if (process.env.TESTER_APP_FAIL === "1") { console.error("tester-app: boom before ready"); process.exit(3); }

const page = (lang: string, dir: string, title: string, body: string): Response =>
  new Response(`<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } });

const delay = Number(process.env.TESTER_APP_READY_DELAY_MS ?? 0);
const t0 = Date.now();
Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/health") return Date.now() - t0 >= delay ? new Response("ok") : new Response("starting", { status: 503 });
    if (path === "/en/") return page("en", "ltr", "Items", `<h1>Items</h1><p>Call us: <span dir="ltr">+964 770 123 4567</span></p>`);
    // PLANTED DEFECT (a2): no dir="ltr" / isolate around the phone number.
    if (path === "/ar/") return page("ar", "rtl", "العناصر", `<h1>العناصر</h1><p>اتصل بنا: +964 770 123 4567</p>`);
    if (path === "/api/item") return Response.json({ id: 1, name: "item" });
    return new Response("not found", { status: 404 });
  },
});
console.log(`tester-app listening on 127.0.0.1:${port}`);
