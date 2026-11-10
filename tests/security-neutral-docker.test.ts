import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const roots:string[]=[];
afterEach(()=>{for(const r of roots.splice(0))rmSync(r,{recursive:true,force:true});});
const lib=join(import.meta.dir,"../tools/security/lib.sh");
function setup(){const root=mkdtempSync(join(tmpdir(),"neo-docker-route-"));roots.push(root);const config=join(root,"config");mkdirSync(config,{mode:0o700});const bin=join(root,"bin");mkdirSync(bin);writeFileSync(join(bin,"docker"),'#!/bin/bash\nprintf "%s\\n" "$@" >> "$ROUTE_LOG"\n');chmodSync(join(bin,"docker"),0o700);return {root,config,env:{PATH:`${bin}:${process.env.PATH}`,ROUTE_LOG:join(root,"log"),NEO_SECURITY_DOCKER_HOST:"unix:///tmp/validated.sock",NEO_SECURITY_DOCKER_CONFIG:config,DOCKER_HOST:"tcp://ambient-prod:2376",DOCKER_CONTEXT:"production",DOCKER_CONFIG:"/ambient/auth"}};}
test("trusted engine routing selects explicit local host and owned empty config for every Docker command",()=>{
 const x=setup();const r=Bun.spawnSync(["bash","-c",'source "$1"; sec_have_docker; docker inspect scanner; docker run image; docker exec scanner true',"bash",lib],{env:x.env});expect(r.exitCode).toBe(0);
 const lines=readFileSync(join(x.root,"log"),"utf8").trim().split("\n");for(let i=0;i<lines.length;){expect(lines.slice(i,i+4)).toEqual(["--host","unix:///tmp/validated.sock","--config",x.config]);i+=4;const cmd=lines[i++];i+=cmd === "exec"?2:cmd === "info"?0:1;}
});
test("invalid or populated engine Docker authority refuses without ambient fallback",()=>{
 for(const bad of ["remote","populated","world"]){const x=setup();if(bad === "remote")x.env.NEO_SECURITY_DOCKER_HOST="tcp://prod:2376";if(bad === "populated")writeFileSync(join(x.config,"config.json"),"auth");if(bad === "world")chmodSync(x.config,0o755);const r=Bun.spawnSync(["bash","-c",'source "$1"; docker info',"bash",lib],{env:x.env});expect(r.exitCode).toBe(2);expect(()=>readFileSync(join(x.root,"log"))).toThrow();}
});
