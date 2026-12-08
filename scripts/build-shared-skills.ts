/**
 * Writes or checks the copies of the shared skills in each integration (see shared-skills.ts).
 *
 * Usage: npm run build:shared-skills   (write the copies)
 *        npm run check:shared-skills   (exit 1 when a copy has drifted)
 */
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSharedSkills, sharedSkillNames, writeSharedSkills } from "./shared-skills.ts";

const args = process.argv.slice(2);
const rootIndex = args.indexOf("--root");
const root =
  rootIndex === -1 ? join(dirname(fileURLToPath(import.meta.url)), "..") : resolve(args[rootIndex + 1] ?? ".");
const check = args.includes("--check");

if (!check) {
  for (const path of writeSharedSkills(root)) console.log(`wrote ${relative(root, path)}`);
}
const problems = checkSharedSkills(root);
if (problems.length > 0) {
  for (const problem of problems) console.error(`✗ ${problem}`);
  console.error("Run npm run build:shared-skills and commit the result.");
  process.exit(1);
}
if (check) console.log(`✓ shared skill copies match their sources (${sharedSkillNames(root).join(", ")})`);
