// Shared submission facts: project and size are resolved once, using the ordinary queue's rules.
import { basename } from 'node:path';
import { resolveProject, DESKS_DIR } from './project-folder';
import type { DispatchDeps } from './dispatch';
import { DEFAULT_SIZES_CFG, resolveSize, type OrderSize } from './order-size';
import type { WorkClass } from './budget';
import type { LaneKind } from './lanes';
import type { NewTodo } from './ledger';
import type { WorkKind } from './verdict';
import type { AcceptanceItem } from './acceptance';

export interface TodoSubmission {
  execution?: "auto" | "exclusive";
  project: string; workClass: WorkClass; team?: 'frontend-backend'; lane?: 'side' | 'queue'; kind?: LaneKind;
  size?: OrderSize; operatorSize?: OrderSize; engineSize?: OrderSize;
  workKind?: WorkKind; acceptance?: AcceptanceItem[]; incidentId?: number; prLinkId?: number; prRound?: number; changesetLegId?: number;
}
export type AdmissionDeps = Pick<DispatchDeps, 'workRoot' | 'providers' | 'sizes'> & { desks?: string };
export function normalizeTodoSubmission(p: TodoSubmission, deps: AdmissionDeps, customer = false) {
  const folder = resolveProject(p.project, deps.workRoot, deps.desks ?? DESKS_DIR);
  const sideKind = p.lane === 'side' && p.kind ? p.kind : undefined;
  const forced = customer ? 'customer' as const : deps.providers?.ownWork === 'codex' && sideKind !== 'read-only' ? 'codex' as const : p.team ? 'team' as const : undefined;
  const sized = resolveSize({ chosen: p.size, override: p.operatorSize, engine: p.engineSize,
    ...(sideKind ? { side: sideKind } : {}), ...(forced ? { forced } : {}) }, deps.sizes ?? DEFAULT_SIZES_CFG);
  const sizeFields = { size: sized.size, sizeBy: sized.by };
  const verifyFields: Pick<NewTodo, 'workKind' | 'acceptance' | 'incidentId' | 'prLinkId' | 'prRound' | 'changesetLegId' | 'execution'> = {
    ...(p.execution ? { execution: p.execution } : {}),
    ...(p.workKind ? { workKind: p.workKind } : {}), ...(p.acceptance?.length ? { acceptance: p.acceptance } : {}),
    ...(p.incidentId !== undefined ? { incidentId: p.incidentId } : {}),
    ...(p.prLinkId !== undefined && p.prRound !== undefined ? { prLinkId: p.prLinkId, prRound: p.prRound } : {}),
    ...(p.changesetLegId !== undefined ? { changesetLegId: p.changesetLegId } : {}),
  };
  return { folder, project: folder ? basename(folder) : undefined, sideKind, forced, sized, sizeFields, verifyFields, workClass: p.workClass };
}
