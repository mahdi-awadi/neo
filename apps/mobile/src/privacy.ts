/** Never derive the origin from links, pairing codes, response fields or a redirect. */
export function serverOrigin(raw: string): string | null {
  const input = raw.trim();
  if (input.length > 512 || !/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?\/?$/i.test(input)) return null;
  try {
    const url = new URL(input);
    if (!url.hostname || url.hostname.startsWith(".") || url.hostname.includes("..") || url.port === "0") return null;
    return url.origin;
  } catch { return null; }
}

export const inboxLink = (url: string | null) => url === "neo-companion://inbox";

export function visibleInbox<T>(active: boolean, paired: boolean, view: T | null): T | null {
  return active && paired ? view : null;
}
