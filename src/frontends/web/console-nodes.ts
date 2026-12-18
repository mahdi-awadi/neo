// Plain values from the API go through native DOM text and attribute setters.
export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function ltrNode(value: string | number): HTMLElement {
  const node = element("bdi", "ref", String(value));
  node.dir = "ltr";
  return node;
}

/** Mirror web-channel.deliverFile's only wire format. Unknown URLs remain plain filenames. */
export function fileLabel(name: string, url: unknown): Node {
  if (typeof url !== "string" || !/^\/file\?token=[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(url)) {
    return document.createTextNode(name);
  }
  const link = element("a", "", name);
  link.href = url;
  return link;
}

/** format.snippetHtml escapes &, < and > before adding highlight tags. Decode once,
 * after splitting tags, so literal markup in the original message stays text. */
export function* snippetParts(snippet: string) {
  let marked = false;
  for (const part of snippet.split(/(<\/?mark>)/)) {
    if (part === "<mark>") marked = true;
    else if (part === "</mark>") marked = false;
    else if (part) yield { marked, text: part.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&") };
  }
}

export function snippetNode(snippet: string): HTMLElement {
  const box = element("div");
  box.dir = "auto";
  for (const { marked, text } of snippetParts(snippet)) {
    box.append(marked ? element("mark", "", text) : text);
  }
  return box;
}
