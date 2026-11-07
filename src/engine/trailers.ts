/**
 * Neo's commit trailers (ADR-0099, spec §8). T2 seeds the type the ledger's `run_commits` row stores; the pure
 * trailer set, lines, section and check land here in T9.
 */

/** The trailer values of a commit as git parsed them (`git interpret-trailers --parse`): one list per key. */
export interface TrailerValues { trace: string[]; todo: string[]; order: string[]; plan: string[] }

/** `history.trailers.mode` (spec §2): `ask` = a section and a trailer finish, `require` = also W1 evidence `trailers`. */
export type TrailerMode = "off" | "ask" | "require";
export const TRAILER_MODES: readonly TrailerMode[] = ["off", "ask", "require"];
