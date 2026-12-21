/** Headers arrive, then the transport closes the body when the deadline
 * expires. Some stream readers surface a generic read error in this case. */
export function slowBody(signal: AbortSignal | undefined | null) {
  if (!signal) throw Error("the request needs a timeout");
  return new Response(new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode("{"));
      const end = () => c.error(new TypeError("response body interrupted"));
      if (signal.aborted) end();
      else signal.addEventListener("abort", end, { once: true });
    },
  }));
}
