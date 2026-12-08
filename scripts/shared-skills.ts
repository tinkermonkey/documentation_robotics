/**
 * The skills DR ships to every agent client, written once (run by scripts/build-shared-skills.ts).
 *
 * The sources live in integrations/shared/skills/<skill>/SKILL.md. Each is copied, with a
 * generated-file header, into the Claude Code integration (integrations/claude_code/skills/) and the
 * GitHub Copilot integration (integrations/github_copilot/skills/), so the workflow is the same text
 * wherever an agent reads it. The skills name the dr tools bare; an agent finds its client's prefix
 * from the tool list.
 *
 * Copies are written with LF line endings and compared after converting to LF.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

/** The integrations a shared skill is copied into, by folder under integrations/. */
export const SHARED_SKILL_TARGETS = ["claude_code", "github_copilot"] as const;

const toLf = (text: string) => text.replace(/\r\n?/g, "\n");

/** Names of the shared skills (folders holding a SKILL.md). */
export function sharedSkillNames(root: string): string[] {
  const dir = join(root, "integrations/shared/skills");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => existsSync(join(dir, name, "SKILL.md"))).sort();
}

/** The copy of a shared skill: its source with a generated-file note under the frontmatter. */
export function toSharedSkillCopy(source: string, name: string): string {
  const text = toLf(source);
  const match = /^---\n[\s\S]*?\n---\n/.exec(text);
  if (!match) throw new Error(`integrations/shared/skills/${name}/SKILL.md: no frontmatter`);
  const note = `<!-- Generated from integrations/shared/skills/${name}/SKILL.md by scripts/build-shared-skills.ts. Edit the source, then run npm run build:shared-skills. -->\n`;
  return `${match[0]}\n${note}${text.slice(match[0].length)}`;
}

function copyPath(root: string, target: string, name: string) {
  return join(root, "integrations", target, "skills", name, "SKILL.md");
}

/** Writes every copy. Returns the paths written. */
export function writeSharedSkills(root: string): string[] {
  const written: string[] = [];
  for (const name of sharedSkillNames(root)) {
    const copy = toSharedSkillCopy(readFileSync(join(root, "integrations/shared/skills", name, "SKILL.md"), "utf8"), name);
    for (const target of SHARED_SKILL_TARGETS) {
      const out = copyPath(root, target, name);
      mkdirSync(join(out, ".."), { recursive: true });
      writeFileSync(out, copy);
      written.push(out);
    }
  }
  return written;
}

/** What has drifted: copies that are missing or differ from their sources. */
export function checkSharedSkills(root: string): string[] {
  const problems: string[] = [];
  for (const name of sharedSkillNames(root)) {
    const expected = toSharedSkillCopy(readFileSync(join(root, "integrations/shared/skills", name, "SKILL.md"), "utf8"), name);
    for (const target of SHARED_SKILL_TARGETS) {
      const out = copyPath(root, target, name);
      if (!existsSync(out)) problems.push(`${relative(root, out)} is missing`);
      else if (toLf(readFileSync(out, "utf8")) !== expected) {
        problems.push(`${relative(root, out)} differs from integrations/shared/skills/${name}/SKILL.md`);
      }
    }
  }
  return problems;
}
