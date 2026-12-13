/**
 * classify-eval's corpus registry and fetch step (scripts/classify-eval/lib/corpora.ts, corpora.ts):
 * each corpus's role from its meta.json, the clone folder, the fetch plan, and a real clone of a
 * local repository (no network).
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CORPORA } from "../../../scripts/classify-eval/lib/bands.js";
import {
  cloneRoot,
  corporaWithRole,
  corpusRole,
  loadCorpora,
  planFetch,
  type CorpusRecord
} from "../../../scripts/classify-eval/lib/corpora.js";
import { HELD_OUT_CORPORA } from "../../../scripts/classify-eval/lib/trainset.js";
import {
  cloneAt,
  fetchCorpora,
  inspectClone,
  remoteUrl
} from "../../../scripts/classify-eval/corpora.js";

describe("corpusRole", () => {
  it("reads held_out and seen", () => {
    expect(corpusRole({ corpus: "a", held_out: true })).toBe("held-out");
    expect(corpusRole({ corpus: "a", held_out: false, seen: true })).toBe(
      "seen"
    );
    expect(corpusRole({ corpus: "a" })).toBe("in-sample");
  });

  it("refuses a corpus that is both", () => {
    expect(() =>
      corpusRole({ corpus: "a", held_out: true, seen: true })
    ).toThrow(/both held_out and seen/);
  });
});

describe("the committed corpora", () => {
  it("hold the roles decided on 2026-12-13 (#1899)", () => {
    expect(corporaWithRole("held-out")).toEqual([
      "jaeger-ui",
      "miniflux",
      "umami"
    ]);
    expect(corporaWithRole("seen")).toEqual(["viewer", "eshop"]);
    expect(corporaWithRole("in-sample")).toEqual([
      "dr-cli",
      "fastapi",
      "petclinic"
    ]);
  });

  it("agree with the lists other scripts keep", () => {
    expect(corporaWithRole("in-sample")).toEqual([...CORPORA]);
    // never trained on: the held-out and the seen corpora
    expect(
      [...corporaWithRole("held-out"), ...corporaWithRole("seen")].sort()
    ).toEqual([...HELD_OUT_CORPORA].sort());
  });

  it("give every held-out corpus a repository and a full commit to clone", () => {
    for (const c of loadCorpora().filter((r) => r.role === "held-out")) {
      expect(c.sourceRepository).toMatch(/^[\w.-]+\/[\w.-]+$/);
      expect(c.sourceCommit).toMatch(/^[0-9a-f]{40}$/);
    }
  });
});

describe("cloneRoot", () => {
  it("takes the flag, then DR_EVAL_CORPUS_DIR, then ~/workspace/eval-corpus", () => {
    expect(cloneRoot("/x/y", { DR_EVAL_CORPUS_DIR: "/z" }, "/home/u")).toBe(
      "/x/y"
    );
    expect(cloneRoot(undefined, { DR_EVAL_CORPUS_DIR: "/z" }, "/home/u")).toBe(
      "/z"
    );
    expect(cloneRoot(undefined, {}, "/home/u")).toBe(
      "/home/u/workspace/eval-corpus"
    );
  });
});

describe("remoteUrl", () => {
  it("clones from GitHub unless DR_EVAL_CLONE_BASE says otherwise", () => {
    expect(remoteUrl("o/r", {})).toBe("https://github.com/o/r.git");
    expect(remoteUrl("o/r", { DR_EVAL_CLONE_BASE: "/tmp/repos/" })).toBe(
      "/tmp/repos/o/r"
    );
  });
});

describe("planFetch", () => {
  const sha = "a".repeat(40);
  const records: CorpusRecord[] = [
    { corpus: "new", role: "held-out", sourceRepository: "o/new", sourceCommit: sha },
    { corpus: "done", role: "held-out", sourceRepository: "o/done", sourceCommit: sha },
    { corpus: "other", role: "seen", sourceRepository: "o/other", sourceCommit: sha },
    { corpus: "half", role: "held-out", sourceRepository: "o/half", sourceCommit: sha },
    { corpus: "local", role: "in-sample" }
  ];
  const states: Record<string, { exists: boolean; head: string | null }> = {
    "/c/new": { exists: false, head: null },
    "/c/done": { exists: true, head: sha },
    "/c/other": { exists: true, head: "b".repeat(40) },
    "/c/half": { exists: true, head: null }
  };

  it("clones only what is missing and leaves everything else alone", () => {
    const plan = planFetch(records, "/c", (d) => states[d]);
    expect(plan.map((s) => [s.corpus, s.action])).toEqual([
      ["new", "clone"],
      ["done", "present"],
      ["other", "left-alone"],
      ["half", "left-alone"],
      ["local", "no-source"]
    ]);
    expect(plan[0]).toMatchObject({
      dir: "/c/new",
      repository: "o/new",
      commit: sha
    });
  });
});

function git(args: string[], cwd: string): string {
  const r = spawnSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" }
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function writeCorpora(data: string, metas: Record<string, object>): void {
  for (const [corpus, meta] of Object.entries(metas)) {
    mkdirSync(path.join(data, corpus), { recursive: true });
    writeFileSync(path.join(data, corpus, "meta.json"), JSON.stringify(meta));
  }
}

describe("fetchCorpora", () => {
  it("clones at the commit, then finds it present, and never touches a folder that differs", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "classify-eval-corpora-"));
    try {
    // a source repository with two commits; the corpus is pinned to the first
    const repo = path.join(tmp, "repos", "o", "r");
    mkdirSync(repo, { recursive: true });
    git(["init", "--quiet"], repo);
    writeFileSync(path.join(repo, "a.txt"), "one\n");
    git(["add", "."], repo);
    git(["commit", "--quiet", "-m", "one"], repo);
    const first = git(["rev-parse", "HEAD"], repo);
    writeFileSync(path.join(repo, "b.txt"), "two\n");
    git(["add", "."], repo);
    git(["commit", "--quiet", "-m", "two"], repo);
    git(["config", "uploadpack.allowAnySHA1InWant", "true"], repo);

    const data = path.join(tmp, "data");
    writeCorpora(data, {
      pinned: { held_out: true, source_repository: "o/r", source_commit: first },
      kept: { held_out: true, source_repository: "o/r", source_commit: first },
      fitted: { held_out: false, seen: false }
    });
    const root = path.join(tmp, "clones");
    mkdirSync(path.join(root, "kept"), { recursive: true });
    writeFileSync(path.join(root, "kept", "mine.txt"), "keep me\n");

    const env = { DR_EVAL_CLONE_BASE: path.join(tmp, "repos") };
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    expect(fetchCorpora({ dir: root, dataDir: data, env, log })).toBe(true);
    expect(inspectClone(path.join(root, "pinned")).head).toBe(first);
    expect(readdirSync(path.join(root, "pinned")).sort()).toEqual([
      ".git",
      "a.txt"
    ]);
    expect(readdirSync(path.join(root, "kept"))).toEqual(["mine.txt"]);
    expect(lines.join("\n")).toMatch(/kept \(held-out\): left-alone/);

    lines.length = 0;
    expect(fetchCorpora({ dir: root, dataDir: data, env, log })).toBe(true);
    expect(lines.join("\n")).toMatch(/pinned \(held-out\): present/);

    expect(() =>
      fetchCorpora({ corpora: ["nope"], dir: root, dataDir: data, env, log })
    ).toThrow(/no data\/<corpus>\/meta.json for nope/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports a failed fetch and leaves the unfinished clone where it is", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "classify-eval-corpora-"));
    try {
      const data = path.join(tmp, "data");
      writeCorpora(data, {
        gone: {
          held_out: true,
          source_repository: "o/missing",
          source_commit: "c".repeat(40)
        }
      });
      const root = path.join(tmp, "clones");
      const lines: string[] = [];
      const env = { DR_EVAL_CLONE_BASE: path.join(tmp, "repos") };
      expect(
        fetchCorpora({ dir: root, dataDir: data, env, log: (l) => lines.push(l) })
      ).toBe(false);
      expect(readdirSync(path.join(root, "gone"))).toContain(".git");
      expect(lines.join("\n")).toMatch(/git fetch failed/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("cloneAt", () => {
  it("leaves a folder another session made first as it is", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "classify-eval-corpora-"));
    try {
      const dir = path.join(tmp, "taken");
      mkdirSync(dir);
      writeFileSync(path.join(dir, "theirs.txt"), "theirs\n");
      const r = cloneAt(
        {
          corpus: "taken",
          role: "held-out",
          action: "clone",
          dir,
          repository: "o/r",
          commit: "d".repeat(40),
          detail: "missing"
        },
        { DR_EVAL_CLONE_BASE: path.join(tmp, "repos") }
      );
      expect(r.ok).toBe(true);
      expect(r.detail).toMatch(/another session/);
      expect(readdirSync(dir)).toEqual(["theirs.txt"]);
      expect(readFileSync(path.join(dir, "theirs.txt"), "utf8")).toBe("theirs\n");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
