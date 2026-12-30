/**
 * The how-to-interpret block every verify output carries (#1565, the founding rule in CLAUDE.md):
 * what the evidence is, where each suggestion came from, that the verdict is the agent's, and how to
 * start. `codebase_extract` opens every run with the same kind of block (`interpret`); a verify output
 * that has none leaves the agent to read a count as a ruling. One block per tool family:
 *
 * - changeset_verify (compact, sections, full, and `against: {code: true}`; `dr changeset verify --json`)
 * - codebase_verify (and `dr analyzer verify --json`)
 *
 * A follow-up call (`sections`, or a later page) gets a short block: the first answer carried the whole
 * one, so it covers only the lists asked for (#2673, #2739).
 *
 * The blocks take the report structurally, so this file imports nothing from the verifiers.
 */

/** What an agent reads first in a verify output. */
export interface VerifyInterpret {
  /** Who judges: the agent. What the tool did and did not do. */
  rule: string;
  /** Where the lists and counts came from: what each is, how it was made, how sure it is. Only what the output has. */
  evidence: Array<{ what: string; from: string; count?: number }>;
  /** How to start judging, in order. */
  start: string[];
}

interface Counted {
  length: number;
}

/** A call that asks for some lists, or a later page, after one that carried the whole block. */
export interface FollowUp {
  /** The sections asked for; without them, a later page of every list. */
  sections?: readonly string[];
}

/** The last start step of a short block: where the rest of it is. */
const FIRST_ANSWER = "The answer without sections or offset says the rest of how to start.";

/** The evidence entries a follow-up's sections are about, by `what`; all of them when it names none that has one. */
function evidenceFor(evidence: VerifyInterpret["evidence"], wanted: ReadonlySet<string>): VerifyInterpret["evidence"] {
  const found = evidence.filter((e) => wanted.has(e.what));
  return found.length ? found : evidence;
}

/** The parts of a changeset_verify report the interpret block counts. */
export interface ChangesetVerifyInterpretInput {
  summary: {
    elements: { missing: number; divergent: number; unverifiable: number; unplanned: number; probable: number; matched: number };
    relationships: { missing: number; divergent: number; unverifiable: number; notFoundInBuild?: number; unplanned: number; probable: number; matched: number };
  };
  elements: {
    missing: Array<{ movedCandidates?: Counted; candidates?: Counted }>;
    deletionsToCheck?: Counted;
  };
  relationships: {
    testsToCheck?: Counted;
    suggestedToCheck?: Counted;
    callPathsToCheck?: Counted;
    deletionsToCheck?: Counted;
  };
  /** Set when the plan changes only descriptions (#2228). */
  descriptionOnly?: unknown;
}

/**
 * changeset_verify's block: two records compared, evidence listed, the build judged by the agent. `short`, for an
 * answer whose list entries need the room (#2923): each evidence row says where it came from in a clause.
 */
export function changesetVerifyInterpret(report: ChangesetVerifyInterpretInput, followUp?: FollowUp, short = false): VerifyInterpret {
  const from = (whole: string, clause: string) => (short ? clause : whole);
  const e = report.summary.elements;
  const r = report.summary.relationships;
  const moved = report.elements.missing.filter((m) => m.movedCandidates?.length).length;
  const evidence: VerifyInterpret["evidence"] = [
    {
      what: "matched / probable",
      from:
        from("a planned element pairs with a built one by id (exact), then by layer + type + name ignoring case and separators, then by a shared source file, though not on the file alone where the two name different symbols (probable, each with its reason); relationships pair through those element matches, and a depends-on or uses link the built side lacks matches when the source's own code calls the target (its reason says so). A pairing is a suggestion that the two are the same thing", "records pair by id, then name, then shared source file (probable), and by a call the code makes: a suggestion that they are the same thing"),
      count: e.matched + r.matched,
    },
    {
      what: "missing and divergent",
      from:
        from("planned and built records differ. A missing element was not looked for in the code: it may be there under another name, file or type. A missing link has an end the build doesn't have, or its reason names the code that was read and doesn't use the other end, with no calls leading there. A divergent item shows both values for you to choose between", "planned and built records differ; a missing element was not looked for in the code"),
      count: e.missing + r.missing + e.divergent + r.divergent,
    },
  ];
  if (moved) {
    evidence.push({
      what: "missing items with movedCandidates",
      from: from("a built element of the same layer and type names the symbol the plan's source reference names, in another file: the code may have moved. Never a match", "the symbol the plan names is in another file: the code may have moved. Never a match"),
      count: moved,
    });
  }
  const toCheck =
    (report.relationships.testsToCheck?.length ?? 0) +
    (report.relationships.suggestedToCheck?.length ?? 0) +
    (report.elements.deletionsToCheck?.length ?? 0) +
    (report.relationships.callPathsToCheck?.length ?? 0) +
    (report.relationships.deletionsToCheck?.length ?? 0);
  if (toCheck) {
    evidence.push({
      what: "testsToCheck, suggestedToCheck, callPathsToCheck, deletionsToCheck",
      from: from("planned links and deletions extraction suggested but nobody decided, planned tests links no code edge shows (each with what its test file shows), links the code graph joins only through other calls, and planned relationship deletes of links the built side still has (extraction stages no relationship deletes): not missing, not drift, not 'not done', yours to check in the code", "suggestions, test files and the code graph: not missing, not drift, not 'not done', yours to check in the code"),
      count: toCheck,
    });
  }
  const notFound = r.notFoundInBuild ?? 0;
  if (notFound) {
    evidence.push({
      what: "unverifiable links marked notFoundInBuild",
      from: from("the build has both ends and not the link, and nothing shows that the code lacks it: the reason gives the line that uses the other end, or why the code could not settle it. Not missing, and not settled: any of them may be a gap", "both ends built, the link not shown: not missing, and not settled, so any may be a gap"),
      count: notFound,
    });
  }
  const unverifiable = e.unverifiable + r.unverifiable - notFound;
  if (report.descriptionOnly) {
    evidence.unshift({
      what: "description-only plan",
      from: from("the plan changes only descriptions, and no code says whether a description is right: nothing here is a build to compare, so the unverifiable items are descriptions to read, not changes the tools failed to confirm. descriptionOnly lists what could be checked (source files changed in the range, symbols still in their files)", "only descriptions changed: nothing to compare, so read each"),
      count: e.unverifiable,
    });
  }
  if (unverifiable) {
    evidence.push({
      what: notFound ? "the other unverifiable items" : "unverifiable",
      from: from("what extraction cannot see, from the one table of what it can see (intent, descriptions, re-exports, names registered by string, JS and TS test cases, links no code edge shows or a call only suggests, software the project runs that names no code), each with its reason: never missing and never drift", "what extraction cannot see, each with its reason: never missing and never drift"),
      count: unverifiable,
    });
  }
  const notFoundStart = notFound ? [`Read the ${notFound} link(s) marked notFoundInBuild first: a planned link the build doesn't show is a gap unless the code has it.`] : [];
  if (followUp) {
    const sections = followUp.sections ?? [];
    const has = (...names: string[]) => names.some((n) => sections.includes(n));
    const wanted = new Set([
      ...(has("matched", "probable") ? ["matched / probable"] : []),
      ...(has("missing", "divergent", "probable") ? ["missing and divergent", "missing items with movedCandidates"] : []),
      ...(has("testsToCheck", "suggestedToCheck", "callPathsToCheck", "deletionsToCheck") ? ["testsToCheck, suggestedToCheck, callPathsToCheck, deletionsToCheck"] : []),
      ...(has("unverifiable") ? ["description-only plan", "unverifiable", "the other unverifiable items", "unverifiable links marked notFoundInBuild"] : []),
    ]);
    return {
      rule: "You judge whether the build matches the plan; DR reports evidence, and there is no one-word verdict.",
      evidence: wanted.size
        ? evidenceFor(evidence, wanted)
        : sections.length
          ? [{ what: sections.join(", "), from: "leads and records to read, each with its own note: evidence, not a ruling" }]
          : evidence,
      start: [
        ...(has("unverifiable") ? notFoundStart : []),
        "Read the code behind each item before you act on it. What the tools can't see is not missing and not drift.",
        FIRST_ANSWER,
      ],
    };
  }
  return {
    rule:
      "You judge whether the build matches the plan; DR compares two records and reports evidence. Nothing here edited the plan, treated an item as built or missing for you, or ruled the build complete. " +
      "There is no one-word verdict: the lists and counts are the evidence, and confidence says how far it goes.",
    evidence,
    start: [
      "Read confidence.because first: it says what limits the evidence (a thin as-built side, extraction's blind spots, probable matches).",
      "Take missing, divergent and probable one line at a time and read the code behind each: is the planned thing built under another name, file or type (movedCandidates, candidates), or not built?",
      ...notFoundStart,
      "Check what the tools cannot see (unverifiable, testsToCheck, suggestedToCheck, callPathsToCheck, deletionsToCheck) in the code. Never count it as missing or drift, and never accept it away without reading.",
      "Verify means the as-built accounts for every change in the diff, settled by reading the code: say what you checked, corrected and could not settle. Edit the plan or the model only on what you read, activating the plan first.",
    ],
  };
}

/** The parts of an `against: {code: true}` report the interpret block counts. */
export interface CodeEvidenceInterpretInput {
  summary: {
    elements: { found: number; elsewhere: number; absent: number; notChecked: number };
    relationships: { direct: number; throughCalls: number; none: number; notChecked: number };
  };
  /** The not-checked elements by file to read, and the ids that name no file (#1965). */
  toRead?: Array<{ file: string; elements: string[] }>;
  noSourceFile?: string[];
  /** Items not checked because their symbols are in files the index holds stale, and the call that refreshes it (#2597). */
  stale?: { items: number; refresh: string };
}

/** changeset_verify against the code graph: evidence per planned element and link, never a verdict. */
export function codeEvidenceInterpret(report: CodeEvidenceInterpretInput, followUp?: FollowUp): VerifyInterpret {
  const e = report.summary.elements;
  const r = report.summary.relationships;
  const looked = e.found + e.elsewhere + e.absent + r.direct + r.throughCalls + r.none;
  const staleItems = report.stale?.items ?? 0;
  const unchecked = e.notChecked + r.notChecked - staleItems;
  // Items in files the index holds stale: the graph is behind the code, so they wait for a re-index (or a read), never missing.
  const staleStart = staleItems > 0
    ? [
        `${staleItems} item${staleItems === 1 ? " is" : "s are"} in source files the index holds stale (kind staleIndex): the graph can't say what is there now, so ${staleItems === 1 ? "it is" : "they are"} not checked, which is neither missing nor drift. Call ${report.stale!.refresh} to re-index, then call changeset_verify again to look ${staleItems === 1 ? "it" : "them"} up, or read the files.`,
      ]
    : [];
  // A plan the graph read none of (configuration files, workflow files, Ansible): the whole check is a read.
  const readStart =
    unchecked > 0
      ? [
          looked === 0
            ? `The code graph could look up none of this plan${report.toRead?.length ? " (files or symbols the index does not hold)" : ""}, so every item is not checked: that is what the graph can't see, not drift and not missing. The verification is your reading.`
            : "Some of this plan is in files or symbols the code graph does not hold: those items are not checked, which is not drift and not missing.",
          report.toRead?.length
            ? `Read each file in toRead (${report.toRead.length}) for its elements, one at a time (the compact answer counts them under notChecked.toRead; sections: ["toRead"] lists each with its elements): does the file say what the element says (the task, job, setting or step it names), and is each link between elements true in it? Say what you checked per element.`
            : "Read the files behind each not-checked element, one at a time: does the code say what the element says?",
          ...(report.noSourceFile?.length ? [`${report.noSourceFile.length} not-checked element(s) name no source file (noSourceFile): for one the code realizes, find the code that holds it and set its reference; an intent element (motivation, business, product) has no file, so check its links and what it says instead.`] : []),
          "Once you have read an element's file, set its source reference with changeset_adopt_source_references and references: [{id, sourceFile, sourceSymbol}] (no against is needed, and no as-built changeset): the references you confirmed are set on the plan as they are.",
        ]
      : [];
  const rule =
    "You judge what the code and the plan say together; DR looked symbols and calls up in the code graph and reports what it found. found, elsewhere, absent, direct, throughCalls and none are lookups, not verdicts on the plan.";
  const whole: VerifyInterpret = {
    rule,
    evidence: [
      {
        what: "elements: found / elsewhere / absent",
        from: "the graph was asked for the symbol each planned element's source reference names, in its file, then by name in other files (elsewhere: it may have moved)",
        count: e.found + e.elsewhere + e.absent,
      },
      {
        what: "links: direct / throughCalls / none",
        from: "the graph was asked for a call path between the symbols of a link's two ends; it sees calls, not intent or ownership, so a link that is not about calls can read none and be right",
        count: r.direct + r.throughCalls + r.none,
      },
      {
        what: "not checked",
        from: "planned items the graph cannot be asked about, so they are neither found nor absent: no source file and symbol, a symbol the index does not hold though its file names it (not every declaration is indexed), a source file with no symbol (a workflow, Ansible or other configuration file), a source file the index holds stale (changed since it was indexed), a test sketch whose title is not among the test cases read from its file (a test case is not a graph node), and links with a test sketch at an end",
        count: e.notChecked + r.notChecked,
      },
    ],
    start: [
      "Read each elsewhere and absent element in the code: was the symbol moved, renamed or never built, or is the plan's source reference wrong?",
      "Read each throughCalls path and each none link: is the relationship real in the code, or only incidental calls, or not about calls at all?",
      "Check the not-checked items in the code yourself; a tool that cannot see them does not count them as missing.",
      ...staleStart,
      ...readStart,
    ],
  };
  if (!followUp?.sections?.length) return whole;
  const sections = followUp.sections;
  const has = (...names: string[]) => names.some((n) => sections.includes(n));
  const wanted = new Set([
    ...(has("elements") ? ["elements: found / elsewhere / absent"] : []),
    ...(has("relationships") ? ["links: direct / throughCalls / none"] : []),
    ...(has("elementsNotChecked", "relationshipsNotChecked", "toRead", "noSourceFile") ? ["not checked"] : []),
  ]);
  return {
    rule,
    evidence: evidenceFor(whole.evidence, wanted),
    start: [
      "Read the code behind each item before you act on it. What the graph can't see is not missing and not drift.",
      ...staleStart,
      ...(has("toRead", "noSourceFile", "elementsNotChecked") ? readStart : []),
      FIRST_ANSWER,
    ],
  };
}

/** The parts of a codebase_verify result the interpret block counts. */
interface VerifyBuckets {
  matched: Counted;
  in_graph_only: Counted;
  in_model_only: Counted;
  suggested_to_check?: Counted;
}
export interface CodebaseVerifyInterpretInput {
  layers?: Array<{ layer: string; status: string; buckets: VerifyBuckets; relationships?: { matched: Counted; in_graph_only: Counted } }>;
  buckets?: VerifyBuckets;
  /** The index is stale in some source files (#2603): what was held out of the comparison for them, and the call that refreshes it. */
  stale?: { files: number; items: number };
  followUp?: FollowUp;
}

/** codebase_verify's block: the code and the model compared, each difference a place to read, none a drift ruling. */
export function codebaseVerifyInterpret(report: CodebaseVerifyInterpretInput = {}): VerifyInterpret {
  const layers = report.layers ?? [];
  // Every verified layer's buckets, the API layer's included; the top-level ones are the API layer's alone.
  const lists = layers.length ? layers.map((l) => l.buckets) : report.buckets ? [report.buckets] : [];
  const total = (pick: (b: VerifyBuckets) => Counted) => lists.reduce((n, b) => n + pick(b).length, 0);
  const notChecked = layers.filter((l) => l.status === "not_checked").length;
  const counted: Array<{ what: string; from: string; count: number }> = [
    {
      what: "matched",
      from: "a code symbol and a model element paired by source file and symbol, or by name: a suggestion that they are one thing",
      count: total((b) => b.matched),
    },
    {
      what: "in_graph_only",
      from: "in the code with no element: an HTTP route, or what a kept project rule of yours says is one. A gap, another name, or not an element",
      count: total((b) => b.in_graph_only),
    },
    {
      what: "suggested_to_check",
      from: "a Tier 0 rule or the node mapping suggests a symbol is an element (suggested_by): not a decision, never a gap or drift",
      count: total((b) => b.suggested_to_check ?? []),
    },
    {
      what: "in_model_only",
      from: "an element names code the analyzer did not find: drift, or code it cannot read (each says why)",
      count: total((b) => b.in_model_only),
    },
  ];
  // Only what this answer counts; with no layer verified there is nothing to count.
  const held = counted.filter((e) => e.count > 0 || lists.length === 0);
  const evidence: VerifyInterpret["evidence"] = [
    ...held,
    {
      what: "not_checked, not_indexed, ignored, tests_to_check",
      from: "what the analyzer can't see or confirm, or a rejection or kept rule left out (ignored, relationships.ignored): never missing and never drift",
      ...(notChecked ? { count: notChecked } : {}),
    },
  ];
  const rule =
    "You judge whether the model and the code agree; DR lists evidence, and in_step, partial and drifted only summarise it. " +
    "A suggested type (suggested_to_check) is never a gap or drift. Nothing was staged, edited or accepted for you.";
  const stale = report.stale
    ? [
        `The index is stale in ${report.stale.files} source file(s): ${report.stale.items} item(s) in them were held out of the comparison (kind staleIndex, neither missing nor drift). Call staleIndex.refresh, then codebase_verify again, or read the files.`,
      ]
    : [];
  if (report.followUp) {
    const asked = report.followUp.sections ?? [];
    // A link list is not the element list of the same name: it has its own entry, counted over the links.
    const links = asked.flatMap((name) => {
      const what = name === "relationships.matched" ? "matched" : name === "relationships.in_graph_only" ? "in_graph_only" : undefined;
      if (!what) return [];
      const count = layers.reduce((n, l) => n + (l.relationships?.[what].length ?? 0), 0);
      return [{ what: name, from: what === "matched" ? "a link the model holds that the code shows too: a suggestion that they are one thing" : "a link the code shows and the model lacks (a tests link: a test case that reaches its target): read both ends, then add it or leave it", count }];
    });
    const wanted = new Set(
      asked
        .filter((name) => name !== "relationships.matched" && name !== "relationships.in_graph_only")
        .map((name) => name.replace(/^relationships\./, "").replace(/_groups$/, ""))
        .map((n) => (["not_checked", "not_indexed", "ignored", "accepted_gaps", "tests_to_check", "inferred_to_check"].includes(n) ? "not_checked, not_indexed, ignored, tests_to_check" : n))
    );
    // With links asked, a section that has no entry of its own brings no element entry in beside them.
    const own = links.length ? evidence.filter((e) => wanted.has(e.what)) : wanted.size ? evidenceFor(evidence, wanted) : evidence;
    return {
      rule: "You judge; DR lists differences as evidence, never a ruling. suggested_to_check is never a gap or drift.",
      evidence: [...links, ...own],
      start: [...stale, "Read the code behind each entry before you change the model.", FIRST_ANSWER],
    };
  }
  return {
    rule,
    evidence,
    start: [
      ...stale,
      "Read status, then not_checked (a partial or not_checked layer is not in step), and check what can't be seen in the code yourself.",
      "suggested_to_check and in_graph_only: read the code, then model it (model_add, or codebase_extract and decide) or record it as not an element.",
      ...(counted.some((e) => e.what === "in_model_only" && (e.count > 0 || !lists.length))
        ? ["in_model_only: read its source file (drifted, moved, renamed, unreadable?). Change the model only on what you read; model_delete is ready for the ones gone."]
        : []),
      "suggestionDrift names suggestions that moved, as leads; not_checked there never means no drift.",
    ],
  };
}
