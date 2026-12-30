// The read-only ssh exemption of the upgrade guard: only a command that provably reads on the server is
// not a `prod` hit. Fail closed. Uses the real `walkBash` and the real default secret rules.
import { expect, test } from "bun:test";
import { walkBash, type BashSegment } from "../src/engine/bash-walk";
import { compileSizeRules, DEFAULT_SIZES_CFG, riskRulesHit } from "../src/engine/order-size";
import { DEFAULT_PLAN_PATHS } from "../src/engine/plans";
import { readOnlySsh } from "../src/engine/ssh-read";

const rules = compileSizeRules(DEFAULT_SIZES_CFG, "p", DEFAULT_PLAN_PATHS);
const isSecret = (w: string) => riskRulesHit([w], rules, ["secrets"]).length > 0;

/** True when the command has an ssh segment and every one of them is read-only. */
function reads(command: string): boolean {
  const found: BashSegment[] = [];
  walkBash(command, "/tmp", (seg) => {
    if (seg.words[0] === "ssh") found.push(seg);
    return undefined;
  });
  return found.length > 0 && found.every((s) => readOnlySsh(s, isSecret));
}

const READ_ONLY = [
  `ssh h "docker logs x 2>&1 | tail -50"`,
  `ssh -i k -o BatchMode=yes h 'cd /srv && docker compose ps'`,
  `ssh root@10.0.0.1 journalctl -u neo -n 100 --no-pager`,
  `ssh h "docker ps --format '{{.Names}}'"`,
  `ssh h "df -h; free -m; uptime"`,
  `ssh -qT -i ~/.ssh/key -p 22 -l root h uptime`,
  `ssh -ik -p22 -oConnectTimeout=5 h ls`,
  `ssh h ls 2>&1 | head`,
  `ssh h "ls /x 2>/dev/null; cat /y >/dev/null"`,
  `ssh h grep -n error /var/log/app.log`,
  `ssh h ps aux`,
  `ssh h docker top web -ef`,
  `ssh h docker-compose -f /srv/c.yml -p app logs --tail=10 api`,
  `ssh h docker compose --project-directory=/srv ps`,
  `ssh h systemctl status neo`,
  `ssh h journalctl --since=today --unit neo`,
  `ssh h cat /app/.env.example`,
  `ssh h sudo -n docker logs x`,
  `ssh h "sudo journalctl -u a -n 50 | cut -c1-200"`,
  `ssh h "sudo cat /var/log/a | tr a b | paste -s"`,
  `ssh h pgrep -af neo`,
  `ssh h hostname`,
  `ssh h hostname -f -s -I -i -d`,
];

const STAYS_BIG = [
  `ssh h`,
  `ssh h grep "a;rm x" f`,
  `ssh h "ls\nrm x"`,
  `ssh h "ls & rm x"`,
  `ssh h "ls\rrm x"`,
  `ssh h "ls;"`,
  `ssh h "cat a > b"`,
  `ssh h "cat a >> /dev/null"`,
  `ssh h "cat a >/dev/nullx"`,
  `ssh h "ls &>/dev/null"`,
  `ssh h ls > out.txt`,
  `ssh h "$CMD"`,
  `ssh h 'echo $(rm x)'`,
  `ssh h 'echo \`rm x\`'`,
  `ssh h bash -s < f`,
  `ssh h cat <<EOF\nrm x\nEOF`,
  `echo x | ssh h cat`,
  `echo x | xargs ssh h cat`,
  `ssh h sudo systemctl restart x`,
  `ssh h systemctl restart x`,
  `ssh h cat x; ssh h rm x`,
  `ssh h journalctl --vacuum-time=1d`,
  `ssh h journalctl --vac=1M`,
  `ssh h journalctl --rotate`,
  `ssh -o ProxyCommand=sh h ls`,
  `ssh -oProxyCommand=sh h ls`,
  `ssh -L 1:a:2 h ls`,
  `ssh -F cfg h ls`,
  `ssh h -o ProxyCommand=sh ls`,
  `ssh -i "$(ssh h rm x)" h ls`,
  `ssh -p abc h ls`,
  `ssh -i`,
  `ssh -i k* h ls`,
  `ssh -i a\\ h rm x`,
  `FOO=1 ssh h ls`,
  `ssh h /bin/cat x`,
  `ssh h cat /app/.env`,
  `ssh h cat /app/secrets/x`,
  `ssh h "cd /app/secrets && cat x"`,
  `ssh h 'cat /app/.e*'`,
  `ssh h cat /app/.e""nv`,
  `ssh h grep -f/app/.env x`,
  `ssh h grep -f.env x`,
  `ssh h head --lines=1 --x=/app/.env`,
  `ssh h cat /etc/shadow`,
  `ssh h cat /proc/1/environ`,
  `ssh h "cd /proc && cat 1/environ"`,
  `ssh h "cd / && cat proc/1/environ"`,
  `ssh h "cd /root/.ssh && cat known_hosts"`,
  `ssh h cat /root/.aws/config`,
  `ssh h cat .pgpass`,
  `ssh h cat /root/.my.cnf`,
  `ssh h grep -r KEY /app`,
  `ssh h grep -Ri KEY /app`,
  `ssh h grep -d recurse KEY /app`,
  `ssh h grep --recursive KEY /app`,
  `ssh h grep --di=recurse KEY /app`,
  `ssh h grep --dereference-recursive KEY /app`,
  `ssh h ps auxe`,
  `ssh h docker top web auxe`,
  `ssh h docker compose config`,
  `ssh h docker inspect x`,
  `ssh h docker exec x cat y`,
  `ssh h docker -H tcp://x ps`,
  `ssh h docker compose --env-file x ps`,
  `ssh h "r''m -rf /x"`,
  `ssh h "cat x | sh"`,
  `ssh h "ls |& cat"`,
  `ssh h sudo`,
  `ssh h sudo -n`,
  `ssh h sudo sudo ls`,
  `ssh h sudo -n sudo ls`,
  `ssh h sudo -u u cat f`,
  `ssh h sudo -E cat f`,
  `ssh h sudo -n -E cat f`,
  `ssh h sudo -s`,
  `ssh h sudo bash`,
  `ssh h sudo systemctl restart x`,
  `ssh h sudo cat /etc/shadow`,
  `ssh h sudo -n cat /app/.env`,
  `ssh h hostname evil`,
  `ssh h hostname -F /tmp/n`,
  `ssh h hostname --file=/tmp/n`,
  `ssh h sort f`,
  `ssh h uniq a b`,
  `ssh h date -s now`,
  `ssh h tee f`,
  `ssh h awk 1 f`,
  `ssh h sed -n 1p f`,
  `ssh h find /x`,
];

test.each(READ_ONLY)("read-only: %s", (c) => expect(reads(c)).toBe(true));
test.each(STAYS_BIG)("stays big: %s", (c) => expect(reads(c)).toBe(false));

test("scp, sftp, rsync are never read-only", () => {
  for (const words of [["scp", "h:/a", "b"], ["sftp", "h"], ["rsync", "h:/a", "b"]]) {
    expect(readOnlySsh({ cwd: "/tmp", words, redirects: [], assigns: [] }, isSecret)).toBe(false);
  }
});
