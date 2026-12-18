/// <reference lib="dom" />
import createDOMPurify, { type DOMPurify } from "dompurify";

const prose = "a b bdi blockquote br code del div em h1 h2 h3 h4 h5 h6 hr i input li mark ol p pre s span strong table tbody td th thead tr ul".split(" ");
const common = "checked class data-lang dir disabled href rel start target type".split(" ");
const richClasses = new Set("al-c al-l al-r code lines md mh n num out task tbl ti tl".split(" "));
const styles = new Set(["color:var(--danger)", "flex:1 1 100%;min-width:0", "flex:1;min-width:0", "margin-top:8px", "white-space:pre-wrap"]);

// Separate instances keep the message policy independent of the console's delegated actions.
// Construct lazily because the server imports pure helpers from the browser modules too.
function purifier(message: boolean): DOMPurify {
  const clean = createDOMPurify(window);
  clean.addHook("uponSanitizeAttribute", (_, attr) => {
    const value = attr.attrValue;
    if (attr.attrName === "href") {
      attr.keepAttr = /^(?:https?:\/\/|mailto:)/i.test(value) ||
        (!message && /^(?:\/md-file\?path=|#history=)/.test(value));
    } else if (attr.attrName === "style") {
      attr.keepAttr = !message && (styles.has(value) || /^(?:width|--p):\d{1,3}(?:\.\d+)?%$/.test(value));
    } else if (message && attr.attrName === "class") {
      attr.attrValue = value.split(/\s+/).filter(name => richClasses.has(name)).join(" ");
    }
  });
  clean.addHook("afterSanitizeAttributes", el => {
    if (el.tagName === "A" && el.hasAttribute("target")) {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    }
    // Markdown task lists are the only form elements in formatted content.
    if (message && el.tagName === "INPUT") {
      el.setAttribute("type", "checkbox");
      el.setAttribute("disabled", "");
    }
  });
  return clean;
}

let messages: DOMPurify | undefined;
let templates: DOMPurify | undefined;

/** Restrict server markup before composing it with local controls. */
export function formattedMessage(html: string): string {
  return (messages ??= purifier(true)).sanitize(html, {
    ALLOWED_TAGS: prose, ALLOWED_ATTR: common, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  });
}

/** Final parse of each console template, including any formatted messages it embeds. */
export function consoleFragment(html: string): DocumentFragment {
  return (templates ??= purifier(false)).sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: [...prose, ..."article button dd details dl dt fieldset label legend option path select summary svg textarea time".split(" ")],
    ALLOWED_ATTR: [...common, ..."d datetime download fill for height id min name open placeholder role rows scope selected stroke stroke-linecap stroke-linejoin stroke-width style title value viewbox width".split(" ")],
  }) ?? document.createDocumentFragment();
}
