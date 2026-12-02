import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "./index.js";

export type SkillFile = { id: string; name: string; description: string; path: string; content: string; autoinvoke?: boolean };

/** The skills under `dir`, one SKILL.md per folder, with the name and description from its frontmatter. */
export function readSkills(dir: string): SkillFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((id) => {
    const path = join(dir, id, "SKILL.md");
    if (!existsSync(path)) return [];
    const text = readFileSync(path, "utf8");
    const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
    const field = (key: string) => (m ? new RegExp(`^${key}:\\s*(.+)$`, "m").exec(m[1]!)?.[1]?.trim() : undefined);
    const hidden = field("disable-model-invocation") === "true";
    return [{ id, name: field("name") ?? id, description: field("description") ?? "", path, content: m ? text.slice(m[0].length) : text, ...(hidden && { autoinvoke: false }) }];
  });
}

/** The planning skills that end with the atree step, unless the plugin's `extend` option names others. */
export const EXTENDED = ["architect", "grilling"];

/**
 * The section the planning skills end with: once the design is settled, record it as atree pieces. Its steps are the
 * atree-plan skill's own, so there is one copy of them, with each heading one level deeper so they sit under this
 * section. Lines inside code fences are left as written.
 */
export function planningStep(atreePlan: string): string {
  let fenced = false;
  const steps = atreePlan
    .split("\n")
    .flatMap((line) => {
      if (/^\s*```/.test(line)) fenced = !fenced;
      if (fenced || !/^#+\s/.test(line)) return [line];
      if (/^#\s/.test(line)) return [];
      return [`#${line}`];
    })
    .join("\n")
    .trim();
  return [
    "## Then, if the plan splits into pieces: record it in atree",
    "Do this once the user has agreed the design. Skip it when the work fits one session.",
    "The pieces come from what was just settled: one piece per module or boundary of the chosen design, keeping the files each one owns. Do not ask the user to restate the plan. If `atree status` already shows a plan for this repo, add the new pieces to it instead of running `atree init`.",
    steps,
  ].join("\n\n");
}

/** The plugin's `extend` option: the skill ids to end with the atree step. Absent means EXTENDED; false or [] means none. */
export function extendedSkills(option: unknown): string[] {
  if (option === undefined) return EXTENDED;
  if (option === false) return [];
  return Array.isArray(option) ? option.filter((x): x is string => typeof x === "string") : EXTENDED;
}

/** How long to wait for the planning skills to load before extending whatever has loaded. */
const SKILLS_WAIT_MS = 10_000;

/**
 * Ends each of `ids` with `step`. Transforms replay in the order they were registered, and the skills from the user's
 * folders register after plugins set up, so this registers only once one of them is listed; a transform registered
 * during setup would run before they exist. The editor's `get` does not find them either, so they are found by `list`.
 */
export async function extendPlanning(ctx: Context, ids: string[], step: string): Promise<void> {
  const listed = async () => {
    const r = (await ctx.skill.list().catch(() => [])) as { id: string }[] | { data?: { id: string }[] };
    return (Array.isArray(r) ? r : (r.data ?? [])).map((x) => x.id);
  };
  for (const deadline = Date.now() + SKILLS_WAIT_MS; Date.now() < deadline; await new Promise((r) => setTimeout(r, 100))) {
    const now = await listed();
    if (ids.some((id) => now.includes(id))) break;
  }
  await ctx.skill.transform((editor) => {
    const present = new Set(editor.list().map((x) => x.id));
    for (const id of ids) {
      if (!present.has(id)) continue;
      editor.update(id, (skill) => {
        skill.content = `${skill.content.trimEnd()}\n\n${step}\n`;
      });
    }
  });
}
