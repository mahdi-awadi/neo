/**
 * The company's `change_set` tool (WCCA W6 T17, spec §9.1, ADR-0103). The chief of staff plans a change that crosses
 * projects through an API; the runner checks the plan, orders the legs and asks the operator once. The tool can only
 * PROPOSE, LIST, SHOW and CANCEL a change-set that is still `proposed`: it cannot approve, start, retry or skip a leg.
 * Where it attaches (the company on an operator path; never a customer chat, ingress, a consult, a loop, a replay or a
 * project session) is decided in `neoMcpServers`; this file refuses a customer-driven session or a customer-lineage
 * thread per call. Fail closed: a thrown error is a plain refusal and nothing is changed.
 */
import { tool, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z, type ZodTypeAny } from "zod";
import { CATALOG_NAME_RE } from "./catalog";
import type { ChangesetsCfg } from "./changeset-cfg";
import type { ChangesetRunner } from "./changeset-runner";
import { csListText, csSheetText } from "./changeset-text";
import { CHANGESET_KINDS, LEG_ROLES, type ChangesetState } from "./changeset-types";
import { ENVIRONMENTS } from "./deploy-types";
import { faults } from "./fault";
import type { Cause } from "./ledger";
import { ORDER_SIZES } from "./order-size";

export const CHANGESET_TOOL = "change_set";
export const CHANGESET_CUSTOMER_REFUSAL = "Refused: a session that took customer input cannot use change_set. Nothing was read or changed.";
export const CHANGESET_OFF = "Change-sets are switched off. Nothing was changed.";

export interface ChangesetToolDeps {
  runner: Pick<ChangesetRunner, "create" | "status" | "cancel">;
  cfg: () => ChangesetsCfg;
  /** The state of change-set `id`; undefined when there is none. The company may cancel a `proposed` one only. */
  stateOf: (id: number) => ChangesetState | undefined;
}

export interface ChangesetToolOpts {
  sessionId?: string;
  orderId?: string;
  /** Read at call time: a customer-driven brief delivered into the session marks it for good. */
  customerDriven: () => boolean;
  /** The thread this work belongs to, as a cause; a string is the plain refusal. */
  causeFor: (thread: string | undefined, title: string) => Cause | string | undefined;
  /** True when the cause's thread has customer lineage (ADR-0067 D7). */
  customerLineage: (cause: Cause) => boolean;
  threadArg: ZodTypeAny;
}

const TASK_MIN = 40;
const WORK_KINDS = ["feature", "bug", "chore", "ui", "migration", "contract"] as const;

type Reply = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const reply = (text: string, isError = false): Reply => ({ ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text }] });

export function changesetTools(d: ChangesetToolDeps, o: ChangesetToolOpts): SdkMcpToolDefinition<any>[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  const cfg = d.cfg();
  const LEG = z.object({
    project: z.string().min(1).max(200).describe('the project folder name, e.g. "shop-web"'),
    role: z.enum(LEG_ROLES).describe("provider (additive), expand, consumer or contract (breaking)"),
    task: z.string().min(TASK_MIN).max(cfg.legBriefMaxChars).describe("a clear, self-contained brief for this leg only"),
    size: z.enum(ORDER_SIZES).optional().describe("quick | standard | big (default standard)"),
    workKind: z.enum(WORK_KINDS).optional(),
    touches: z.array(z.string().min(1).max(300)).max(50).optional().describe("repo-relative paths or globs this leg will change"),
    acceptance: z.array(z.object({ text: z.string(), kind: z.string(), check: z.array(z.string()).optional() })).optional(),
  });
  type Args = {
    action: "create" | "list" | "show" | "cancel"; id?: number; title?: string; kind?: (typeof CHANGESET_KINDS)[number];
    apis?: string[]; envs?: Array<(typeof ENVIRONMENTS)[number]>; legs?: Array<z.infer<typeof LEG>>; thread?: unknown;
  };
  const shape = {
    action: z.enum(["create", "list", "show", "cancel"]),
    id: z.number().int().positive().optional().describe("show/cancel: the change-set number"),
    title: z.string().min(3).max(120).optional(),
    kind: z.enum(CHANGESET_KINDS).optional(),
    apis: z.array(z.string().regex(CATALOG_NAME_RE)).min(1).max(5).optional(),
    envs: z.array(z.enum(ENVIRONMENTS)).min(1).max(3).optional(),
    legs: z.array(LEG).min(2).max(cfg.maxLegs).optional(),
    thread: o.threadArg,
  };
  const run = async (a: Args): Promise<Reply> => {
    if (o.customerDriven()) return reply(CHANGESET_CUSTOMER_REFUSAL, true);
    if (!d.cfg().enabled) return reply(CHANGESET_OFF, true);
    if (a.action === "list") return reply(csListText(d.runner.status().list));
    if (a.action === "show" || a.action === "cancel") {
      if (a.id === undefined) return reply(`${a.action} needs the change-set number (id).`, true);
      if (a.action === "show") {
        const sheet = d.runner.status(a.id).sheet;
        return sheet ? reply(csSheetText(sheet)) : reply(`There is no change-set ${a.id}.`, true);
      }
      const state = d.stateOf(a.id);
      if (state === undefined) return reply(`There is no change-set ${a.id}.`, true);
      if (state !== "proposed") return reply(`Change-set ${a.id} is ${state}: only the operator can cancel it now (/changeset cancel ${a.id}).`, true);
      const r = d.runner.cancel(a.id, "company");
      return reply(r.text, !r.ok);
    }
    if (!a.title || !a.kind || !a.apis || !a.legs) return reply("create needs title, kind, apis and legs.", true);
    const cause = o.causeFor(typeof a.thread === "string" ? a.thread : undefined, a.title);
    if (typeof cause === "string") return reply(cause, true);
    if (cause && o.customerLineage(cause)) return reply(CHANGESET_CUSTOMER_REFUSAL, true);
    const r = await d.runner.create(
      { title: a.title, kind: a.kind, apis: a.apis, ...(a.envs ? { envs: a.envs } : {}), legs: a.legs },
      { kind: "company", customerDriven: false, ...(o.sessionId ? { sessionId: o.sessionId } : {}), ...(o.orderId ? { orderId: o.orderId } : {}), ...(cause ? { cause } : {}) },
    );
    return reply(r.text, !r.ok);
  };
  return [
    tool(
      CHANGESET_TOOL,
      "Plan a change that crosses projects through an API: the project that provides it and the projects that use it. " +
        "`additive`: nothing that works today stops working (a new endpoint or optional field). `breaking`: something consumers use today changes or goes away " +
        "(a rename, a removal, a new required field, a type change); give an `expand` leg (serve old and new together), one `consumer` leg per consumer, and a `contract` leg (remove the old). " +
        "Neo checks the plan against the projects' catalogue entries and checks, puts the legs in order, and asks the operator once; each leg starts only when the legs before it are live. " +
        "Never dispatch the legs yourself. `list` and `show` report; `cancel` only before the operator approved.",
      shape,
      (a: Args) => run(a).catch((e) => {
        faults.report("changeset.tool", e);
        return reply("The change_set tool failed; nothing was changed. Try again, or ask the operator.", true);
      }),
    ),
  ];
}
