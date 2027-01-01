// The console's code blocks (ADR-0025): the server renders `<pre class="code" data-lang>` with the text
// already escaped; here they get syntax colours and a copy button. Highlighting is lazy — a block is
// coloured only when it scrolls into view, once — so a long feed stays fast. highlight.js core with a
// small set of registered languages (no auto-detection: it is slow and guesses wrong on short output).
import { consoleFragment } from "./console-fragment";

/** Fence names and extensions for the registered languages. */
const aliases = {
  bash: ["sh", "shell", "zsh", "console"], css: [], diff: ["patch"], dockerfile: ["docker"], go: ["golang"],
  ini: ["toml", "env"], javascript: ["js", "jsx", "mjs", "cjs"], json: [], markdown: ["md"], python: ["py"],
  sql: [], typescript: ["ts", "tsx", "mts"], xml: ["html", "svg"], yaml: ["yml"],
};
export type BlockLanguage = keyof typeof aliases;
const languages = new Map<string, BlockLanguage>();
for (const name of Object.keys(aliases) as BlockLanguage[]) {
  languages.set(name, name);
  for (const alias of aliases[name]) languages.set(alias, name);
}

/** Blocks larger than this stay plain: highlighting them costs more than it helps. */
export const HIGHLIGHT_MAX = 20_000;

/** Blocks longer than this many lines start folded to about this height, with a "show all" toggle,
 *  so one long heredoc or query result does not push the rest of the feed off a phone screen. */
export const COLLAPSE_LINES = 16;

/** Bubbles from a fold toggle after the block changed height, so a scroll area can re-read its position. */
export const FOLD_EVENT = "neo:fold";

/** The block's line count (a trailing newline does not start a line). */
export function lineCount(text: string): number {
  return text.replace(/\n$/, "").split("\n").length;
}

export function shouldCollapse(text: string): boolean {
  return lineCount(text) > COLLAPSE_LINES;
}

export function resolveLang(name: string): BlockLanguage | undefined {
  return languages.get(name.trim().toLowerCase());
}

// The server supplies a fixed, content-versioned URL at bundle time.
// Direct tests of the source module import the adjacent file.
declare const NEO_HIGHLIGHTER_URL: string;

/** The escaped server text and copy controls stay usable if the optional module fails. */
export async function highlightHtml(text: string, lang: string): Promise<string | undefined> {
  const language = resolveLang(lang);
  if (!language || text.length > HIGHLIGHT_MAX) return undefined;
  try {
    const path = typeof NEO_HIGHLIGHTER_URL === "undefined" ? "./code-highlighter" : NEO_HIGHLIGHTER_URL;
    const { highlight } = await import(path) as typeof import("./code-highlighter");
    return highlight(text, language);
  } catch {
    return undefined;
  }
}

export interface CodeEnhancer {
  /** Colour (lazily) and add copy buttons to the new code blocks under `root`. */
  enhance(root: ParentNode): void;
  /** Stop watching the blocks under a removed node (a pruned feed row), so it can be collected. */
  forget(root: ParentNode): void;
}

/** Wire the enhancer once, for every feed row, thread pane and card.
 *  `label(key, vars)` reads the console catalogue (code.copy / copied / copyFailed / expand / collapse). */
export function createCodeEnhancer(label: (key: string, vars?: Record<string, number>) => string): CodeEnhancer {
  const colour = async (pre: HTMLElement) => {
    const code = pre.querySelector("code");
    if (!code) return;
    const text = code.textContent ?? "";
    const lang = pre.dataset.lang ?? "";
    const html = await highlightHtml(text, lang);
    if (html !== undefined && code.isConnected && pre.contains(code) && code.textContent === text && pre.dataset.lang === lang) {
      code.replaceChildren(consoleFragment(html));
      code.classList.add("hljs");
    }
  };
  const io =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              if (!e.isIntersecting) continue;
              io!.unobserve(e.target);
              colour(e.target as HTMLElement);
            }
          },
          { rootMargin: "200px 0px" },
        )
      : null;

  const resets = new WeakMap<HTMLButtonElement, number>();
  // One delegated listener for every copy button, present or future.
  document.addEventListener("click", (ev) => {
    const btn = (ev.target as Element | null)?.closest?.<HTMLButtonElement>("button.copy");
    if (!btn) return;
    const text = btn.parentElement?.querySelector("code")?.textContent ?? "";
    const done = (key: string) => {
      btn.textContent = label(key);
      btn.classList.toggle("ok", key === "code.copied");
      clearTimeout(resets.get(btn)); // a second tap restarts the feedback, it does not stack
      resets.set(btn, window.setTimeout(() => {
        btn.textContent = label("code.copy");
        btn.classList.remove("ok");
      }, 1600));
    };
    if (!navigator.clipboard) return done("code.copyFailed");
    navigator.clipboard.writeText(text).then(
      () => done("code.copied"),
      () => done("code.copyFailed"),
    );
  });

  // One delegated listener for every fold toggle: unfold shows the whole block, fold restores the preview.
  const foldLabel = (btn: HTMLButtonElement, open: boolean) => {
    btn.textContent = open ? label("code.collapse") : label("code.expand", { count: Number(btn.dataset.lines) });
    btn.setAttribute("aria-expanded", String(open));
  };
  document.addEventListener("click", (ev) => {
    const btn = (ev.target as Element | null)?.closest?.<HTMLButtonElement>("button.more");
    const wrap = btn?.previousElementSibling;
    if (!btn || !wrap?.classList.contains("cbw")) return;
    const open = wrap.classList.toggle("clp") === false;
    foldLabel(btn, open);
    // Folding a block taller than the screen would leave the reader far below it: bring it back.
    if (!open) wrap.scrollIntoView({ block: "nearest" });
    btn.dispatchEvent(new CustomEvent(FOLD_EVENT, { bubbles: true }));
  });

  const forget = (root: ParentNode) => {
    if (io) root.querySelectorAll<HTMLElement>("pre.code").forEach((pre) => io.unobserve(pre));
  };
  const enhance = (root: ParentNode) => {
    root.querySelectorAll<HTMLElement>("pre.code").forEach((pre) => {
      if (pre.dataset.hl) return;
      pre.dataset.hl = "1";
      // The button sits on a wrapper, not inside the <pre>: a block that scrolls sideways on a phone
      // must not scroll its copy button out of reach.
      const wrap = document.createElement("div");
      wrap.className = "cbw";
      pre.before(wrap);
      wrap.append(pre);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "copy";
      b.textContent = label("code.copy");
      wrap.append(b);
      const text = pre.querySelector("code")?.textContent ?? "";
      if (shouldCollapse(text)) {
        wrap.classList.add("clp");
        wrap.style.setProperty("--fold-lines", String(COLLAPSE_LINES)); // the folded height, one source
        const m = document.createElement("button");
        m.type = "button";
        m.className = "more";
        m.dataset.lines = String(lineCount(text));
        foldLabel(m, false);
        // After the wrapper, not in it: the toggle follows the message body's direction, not the code's.
        wrap.after(m);
      }
      if (io) io.observe(pre);
      else colour(pre);
    });
  };
  return { enhance, forget };
}
