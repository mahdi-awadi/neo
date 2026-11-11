// Worker skill sets (ADR-0112). A configured `workers.<path>.skills` list is a context filter: the
// SDK hides every unlisted skill from the model's listing. A project's own `.claude/skills/` are part
// of that project's definition, so a list never hides them — they are added at launch from the
// worker's folder. `"all"`, an absent value and an empty list (skills off) pass through unchanged.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function withProjectSkills<T extends string[] | "all" | undefined>(skills: T, cwd: string): T {
  if (!Array.isArray(skills) || skills.length === 0) return skills;
  const local: string[] = [];
  try {
    for (const name of readdirSync(join(cwd, ".claude", "skills")).sort()) {
      try {
        if (statSync(join(cwd, ".claude", "skills", name)).isDirectory()) local.push(name);
      } catch { /* a dangling link is not a skill */ }
    }
  } catch { /* no project skills folder */ }
  return [...new Set([...skills, ...local])] as T;
}
