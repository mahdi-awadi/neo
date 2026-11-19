"""The race's egress proxy (ADR-0123): an HTTP CONNECT proxy that opens a tunnel only to an allow-listed host:port.

The Hermes container sits on an internal Docker network with no route out; this proxy is the only container on both
that network and the default bridge, so the agent reaches the model endpoint and nothing else. Plain HTTP requests
(not CONNECT) are refused. Allow list: NEO_EGRESS_ALLOW, comma-separated `host:port` (exact match, lower case).
"""
import asyncio
import os
import sys

ALLOW = {a.strip().lower() for a in os.environ.get("NEO_EGRESS_ALLOW", "").split(",") if a.strip()}
PORT = int(os.environ.get("NEO_EGRESS_PORT", "3128"))
HEAD_LIMIT = 8192
IDLE_SECONDS = 600


async def pipe(reader, writer):
    try:
        while True:
            data = await asyncio.wait_for(reader.read(65536), IDLE_SECONDS)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except (asyncio.TimeoutError, ConnectionError, OSError):
        pass
    finally:
        try:
            writer.close()
        except OSError:
            pass


async def handle(reader, writer):
    try:
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 30)
    except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError):
        writer.close()
        return
    parts = head.split(b"\r\n", 1)[0].decode("latin-1").split(" ")
    target = parts[1].lower() if len(parts) == 3 and parts[0] == "CONNECT" else ""
    if target not in ALLOW:
        print(f"refused: {parts[0] if parts else '?'} {target or '-'}", file=sys.stderr, flush=True)
        writer.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        await writer.drain()
        writer.close()
        return
    host, port = target.rsplit(":", 1)
    try:
        up_r, up_w = await asyncio.wait_for(asyncio.open_connection(host, int(port)), 30)
    except (asyncio.TimeoutError, OSError):
        writer.write(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        await writer.drain()
        writer.close()
        return
    writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
    await writer.drain()
    await asyncio.gather(pipe(reader, up_w), pipe(up_r, writer))


async def main():
    if not ALLOW:
        sys.exit("NEO_EGRESS_ALLOW is empty: nothing to allow")
    server = await asyncio.start_server(handle, "0.0.0.0", PORT, limit=HEAD_LIMIT)
    print(f"egress proxy on :{PORT}, allow {sorted(ALLOW)}", file=sys.stderr, flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
