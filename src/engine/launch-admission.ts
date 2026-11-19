// Early daemon launch authority. Ordinary canonical/host work needs no private resource producer.
// W8 (ADR-0109, ADR-0120 amendment 4): only when some project has `parallelSlots` > 1 are the launch facts probed and
// the workspace resources composed and attached (once, at boot). Otherwise no probe runs, nothing is composed, and
// every capability fact is false: one canonical slot per project, today's path.
import type { NeoConfig } from '../config';
import type { Ledger } from './ledger';
import type { Registry } from './registry';
import type { ParallelCfg } from './parallel-cfg';
import { DEFAULT_LANES_CFG } from './lanes';
import { readParallelCfg } from './parallel-cfg';
import { createQueueMainWorkspace } from './queue-main-workspace';
import { recoverMainWorkspaces } from './main-workspace';
import { NO_LAUNCH_FACTS, type LaunchProbes } from './launch-probes';
import type { ComposedMainWorkspace } from './main-workspace-compose';
import { registerDefaultProject } from './default-project';
import { restoreSessions } from './reload';

/** The W8 producers; each is called at most once, and only when some project has more than one slot. */
export interface LaunchW8 {
  probes(cfg: ParallelCfg): Pick<LaunchProbes,'facts'>;
  compose(cfg: ParallelCfg): ComposedMainWorkspace | undefined;
}
export const wantsParallelMain=(slots:Record<string,number>|undefined):boolean=>Object.values(slots??{}).some(n=>n>1);

export function bootLaunchAdmission(deps:{ledger:Ledger;registry:Registry;cfg:Pick<NeoConfig,'parallel'|'parallelSlots'|'companyFolder'|'providers'|'lanes'>;now?:()=>number;w8?:LaunchW8}) {
  const {ledger,registry,cfg}=deps;
  const parallelCfg=cfg.parallel??readParallelCfg(undefined,()=>{});
  const parallel=!!deps.w8&&wantsParallelMain(cfg.parallelSlots);
  const probes=parallel?deps.w8!.probes(parallelCfg):undefined;
  const inputs={ledger,registry,cfg:parallelCfg,now:deps.now??Date.now,
    facts:(todo:import('./ledger').TodoRow)=>({project:todo.project,projectFolder:todo.folder,configuredSlots:cfg.parallelSlots?.[todo.project]??1,
      hostCap:(cfg.lanes??DEFAULT_LANES_CFG).maxDispatchesHost,provider:cfg.providers.ownWork,
      // Cached, fail-closed probes (launch-probes.ts); all false when W8 is not wanted.
      ...(probes?probes.facts(todo.project,todo.folder):NO_LAUNCH_FACTS)})};
  const admission=createQueueMainWorkspace(inputs);
  const composed=parallel?deps.w8!.compose(parallelCfg):undefined;
  if(composed)admission.attachWorkspace(composed.deps);
  const recover=admission.recoverFinalizations;
  /** Boot only, after `recover`: settle or quarantine workspace rows a lost process left (no container is started). */
  const recoverWorkspaces=async()=>{if(composed)await recoverMainWorkspaces(composed.deps);};
  registerDefaultProject(registry,ledger,cfg.companyFolder,deps.now??Date.now);
  const restored=restoreSessions(registry,ledger,deps.now??Date.now);
  return {admission,restored,recover,recoverWorkspaces,composed};
}
