/**
 * Acceptance items of a todo (WCCA W1, spec §3.6, ADR-0085). Types only for now: `parseAcceptance` and
 * `acceptanceState` come in a later task. Items are fixed when the todo is made; nothing a worker can call
 * changes items or passes.
 */
export type AcceptanceKind = "required-auto" | "required-human" | "info";
export interface AcceptanceItem { id: string; text: string; kind: AcceptanceKind; check?: string[] }
export interface AcceptancePass { by: "engine" | "operator"; at: number; verificationId?: number }
export type AcceptancePasses = Record<string, AcceptancePass>;
