/// <reference lib="dom" />
// Shared by the small signed-in entry and app.ts. Keep the rendering dependencies out of this module.
import { createAttachments, type Attachment, type SendBody } from "./attachments";
import { bindComposeBoxes, clearBox } from "./compose-box";
import { pastedImages } from "./paste";
import { dismissSplash } from "./splash";

const $ = (id: string): HTMLElement => document.getElementById(id)!;
/** The CSRF token of this console session (ADR-0102): the server writes it into the page; read once, sent on every state change. */
export const CSRF = document.querySelector('meta[name="neo-csrf"]')?.getAttribute("content") ?? "";
export function post(p: string, b: unknown): Promise<Response> {
  return fetch(p, { method: "POST", headers: { "content-type": "application/json", "x-neo-csrf": CSRF }, body: JSON.stringify(b) });
}

// ── Composer attachments (ADR-0026) ─────────────────────────────────────────────────────────────
// Attaching uploads at once and stages a chip; nothing is sent. Send posts the text and the chips'
// tokens as ONE message, so the worker gets the files in the same turn as the words. The 📎 picker and
// a pasted image share this one path, in the main composer and inside a thread.
export interface SentMessage {
  body: SendBody;
  names: string[];
  feedId?: number;
}

export interface ComposerView {
  tx(key: string): string;
  chips(all: Attachment[]): DocumentFragment;
  status(a: Attachment): string;
}

interface Composer {
  connect(view: ComposerView): void;
  /** Stage files (picked or pasted): a chip each, uploading now. */
  add(files: Iterable<File>): void;
  /** Post the text and the staged files as ONE /msg. Resolves with what was sent (the chips clear), or
   *  null when Send is not allowed or the server refused it (the chips stay and a note says why). */
  send(text: string): Promise<SentMessage | null>;
  /** Drop every chip and discard its staged file (the thread composer moved to another thread). */
  reset(): void;
}
/** Why /msg or /upload refused, as the composer's note says it. */
const COMPOSE_NOTE: Record<string, string> = { expired: "feed.attExpired", command: "feed.attCommand", "no active project": "feed.attNoProject" };
export function attachComposer(o: { form: string; box: string; note: string; input: string; file: string; attach: string; threadId: () => number | undefined }): Composer {
  const s = createAttachments();
  let view: ComposerView | undefined;
  const noteEl = $(o.note);
  let note = "";
  // The main composer has a single undefined target. A thread composer can
  // change targets while the previous POST still owns its attachment tokens.
  const busy = new Set<number | undefined>();
  const failures = new Map<number | undefined, string>();
  const posting = new Set<number>();
  const files = new Map<number, File>();
  const uploads = new Map<number, XMLHttpRequest>();
  const box = $(o.box);
  const sendBtn = ($(o.form) as HTMLFormElement).querySelector<HTMLButtonElement>("button[type=submit]")!;
  const discard = (token: string) => void post("/upload/discard", { token }).catch(() => {});
  const render = () => {
    const all = s.list();
    box.hidden = !view || all.length === 0;
    if (view) box.replaceChildren(view.chips(all));
    const target = o.threadId();
    sendBtn.disabled = busy.has(target) || all.some((a) => a.state !== "ready"); // Send waits for every upload
    const key = note || failures.get(target);
    const message = view ? (key && view.tx(key))
      : key ? noteEl.dataset.failed : all.length ? noteEl.dataset.loading : "";
    noteEl.hidden = !message;
    noteEl.textContent = message ?? "";
  };
  // Progress repaints only the bar and the status line, so a chip's buttons keep their focus.
  const paint = (id: number) => {
    const a = s.get(id);
    const el = box.querySelector<HTMLElement>(`.att[data-id="${id}"]`);
    if (!a || !el || !view) return;
    el.style.setProperty("--p", `${a.progress}%`);
    el.querySelector(".ast")!.textContent = view.status(a);
  };
  const upload = (id: number) => {
    const f = files.get(id);
    if (!f) return;
    const fd = new FormData();
    fd.append("file", f);
    const th = o.threadId();
    if (th !== undefined) fd.append("threadId", String(th));
    const x = new XMLHttpRequest();
    uploads.set(id, x);
    x.open("POST", "/upload");
    x.setRequestHeader("x-neo-csrf", CSRF);
    x.responseType = "json";
    x.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      s.progress(id, e.loaded, e.total);
      paint(id);
    };
    x.onload = () => {
      uploads.delete(id);
      const token = x.status === 200 && typeof x.response?.token === "string" ? (x.response.token as string) : undefined;
      if (!s.get(id)) {
        if (token) discard(token); // the chip was removed while its upload finished
        return;
      }
      if (token) s.ready(id, token);
      else {
        s.fail(id);
        const why = COMPOSE_NOTE[String(x.response?.error)];
        if (why) note = why;
      }
      render();
    };
    x.onerror = () => {
      uploads.delete(id);
      s.fail(id);
      render();
    };
    x.send(fd);
  };
  const drop = (id: number) => {
    uploads.get(id)?.abort();
    uploads.delete(id);
    const a = s.remove(id);
    if (a?.token && !posting.has(id)) discard(a.token);
    files.delete(id);
  };
  box.addEventListener("click", (ev) => {
    const btn = (ev.target as Element).closest<HTMLButtonElement>("button[data-act]");
    const id = Number(btn?.closest<HTMLElement>(".att")?.dataset.id);
    if (!btn || !id) return;
    note = "";
    failures.delete(o.threadId());
    if (btn.dataset.act === "retry") {
      s.retry(id);
      render();
      upload(id);
      return;
    }
    drop(id);
    render();
    ($(o.input) as HTMLTextAreaElement).focus();
  });
  const add = (list: Iterable<File>) => {
    note = "";
    failures.delete(o.threadId());
    for (const f of list) {
      const id = s.add(f.name, f.size);
      files.set(id, f);
      // The small entry can collect files, but wait for visible chips before any upload or send.
      if (view) upload(id);
    }
    render();
  };
  const picker = $(o.file) as HTMLInputElement;
  $(o.attach).onclick = () => picker.click();
  picker.onchange = () => {
    if (picker.files) add(picker.files);
    picker.value = "";
  };
  $(o.input).addEventListener("paste", (e) => {
    // Pasted images stage like picked files; the default paste is NOT cancelled, so text still lands.
    add(pastedImages((e as ClipboardEvent).clipboardData?.items, Date.now()));
  });
  render();
  return {
    connect(ui) {
      if (view) return;
      view = ui;
      render();
      for (const id of files.keys()) upload(id);
    },
    add,
    async send(text) {
      const target = o.threadId();
      if (busy.has(target) || !s.canSend(text)) return null;
      const sent = s.list();
      const out: SentMessage = { body: s.body(text, target), names: sent.map((a) => a.name) };
      busy.add(target);
      failures.delete(target);
      for (const a of sent) posting.add(a.id);
      note = "";
      render();
      let error: string | undefined;
      try {
        const r = await post("/msg", out.body);
        const id = Number(r.headers.get("x-neo-feed-id"));
        if (Number.isSafeInteger(id) && id > 0) out.feedId = id;
        if (!r.ok) error = ((await r.json().catch(() => ({}))) as { error?: string }).error ?? "failed";
      } catch {
        error = "failed";
      }
      busy.delete(target);
      for (const a of sent) posting.delete(a.id);
      if (error) {
        for (const a of sent) {
          if (!s.get(a.id) && a.token) discard(a.token); // removed while the POST was pending
          else if (error === "expired") s.fail(a.id);
        }
        failures.set(target, COMPOSE_NOTE[error] ?? "feed.attNotSent");
        render();
        return null;
      }
      // Files staged while this request was in flight belong to the next draft.
      for (const { id } of sent) {
        s.remove(id);
        files.delete(id);
      }
      render();
      return out;
    },
    reset() {
      for (const a of s.list()) drop(a.id);
      note = "";
      render();
    },
  };
}

/** The form owns its lifetime across the two bundles. A slow response, a draft and pending files
 *  all stay on the original instance. There is only one submit handler and one busy flag. */
type Main = { composer: Composer; connect: (view: ComposerView, echo: (sent: SentMessage) => void) => void };
export function mainInput(): Main {
  const form = $("ff") as HTMLFormElement & { neoInput?: Main };
  if (form.neoInput) return form.neoInput;
  const composer = attachComposer({ form: "ff", box: "ffatts", note: "ffnote", input: "msg", file: "file", attach: "attach", threadId: () => undefined });
  const input = $("msg") as HTMLTextAreaElement;
  const pending: SentMessage[] = [];
  let version = 0;
  input.addEventListener("input", () => { version++; });
  let echo: ((sent: SentMessage) => void) | undefined;
  form.onsubmit = (ev) => {
    ev.preventDefault();
    const typed = input.value;
    const submitted = version;
    void composer.send(typed).then((sent) => {
      if (!sent) return;
      if (submitted === version && input.value === typed) clearBox(input);
      if (echo) echo(sent);
      else {
        pending.push(sent);
        $("ph").textContent = sent.body.text;
      }
    });
  };
  // One delegated handler covers the initial form and every future message/brief field.
  bindComposeBoxes(document);
  dismissSplash();
  return form.neoInput = {
    composer,
    connect(view, append) {
      composer.connect(view);
      echo = append;
      for (const sent of pending.splice(0)) append(sent);
      document.documentElement.removeAttribute("data-starting");
    },
  };
}
