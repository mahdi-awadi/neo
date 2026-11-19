#!/usr/bin/env bash
# Golden entry scan (plan v2 B.1, plan v3 wave 0 T11): try older done neo todos as golden entries.
# Moved from a session scratchpad on 19 Nov 2026. Read-only on git; it writes replay entries through tools/replay.ts.
# The list of todo ids to skip is from 19 Nov; update it before a new scan.
# Try older done neo todos: run window with 1-3 commits, no merges -> candidate finder -> golden add.
cd /home/neo
ids=$(bun -e 'import {Database} from "bun:sqlite"; const d=new Database("/home/neo/data/ledger.db",{readonly:true}); console.log(d.query("SELECT id FROM project_todos WHERE folder=\x27/home/neo\x27 AND status=\x27done\x27 AND started_at IS NOT NULL AND ended_at IS NOT NULL AND id NOT IN (1205,1211,1216,1254,1266,1282,1327,1331,1354,1404,1427,1436,1298) ORDER BY id DESC").all().map(r=>r.id).join(" "))')
added=0
for id in $ids; do
  [ $added -ge 10 ] && break
  read s e < <(bun -e "import {Database} from 'bun:sqlite'; const d=new Database('/home/neo/data/ledger.db',{readonly:true}); const r=d.query('SELECT started_at s,ended_at e FROM project_todos WHERE id=$id').get(); console.log(Math.floor(r.s/1000)+' '+Math.ceil(r.e/1000))")
  commits=$(git log --format=%h --since=@$s --until=@$e dev)
  n=$(echo "$commits" | grep -c .)
  [ "$n" -ge 1 ] && [ "$n" -le 3 ] || continue
  head=$(echo "$commits" | head -1); base=$(git rev-parse --short "$(echo "$commits" | tail -1)^")
  [ -z "$(git log --merges --format=%h $base..$head)" ] || continue
  f=$(timeout 300 bun --no-env-file tools/replay-candidates.ts --todo $id --range $base..$head 2>&1)
  echo "$f" | grep -q "#$id " || { echo "skip #$id: $(echo "$f" | head -1 | cut -c1-100)"; continue; }
  r=$(timeout 1500 bun --no-env-file tools/replay.ts golden add golden-v1 $id --range $base..$head 2>&1 | tail -1)
  echo "#$id ($n commits): $r"
  echo "$r" | grep -q '^added' && added=$((added+1))
done
echo "added $added more"
bun --no-env-file tools/replay.ts golden list golden-v1
