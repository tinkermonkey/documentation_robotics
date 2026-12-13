/**
 * Setting up an experiment: a checkout of its commit outside the repository, with the CLI installed and
 * built and its classify-eval installed. This is the seam a whole-corpus run uses: `setUpCheckout` returns
 * the checkout's `dr` entry point (`node <dr> ...`) and its harness directory, and is idempotent (a
 * checkout already set up at that commit is reused).
 *
 * The checkout's `classify-eval/data` is replaced by a symlink to this repository's own data directory.
 * That is how an experiment's own `classify.ts`, whatever commit it is from, reads the main repository's
 * cards and gold and writes its predictions into the main repository's data, with no change to the
 * experiment's code and no copy of the dataset that could drift. The runner fingerprints cards, facts and
 * gold before and after a run, so an experiment can't change what it is scored against unnoticed.
 *
 * Nothing here changes the CLI itself.
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { run, CommandError } from "./exec.js";
import type { RecordedCheckout } from "./experiment-registry.js";
import type { ExperimentSource } from "./experiment-source.js";

export type ExperimentCheckout = RecordedCheckout & { commit: string };

const MARKER = ".dr-experiment.json";

/**
 * What names a checkout: its commit and the data directory it is linked to. Two worktrees of this repository
 * have different data directories, and a checkout's `data` link can point at one only, so each gets its own
 * (a shared one would send one worktree's predictions into the other's data).
 */
function checkoutName(commit: string, mainData: string): string {
  return `${commit.slice(0, 12)}-${createHash("sha256").update(path.resolve(mainData)).digest("hex").slice(0, 6)}`;
}

/** The checkout's directory: one per commit and data directory, shared by every configuration of them. */
export function checkoutDirFor(experimentsRoot: string, commit: string, mainData: string): string {
  return path.join(experimentsRoot, "checkouts", checkoutName(commit, mainData));
}

export function setupLogPath(experimentsRoot: string, commit: string, mainData: string): string {
  return path.join(experimentsRoot, "logs", `${checkoutName(commit, mainData)}.setup.log`);
}

/** The pieces of a checkout dir, as the CLI lays them out. */
export function layoutOf(dir: string): { cliDir: string; harnessDir: string; dr: string } {
  const cliDir = path.join(dir, "cli");
  return { cliDir, harnessDir: path.join(cliDir, "scripts", "classify-eval"), dr: path.join(cliDir, "dist", "cli.js") };
}

/** Point the checkout's classify-eval `data` at `mainData`. Refuses a checkout outside `experimentsRoot`: never touches a repository. */
export function linkData(checkoutDir: string, mainData: string, experimentsRoot: string): void {
  const dir = path.resolve(checkoutDir);
  if (!dir.startsWith(path.resolve(experimentsRoot) + path.sep)) throw new Error(`refusing to relink data in ${dir}: not under ${experimentsRoot}`);
  const link = path.join(layoutOf(dir).harnessDir, "data");
  if (existsSync(link) || isSymlink(link)) {
    if (isSymlink(link) && path.resolve(path.dirname(link), readlinkSync(link)) === path.resolve(mainData)) return;
    rmSync(link, { recursive: true, force: true });
  }
  symlinkSync(path.resolve(mainData), link, "dir");
}

function isSymlink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The marker of a finished setup, or null when the checkout isn't set up (or is half set up). */
export function readMarker(dir: string, commit: string): ExperimentCheckout | null {
  const file = path.join(dir, MARKER);
  if (!existsSync(file)) return null;
  let m: ExperimentCheckout;
  try {
    m = JSON.parse(readFileSync(file, "utf8")) as ExperimentCheckout;
  } catch {
    return null; // a marker cut short by a crash: the checkout is half set up, and set-up starts it again
  }
  return m.commit === commit && existsSync(m.dr) ? m : null;
}

/**
 * The flags a run passes to a checkout's `classify.ts` that it doesn't read. `parseFlags` ignores a flag a
 * script doesn't know, so a commit from before `--tag` or `--max-usd` would run uncapped and untagged, its
 * spend unrecorded: the runner refuses it instead.
 */
export function unsupportedFlags(harnessDir: string, flags: string[]): string[] {
  const source = readFileSync(path.join(harnessDir, "classify.ts"), "utf8");
  // a flag is read as flagStr(flags, "name"), flags["name"] or flags.name
  return flags.filter((f) => !source.includes(`"${f}"`) && !(/^[A-Za-z_]\w*$/.test(f) && source.includes(`flags.${f}`)));
}

export interface SetUpOptions {
  experimentsRoot: string;
  /** This repository's classify-eval data directory: the dataset every experiment is scored against. */
  mainData: string;
  /** Environment for the installs and builds (the caller's). */
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

/**
 * Make (or reuse) the checkout of `source.commit`: fetch the commit, `npm ci` and `npm run build` in `cli/`,
 * `bun install` in its classify-eval, and link its data to the main repository's. Output of the installs
 * and the build goes to a log under the experiments folder, named when one fails.
 */
export function setUpCheckout(source: ExperimentSource, options: SetUpOptions): ExperimentCheckout {
  const log = options.log ?? (() => {});
  const root = path.resolve(options.experimentsRoot);
  const dir = checkoutDirFor(root, source.commit, options.mainData);
  const reuse = readMarker(dir, source.commit);
  if (reuse) {
    log(`checkout ${dir} is already set up at ${source.commit.slice(0, 7)}`);
    linkData(dir, options.mainData, root);
    return reuse;
  }
  // one set-up of a checkout at a time: a second one would discard the first's half-built checkout under it
  const lock = `${dir}.lock`;
  mkdirSync(path.dirname(lock), { recursive: true });
  try {
    mkdirSync(lock);
  } catch {
    throw new Error(`another set-up of ${source.commit.slice(0, 7)} is running (or died): ${lock} exists; remove it if no set-up is running`);
  }
  try {
    return setUp(source, options, root, dir);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function setUp(source: ExperimentSource, options: SetUpOptions, root: string, dir: string): ExperimentCheckout {
  const log = options.log ?? (() => {});
  // a half set-up checkout is discarded: it was made by an earlier run of this very function, under the experiments folder
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const logFile = setupLogPath(root, source.commit, options.mainData);
  mkdirSync(path.dirname(logFile), { recursive: true });
  writeFileSync(logFile, `# set-up of ${source.commit} from ${source.location}${source.ref ? ` (${source.ref})` : ""}\n`);
  const fd = openSync(logFile, "a");
  const step = (what: string, cmd: string, args: string[], cwd: string) => {
    log(`${what} ...`);
    appendFileSync(logFile, `\n$ ${cmd} ${args.join(" ")}   (${cwd})\n`);
    try {
      run(cmd, args, { cwd, env: options.env, stdio: ["ignore", fd, fd] });
    } catch (e) {
      throw new Error(`${what} failed: ${e instanceof CommandError ? e.message : String(e)}; see ${logFile}`);
    }
  };
  try {
    step("creating the checkout", "git", ["init", "--quiet", dir], root);
    step("fetching the commit", "git", ["fetch", "--quiet", "--depth", "1", source.location, source.commit], dir);
    step("checking out the commit", "git", ["checkout", "--quiet", "--detach", "FETCH_HEAD"], dir);
    const { cliDir, harnessDir, dr } = layoutOf(dir);
    if (!existsSync(path.join(harnessDir, "classify.ts"))) throw new Error(`${source.commit.slice(0, 7)} has no cli/scripts/classify-eval/classify.ts: it predates the harness, or isn't the CLI repository`);
    step("installing the CLI", "npm", [existsSync(path.join(cliDir, "package-lock.json")) ? "ci" : "install", "--no-audit", "--no-fund"], cliDir);
    step("building the CLI", "npm", ["run", "build"], cliDir);
    step("installing classify-eval", "bun", ["install"], harnessDir);
    if (!existsSync(dr)) throw new Error(`the build left no ${path.relative(dir, dr)}; see ${logFile}`);
    const cliVersion = (JSON.parse(readFileSync(path.join(cliDir, "package.json"), "utf8")) as { version?: string }).version ?? "unknown";
    linkData(dir, options.mainData, root);
    const checkout: ExperimentCheckout = { dir, cliDir, harnessDir, dr, cliVersion, builtAt: new Date().toISOString(), commit: source.commit };
    writeFileSync(path.join(dir, MARKER), JSON.stringify(checkout, null, 2) + "\n");
    return checkout;
  } finally {
    closeSync(fd);
  }
}
