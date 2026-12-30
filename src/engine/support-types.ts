/** Private support records. Callers must authenticate and authorize before entering this store. */
import type { InboxItem } from "./inbox";

export type SupportChannel = "email" | "whatsapp" | "github";
export type SupportKind = "bug" | "feature" | "incident" | "question";
export type SupportPriority = "high" | "normal" | "low";
export type SupportEnvironment = "dev" | "prod";
export type SupportActor = { role: "operator" | "gateway" | "triager"; id: string };
export type SupportOperator = SupportActor & { role: "operator" };
export type SupportScope = { project: string; folder: string; checkout: string; customerId: string | null };
export type SupportMediaInput = { name: string; mime: string; bytes: Uint8Array };
export type SupportMedia = { id: string; mime: string; size: number; digest: string };
export type SupportIngress = {
  channel: "email" | "whatsapp";
  from: string;
  fromName?: string;
  to?: string;
  subject?: string;
  text?: string;
  html?: string;
  messageId?: string;
  media?: SupportMediaInput[];
};
export type SupportReceipt = { status: "new" | "replay" | "conflict"; requestId: string; caseId: string };
export type SupportIssueRef = {
  account: string; repository: string; number: number; revision: string;
  pin: string; digest: string; observedAt: number;
};
export type SupportTriage = {
  kind: SupportKind; priority: SupportPriority; owner: string; impact: string;
  expected: string; observed: string; steps: string; fixture: string; nextAction: string; environment?: SupportEnvironment;
};
export type SupportLink = {
  taskId: string; criteriaDigest: string; owner: string; priority: string; workKind: string;
  taskDigest?: string; linkedAt?: number; environment?: SupportEnvironment; plan?: { id: number; version: number; sha256: string };
};
export type SupportAcceptance = {
  kind: "engineering" | "question" | "recovery"; digest: string; answer?: string;
};
export type SupportReply = {
  requestId: string; body: string; version: number; digest: string;
  approval?: { acceptanceDigest: string; revision: number; at: number; actorId: string };
};
export type SupportProposal<T> = { value: T; actorId: string; at: number };
export type SupportCase = {
  id: string; revision: number; createdAt: number; updatedAt: number; scope: SupportScope | null;
  suggestion: SupportKind | null; triage: SupportTriage | null; triageProposal: SupportProposal<SupportTriage> | null; link: SupportLink | null;
  acceptance: SupportAcceptance | null; requestCount: number; conflictCount: number;
};
export type SupportCaseSummary = Omit<SupportCase, "triage" | "triageProposal" | "acceptance"> & {
  triage: Pick<SupportTriage, "kind" | "priority" | "owner"> | null;
};
export type SupportSource = {
  id: string; channel: SupportChannel; receivedAt: number; item: InboxItem | null; conflictOf: string | null;
  issue: SupportIssueRef | null; media: SupportMedia[]; reply: SupportReply | null; draftProposal: SupportProposal<string> | null;
};
export type SupportPage<T> = { items: T[]; next: string | null };
export type SupportAudit = {
  cases: number; unassigned: number; untriaged: number; pendingReplies: number;
  conflicts: number; oldestAt: number | null; awaitingAcceptance: number; stagedAwaitingApproval: number;
  actions: { role: SupportActor["role"]; id: string; action: string; count: number }[];
};
export type SupportMutation =
  | { action: "link"; link: SupportLink }
  | { action: "accept"; acceptance: SupportAcceptance }
  | { action: "stage"; requestId: string; body: string }
  | { action: "propose-triage"; triage: SupportTriage }
  | { action: "propose-draft"; requestId: string; body: string }
  | { action: "approve"; requestId: string; version: number; digest: string; acceptanceDigest: string }
  | { action: "reopen"; unlink?: true };

export interface SupportStore {
  ingest(route: "gateway", input: SupportIngress): SupportReceipt;
  adopt(actor: SupportOperator, inboxId: string): SupportReceipt;
  assign(actor: SupportOperator, id: string, revision: number, scope: SupportScope): SupportCase;
  triage(actor: SupportOperator, id: string, revision: number, triage: SupportTriage): SupportCase;
  group(actor: SupportOperator, id: string, revision: number, duplicateId: string, duplicateRevision: number): SupportCase;
  attach(actor: SupportOperator, id: string, revision: number, requestId: string, media: SupportMediaInput[]): SupportCase;
  mutate(actor: SupportOperator | (SupportActor & { role: "triager" }), id: string, revision: number, mutation: SupportMutation): SupportCase;
  list(limit?: number, cursor?: string): SupportPage<SupportCaseSummary>;
  get(id: string): SupportCase | undefined;
  sources(id: string, limit?: number, cursor?: string): SupportPage<SupportSource>;
  media(id: string, scope: SupportScope, mediaId: string): Uint8Array | undefined;
  audit(): SupportAudit;
}
