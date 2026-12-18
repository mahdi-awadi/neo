export async function workspaceInput(req:Request) {
  const reader = req.body?.getReader();
  if (!reader) return;
  const buf = new Uint8Array(32768);
  let size = 0;
  while (true) {
    const {done,value} = await reader.read();
    if (done) break;
    if (size + value.length > buf.length) { void reader.cancel().catch(() => {}); throw 413; }
    buf.set(value,size);
    size += value.length;
  }
  try { return JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(buf.subarray(0,size))); }
  catch { return; }
}
