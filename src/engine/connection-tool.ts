// The two SDKs use the same in-process tool. Only the host sees connection settings,
// policy nonces and provider responses. Models choose one previously granted alias.
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { CUSTOMER_CHAT, SUB_CHAT } from "./chats";
import { openConnectionStore } from "./connection-store";
import { connectionSummary, readConnection } from "./connection-client";
import { soloEnabled } from "./solo-worker";
import type { Ledger } from "./ledger";

export function connectionStatusTool(ledger: Ledger, project: string, folder: string, orderId: string, live: (registering:boolean) => boolean) {
  const dir = process.env.NEO_CONNECTION_BROKER_DIR;
  if (!dir || soloEnabled()) return;
  const permitted = (registering = false) => {
    if (!live(registering) || soloEnabled() || process.env.NEO_CONNECTION_BROKER_DIR !== dir) return false;
    const order = ledger.orderById(orderId);
    return order?.source === "neo" && order.folder === folder && order.chatId !== CUSTOMER_CHAT &&
      (order.chatId >= 0 || order.chatId === SUB_CHAT);
  };
  try {
    if (!permitted(true)) return;
    const db = openConnectionStore(dir, { readOnly:true });
    const reads = (() => { try { return db.workerReads(project, folder); } finally { db.close(); } })();
    if (!reads.length || reads.length > 32) return;
    const aliases = reads.map(r => r.request.name);
    const denied = { content:[{ type:"text" as const, text:'{"state":"denied"}' }] };
    return tool("connection_status",
      "Read the current dev status for one explicitly approved MCP connection on this project. Only a status or item count is returned.",
      { connection:z.enum(aliases) }, async (input, ctx) => {
        const read = reads.find(x => x.request.name === input.connection);
        if (!read || Object.keys(input).length !== 1) return denied;
        try {
          if (!permitted()) return denied;
          const store = openConnectionStore(dir);
          try {
            const admitted = () => permitted() && store.workerReads(project, folder).some(g => g.nonce === read.nonce);
            const signal = (ctx as { signal?:AbortSignal } | undefined)?.signal;
            const result = await readConnection(store, read.request, { solo:soloEnabled(), signal, admitted });
            if (!result.ok || !admitted()) return denied;
            return { content:[{ type:"text" as const, text:JSON.stringify(connectionSummary(result.body)) }] };
          } finally { store.close(); }
        } catch { return denied; }
      });
  } catch { return; } // Missing/unsafe policy, older DB or malformed connection disables the tool.
}
