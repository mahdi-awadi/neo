// W5 T6: the shell reader sees assignments, stdin, ssh, scp/rsync and export calls (spec §3.17, AC 5.4.2 reader half).
import { test, expect } from "bun:test";
import { walkBash, sshCall, copyCall, exportCall, type BashSegment } from "../src/engine/bash-walk";

const segs = (command: string): BashSegment[] => {
  const out: BashSegment[] = [];
  walkBash(command, "/p", (s) => {
    out.push(s);
    return undefined;
  });
  return out;
};
const first = (command: string): BashSegment => segs(command)[0]!;
const ssh = (command: string) => sshCall(first(command));
const cp = (command: string) => copyCall(first(command));
const ex = (command: string) => exportCall(first(command));

test("assigns: leading VAR=value words and env VAR=value, in order; words unchanged", () => {
  const a = first("A=1 B=2 cmd x");
  expect(a.assigns).toEqual([{ name: "A", value: "1" }, { name: "B", value: "2" }]);
  expect(a.words).toEqual(["cmd", "x"]);
  const b = first("env -u X C=3 cmd");
  expect(b.assigns).toEqual([{ name: "C", value: "3" }]);
  expect(b.words).toEqual(["cmd"]);
  expect(first("A=1 env B=2 cmd").assigns).toEqual([{ name: "A", value: "1" }, { name: "B", value: "2" }]);
  expect(first('A="x y" cmd').assigns).toEqual([{ name: "A", value: "x y" }]);
  expect(first("A= cmd").assigns).toEqual([{ name: "A", value: "" }]);
  expect(first("A=b=c cmd").assigns).toEqual([{ name: "A", value: "b=c" }]);
  expect(first("cmd A=1").assigns).toEqual([]);
});

test("stdin: pipe, redirect, here-doc, here-string; none otherwise", () => {
  const p = segs("a | b |& c || d && e");
  expect(p.map((s) => s.stdin)).toEqual([undefined, "pipe", "pipe", undefined, undefined]);
  expect(first("b < f").stdin).toBe("redirect");
  expect(first("b 0< f").stdin).toBe("redirect");
  expect(segs("b <<EOF\nx\nEOF\nc").map((s) => s.stdin)).toEqual(["redirect", undefined]);
  expect(first("b <<< s").stdin).toBe("redirect");
  expect(segs("a | b < f")[1]!.stdin).toBe("redirect");
  expect(first("b 'x < y' > f").stdin).toBeUndefined();
  expect(first("b <(c)").stdin).toBeUndefined();
  expect(segs("a |\n b").map((s) => s.stdin)).toEqual([undefined, "pipe"]);
});

test("sshCall: option forms", () => {
  expect(ssh("ssh h")).toEqual({ host: "h", jumps: [], remote: [] });
  expect(ssh("ssh u@h uptime")).toEqual({ user: "u", host: "h", jumps: [], remote: ["uptime"] });
  expect(ssh("/usr/bin/ssh -p 2222 u@h")).toMatchObject({ user: "u", host: "h", port: 2222 });
  expect(ssh("ssh -p2222 h")).toMatchObject({ port: 2222 });
  expect(ssh("ssh -l u h cmd")).toEqual({ user: "u", host: "h", jumps: [], remote: ["cmd"] });
  expect(ssh("ssh -o User=u -o Port=22 h")).toMatchObject({ user: "u", host: "h", port: 22 });
  expect(ssh("ssh -o 'user u' h")).toMatchObject({ user: "u" });
  expect(ssh("ssh -o ProxyJump=j1,u@j2:2200 h")).toMatchObject({ host: "h", jumps: ["j1", "u@j2:2200"] });
  expect(ssh("ssh -J a,b -J c h")).toMatchObject({ jumps: ["a", "b", "c"] });
  expect(ssh("ssh ssh://u@h:2200/")).toMatchObject({ user: "u", host: "h", port: 2200 });
  expect(ssh("ssh ssh://u@[2001:db8::1]:2200")).toMatchObject({ user: "u", host: "2001:db8::1", port: 2200 });
  expect(ssh("ssh u@2001:db8::1")).toMatchObject({ user: "u", host: "2001:db8::1" });
  expect(ssh("ssh -tt h")).toMatchObject({ host: "h", remote: [] });
  expect(ssh("ssh -vtp 2200 h")).toMatchObject({ host: "h", port: 2200 });
  expect(ssh("ssh -i k -F cfg -E log -L 1:2:3 -W a:1 h")).toMatchObject({ host: "h", remote: [] });
});

test("sshCall: -- , remote command, options after the host", () => {
  expect(ssh("ssh -- h cmd")).toMatchObject({ host: "h", remote: ["cmd"] });
  expect(ssh("ssh h -- -rm")).toMatchObject({ host: "h", remote: ["-rm"] });
  expect(ssh("ssh h -p 2200 cmd")).toMatchObject({ host: "h", port: 2200, remote: ["cmd"] });
  expect(ssh(`ssh h "cd /srv && docker compose up -d"`)).toMatchObject({ host: "h", remote: ["cd /srv && docker compose up -d"] });
  expect(ssh(`ssh h docker 'ps -a'`)).toMatchObject({ remote: ["docker", "ps -a"] });
  expect(ssh("ssh h cmd -p 1")).toMatchObject({ host: "h", remote: ["cmd", "-p", "1"] });
  expect(ssh("sudo ssh h x")).toMatchObject({ host: "h", remote: ["x"] });
  expect(ssh("A=1 ssh h")).toMatchObject({ host: "h" });
});

test("sshCall: not ssh is undefined; an unparsable ssh is host '' (never safe)", () => {
  expect(ssh("echo ssh h")).toBeUndefined();
  expect(ssh("sshd h")).toBeUndefined();
  expect(ssh("ssh")).toMatchObject({ host: "" });
  expect(ssh("ssh -p")).toMatchObject({ host: "" });
  expect(ssh("ssh -p abc h")).toMatchObject({ host: "" });
  expect(ssh("ssh -p 70000 h")).toMatchObject({ host: "" });
  expect(ssh("ssh u@")).toMatchObject({ host: "" });
  expect(ssh("ssh ssh://")).toMatchObject({ host: "" });
  expect(ssh("ssh -o")).toMatchObject({ host: "" });
});

test("copyCall: scp", () => {
  expect(cp("scp f h:/x")).toEqual({ tool: "scp", sources: ["f"], dest: "h:/x", remoteDest: true });
  expect(cp("scp h:/x .")).toEqual({ tool: "scp", sources: ["h:/x"], dest: ".", remoteDest: false });
  expect(cp("scp -P 2222 f u@[2001:db8::1]:/x")).toEqual({ tool: "scp", sources: ["f"], dest: "u@[2001:db8::1]:/x", remoteDest: true });
  expect(cp("scp -r -i k -o 'Port 1' a b h:/x")).toEqual({ tool: "scp", sources: ["a", "b"], dest: "h:/x", remoteDest: true });
  expect(cp("scp ./a:b /tmp/x")).toMatchObject({ remoteDest: false });
  expect(cp("scp f scp://u@h:2200/x")).toMatchObject({ remoteDest: true });
  expect(cp("scp -- f h:/x")).toMatchObject({ sources: ["f"], dest: "h:/x" });
  expect(cp("scp f h:/x 2>/dev/null")).toMatchObject({ sources: ["f"], dest: "h:/x" });
  expect(cp("scp f h:/x 2> err")).toMatchObject({ sources: ["f"], dest: "h:/x" });
  expect(cp("scp -S /bin/mysh f h:/x")).toMatchObject({ rsh: "/bin/mysh", dest: "h:/x" });
});

test("copyCall: rsync", () => {
  expect(cp(`rsync -e "ssh -i k" ./d h:/x`)).toEqual({ tool: "rsync", sources: ["./d"], dest: "h:/x", remoteDest: true, rsh: "ssh -i k" });
  expect(cp("rsync --rsh=ssh -a d u@h:/x")).toMatchObject({ rsh: "ssh", remoteDest: true });
  expect(cp("rsync --rsh 'ssh -p 1' -a d h:/x")).toMatchObject({ rsh: "ssh -p 1", sources: ["d"] });
  expect(cp("rsync -avze 'ssh -p 1' d h:/x")).toMatchObject({ rsh: "ssh -p 1", sources: ["d"], dest: "h:/x" });
  expect(cp("rsync -a --exclude node_modules d /srv/x")).toEqual({ tool: "rsync", sources: ["d"], dest: "/srv/x", remoteDest: false });
  expect(cp("rsync -a d rsync://h/mod/")).toMatchObject({ remoteDest: true });
  expect(cp("rsync -a d h::mod")).toMatchObject({ remoteDest: true });
  expect(cp("rsync -a h:/x /tmp/y")).toMatchObject({ sources: ["h:/x"], remoteDest: false });
});

test("copyCall: not copy is undefined; too few operands fail closed (remoteDest true, dest '')", () => {
  expect(cp("cp a b")).toBeUndefined();
  expect(cp("echo scp a b")).toBeUndefined();
  expect(cp("scp")).toEqual({ tool: "scp", sources: [], dest: "", remoteDest: true });
  expect(cp("scp -P")).toMatchObject({ dest: "", remoteDest: true });
});

test("exportCall", () => {
  expect(ex("export A=1 B")).toEqual({ kind: "export", names: ["A", "B"], values: { A: "1" } });
  expect(ex("unset NEO_ENV")).toEqual({ kind: "unset", names: ["NEO_ENV"], values: {} });
  expect(ex("declare -x NEO_ENV=y")).toEqual({ kind: "declare", names: ["NEO_ENV"], values: { NEO_ENV: "y" } });
  expect(ex("local NEO_ENV")).toEqual({ kind: "declare", names: ["NEO_ENV"], values: {} });
  expect(ex("typeset -g X=1")).toMatchObject({ kind: "declare" });
  expect(ex("readonly X=1")).toMatchObject({ kind: "declare", names: ["X"] });
  expect(ex('export A="x y" B=c=d')).toEqual({ kind: "export", names: ["A", "B"], values: { A: "x y", B: "c=d" } });
  expect(ex("export -p")).toEqual({ kind: "export", names: [], values: {} });
  expect(ex("unset -v A B")).toMatchObject({ names: ["A", "B"] });
  expect(ex("echo export A=1")).toBeUndefined();
  expect(ex("exports A=1")).toBeUndefined();
});

test("exportCall: hostile names are kept raw, never dropped; __proto__ is a plain key", () => {
  expect(ex("export $X=y")?.names).toEqual(["$X"]);
  expect(ex("export a[0]=y")?.names).toEqual(["a[0]"]);
  const r = ex("export __proto__=1")!;
  expect(r.names).toEqual(["__proto__"]);
  expect(Object.keys(r.values)).toEqual(["__proto__"]);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

test("nested sh -c code carries assigns, stdin and calls", () => {
  const all = segs(`bash -c 'NEO_ENV=prod ssh h x'`);
  const s = all.find((x) => x.words[0] === "ssh")!;
  expect(s.assigns).toEqual([{ name: "NEO_ENV", value: "prod" }]);
  expect(sshCall(s)).toMatchObject({ host: "h", remote: ["x"] });
});
