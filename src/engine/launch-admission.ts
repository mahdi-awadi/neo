// Early daemon launch authority. Ordinary canonical/host work needs no private resource producer.
import type { NeoConfig } from '../config';
import type { Ledger } from './ledger';
import type { Registry } from './registry';
import { DEFAULT_LANES_CFG } from './lanes';
import { readParallelCfg } from './parallel-cfg';
import { createQueueMainWorkspace } from './queue-main-workspace';
import { registerDefaultProject } from './default-project';
import { restoreSessions } from './reload';

export function bootLaunchAdmission(deps:{ledger:Ledger;registry:Registry;cfg:Pick<NeoConfig,'parallel'|'parallelSlots'|'companyFolder'|'providers'|'lanes'>;now?:()=>number}) {
  const {ledger,registry,cfg}=deps;
  const inputs={ledger,registry,cfg:cfg.parallel??readParallelCfg(undefined,()=>{}),now:deps.now??Date.now,
    facts:(todo:import('./ledger').TodoRow)=>({project:todo.project,projectFolder:todo.folder,configuredSlots:cfg.parallelSlots?.[todo.project]??1,
      hostCap:(cfg.lanes??DEFAULT_LANES_CFG).maxDispatchesHost,provider:cfg.providers.ownWork,
      // These are explicitly unavailable until the real resource producer is composed. No source,
      // Docker, scanner, hook or image probe is run by early admission.
      gitAvailable:false,sealedProfileAvailable:false,localExecutorAvailable:false,checkImageLocal:false,
      dockerAvailable:false,frozenChecksAvailable:false})};
  const admission=createQueueMainWorkspace(inputs);
  const recover=admission.recoverFinalizations;
  registerDefaultProject(registry,ledger,cfg.companyFolder,deps.now??Date.now);
  const restored=restoreSessions(registry,ledger,deps.now??Date.now);
  return {admission,restored,recover};
}
