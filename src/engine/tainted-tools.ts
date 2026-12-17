// Keep this policy independent of worker startup. Ingress and the judge both load it.
/** Tools stripped from a TAINTED brief (one that embeds untrusted customer content, e.g. an
 *  inbox draft). The worker can only read project context and produce text. Defense in depth:
 *  the hardened governor default-escalates anything missed here, and this path auto-denies. */
export const TAINTED_DISALLOWED_TOOLS = [
  "Bash",
  "Write",
  "Edit",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "SlashCommand",
  "KillShell",
];
