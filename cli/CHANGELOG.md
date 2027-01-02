# CLI Changelog

All notable changes to the Documentation Robotics CLI will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

**Land or finish open changesets before upgrading, and don't let two versions of dr write to the same one (#2866).** Plans now record which element each change was made on, links and renames included. A 0.25.0 dr drops that record from every change in a changeset it writes to, also one on a branch or machine that hasn't upgraded. The same goes for landing: don't land with 0.25.0 what the new version staged, or the other way round. In most orders the plan still lands right, or is refused naming both elements. In a few, where an id has changed hands, it lands wrong without a word: a link or an edit is lost or is on the other element, or a deleted element comes back. If it has happened, read the elements and links the plan renamed or deleted (`model_show`) before and after landing.

**Upgrade everyone who works on a model before renaming onto a deleted id in a shared changeset.** A 0.25.0 dr that writes to the changeset drops the new `madeOn` field, and the update then merges as it did before (#2775). A plan it has written to still lands its links on their elements in most orders (#2866), not where only the record could tell two apart. A plan it lands leaves the element the stored id of the one it replaced, so another plan that gives the id to the same element is refused and has to be staged again.

### Security

- **The dependencies `npm audit --omit=dev` flagged are updated (#2824),** and the lowest versions in `package.json` rule out the flagged releases: `@modelcontextprotocol/sdk` 1.32, `zod` 4.6, `hono` 4.13, `minimatch` 11, `ajv` 8.18, `@hono/node-server` 1.19.20, `@xmldom/xmldom` 0.8.15, `yaml` 2.8.3 and `glob` 14.0.9. The unused `express` dependency is removed. `npm audit` still lists `@hono/node-server`, and `@hono/node-ws` through it: 1.19.19 fixed the flagged issue (in `serveStatic`, which `dr` doesn't use), and the advisory database still names 1.19.10 to 2.1.2.
- **The DR process refuses a tool call over 4 MiB,** and a batch of more than 100 messages over HTTP: the MCP SDK's new limits. `dr mcp` answers such a call by saying it is too large. `dr mcp` serving in process has no such limit. Either way `dr mcp` reads messages of up to 64 MiB.

### Added

- **A kept as-built record says what became of each file, and a later "not an element" is kept (#2695).**
  - The record's `extraction.json` names the symbols a `since` run left undecided and the files it read nothing from (`files`). Once its plan lands, `project_status` (`codeDrift.leftUndecided`, `list: "leftUndecided"`) and `scripts/dr-model-check.mjs drift` list those symbols and count their files as drift. `coveredByVerifiedPlans.notRead` counts the covered files nobody read, and `read` on a listed file tells "read, adds nothing" from "not read". No PR's verdict changes. Records written before read as they did.
  - After the landing, `codebase_extract` with only `reject: [{card: "<file>#<symbol>", keep: true, reason}]` settles a symbol or a recorded element that is not one, also when its code is gone. The judgement is a rule in `extraction-rules.yaml`: commit it. A later record that names the symbol is listed again.
  - `recordedNotInModel` entries name their `symbols`.
- **A `codebase_extract` run says what it left out and why (#2800, #2789, #2790).**
  - `list: "notElementsInRange"` names each symbol of a `since` range that was decided not to be an element and whose code the range changed, with the recorded reason and what changed: `now exported` (committed or not), `added` or `edited`. `notElements.inRange` counts them and names the newly exported ones (`nowExported`), which before were only part of a count, or, exported by an `export { name }` line, not counted at all. No record is cleared.
  - `list: "notFollowed"` reads the calls that test case cards could not follow, after the case is decided or modelled. A case whose helpers nest deeper than four now says so too.
  - A full run reads every JS/TS test file of the codebase, those the code graph holds no node for too, and `testFilesNotRead` names one that is there and can't be read, or says that git couldn't list them.
  - A pytest test's call through an import of its own (`from tools import docker as d` inside the test, or a module's function whose name another file also defines) is now suggested as a `tests` link. A name the test binds or patches itself suggests nothing.
- **A `codebase_extract` `since` run names the elements its range changed (#2835, #2721).** `onChangedFiles` lists the model's elements sourced to a changed file, read against the changed lines as `changeset_verify` reads them and counted by `reading` (`changed`, `unplaced`, `unchanged`): before, an element whose behaviour alone changed was only counted. `usedByChanged` lists elements whose own code didn't change but that the changed code calls on a changed line, calls under a condition that changed, calls for what it does after a changed early exit or under a condition that reads what a changed function returns, or runs as a program (the `technology.systemsoftware` element), with helpers that more than 8 symbols call listed last. Both are leads to read, never staged. A run answer shows up to 10 `onChangedFiles` and only the counts when the names would take room from the cards, and counts `usedByChanged`; `list:` reads them all, and `detail: "full"` names both. Reading a range's symbol lines now takes one query a batch of files, not one a file, which `changeset_verify` gains too.

### Changed

- **`changeset_verify`'s default answer shows the items to check before its own reading text (#2923).** On a plan of ordinary size the fixed text filled the 15 KB and every list held one entry. When the default page doesn't fit, the reading notes of the lists to check are left out (`sections` still carries each) and a warning `confidence.because` already says is not said twice; where a list would still get under 5 entries, the leads are counted, `interpret` says each source in a clause, and long notes are cut short (`sections: ["notes"]` has them whole). The unindexed files (in `sections: ["extraction"]` too), contradicted accepted gaps and a description-only plan's `attention` are pages too. `layers` and `ids` narrow `descriptionOnly` as they do every other list.
- **`changeset_verify` with `detail: "full"` fits one tool result (#2885).** Every field is still there; past 40 KB each list is a page, with every list's total in `page.totals` and the call for the next page in `more`. The same holds `against: {code: true}`. `limit` and `offset`, ignored there before, now page it; a large `limit` returns the lists whole. `sections` are otherwise unchanged, and `dr changeset verify --json` is as before.
- **`codebase_verify` groups every duplicate test case sketch under one `not_checked` reason (#2912),** and the group's new `duplicate_of` says which sketch each listed id duplicates (the text and markdown reports print it beside the id). Before, the reason named that sketch, so each duplicate was a group of its own, and on a model with many of them the repeated group text left a page with one entry. Code that read the paired id out of the reason reads `duplicate_of` instead.
- **`codebase_extract` with `since` answers sooner on a long range (#2894),** with the same answer. The read of links whose calls the range removed parsed and walked a file again for every symbol looked up in it; the symbols of a file are now looked up in one index of it, per side of the range. `changeset_verify` uses the same read.
- **`codebase_verify` answers sooner (#2893),** with the same answer. The check reads the model once instead of three or four times, reads the changes of a changeset only when a recorded unstage names it, and answers the route files' symbol searches from the read of every function it had already made. The analyzer is asked for larger pages of a query, `CALLS` is read once, a project is named by `index_status` instead of listing every indexed project, each test file is parsed once, and a large analyzer response is no longer rescanned as it arrives. `codebase_extract` and `codebase_query` gain from the parts they share.
- **`codebase_verify` with `since` marks `difference_at_base` sooner (#2748).** Of the base, only `documentation-robotics/model/` is copied out of git to be read, not the changeset folders beside it, and the base's files are read together instead of one git call each. `changeset_merge` reads its two refs the same way, so an `.active` changeset marker committed at a ref is no longer applied to what is read from it. A plan of a model with many test suites is also quicker to work out, so `codebase_extract` and `codebase_verify` are, with or without `since`: the elements naming a suite are looked up by its file.
- **The overview site names a release once it is published (#2825),** not when its release pull request merges. The page holds placeholders that its deploy fills from the published GitHub releases, and the release check fails on a version written into the page or a live page that is behind.
- **A large `codebase_extract` answer keeps to its size budget, or says `overBudget` (#2911).** What earlier decisions did (`carried`), the helpers left out of links (now `list: "helperCallsLeftOut"`), route files and the range's file names give way to counts and the call that lists them, skipped groups name fewer symbols, and many held items share one page of symbols. A preview is held to the same budget.
- **A `codebase_extract` record with a default name is renamed when it is read again at another commit (#2774),** so the name says the range it holds. The answer says `changeset.renamedFrom`; `codebase_extract` in the same checkout still takes the old name. A name you gave is kept.
- **A `since` run names an earlier record of the range that it did not update (#2914),** with why and the call that goes on with it.
- **No test case sketch is suggested as one more location of another test's (#2774),** and `relationship_add` refusing an id written from a test case's title names the closest element (#2774).
- **A `codebase_extract` `decide` answer stays compact (#2705, #2720).** Elements a call stages beside one of their type in the same file are listed once per file and set of neighbours in `decide.sameFile`, up to ten added elements a row (`list: "sameFile"` has every id), not as a warning and a `sameFile` list on every item. A compact answer to a call that decides or accepts gives `planCoverage` and `contentChanges` as counts, with the `list` call that reads them; `detail: "full"` still lists them.
- **`changeset_brief` keeps to its size budget, and names the call for what it leaves out** (#2699): 15 KB by default, `targetBytes` when given, and 40 KB with `detail: "full"`, which answered millions of characters on a large plan. The default answer cuts long lists (`page`, and `more` names the `sections` call), lists part of an element's connections (`connectionTotal`) or counts the elements per type. With `sections` or `detail: "full"`, one element's many connections are paged (`connectionPage`, the new `connectionOffset`), a full answer past 40 KB comes a page at a time, and the reviewer's verdicts are cut when long (`review.counts`; `sections: ["review"]` pages them all). The plan's description is never cut. `dr changeset brief --detail full` still prints everything.
- **`changeset_show` and `changeset_impact` pages are also sized by bytes** (#2699): without a `limit`, a page holds fewer entries when the default count would pass 15 KB compact or 40 KB otherwise, `changeset_show` cuts long reviewer verdicts, and `changeset_impact` cuts a long `hubs` list (`hubTotal`; `list: "hubs"`, also `--list hubs`, reads it a page at a time) and counts a long `from` (`fromTotal`, `unknownFromTotal`).
- **A `model_show` answer is sized to fit, and names the call for what it leaves out** (#2795): 40 KB at most, unless one element's own text is longer. With `ids`, a page holds as many elements as fit, so it can hold fewer than `limit` (`page.nextOffset`, `limitAsked` and `limitReduced`). A relationship list too long for one answer is paged, with `relationships.page` and the next call in `relationships.more`; a default `id` read lowers its cap below 25 instead, and says so. `limit` and `offset` now page one element's relationships, where `id` ignored them. An element that fits is returned whole, as before, and its own text (description, attributes, sources, accepted gaps) is never cut.
- **`dr` waits 40 s for the analyzer to start, not 30 s (#2786),** and tells the analyzer to give up 10 s sooner (`CBM_STARTUP_TIMEOUT_MS`, unless you set it), so the analyzer's own reason for not starting arrives before `dr` stops waiting. A larger `DR_CBM_INIT_TIMEOUT_MS` now also lets the analyzer wait longer: before, it gave up at 30 s whatever `dr` waited.
- **`gap_accept` and `gap_reopen` take a list, `gaps: [...]`** (#2533). The single form is unchanged. A list is answered like the other batch writes: each item is checked on its own, a refused one doesn't hold the rest, an item already as sent is `unchanged`, and each element's items are one staged change. Because the list form takes them on its items, `element`, `direction`, `predicate`, `otherType` and `reason` are no longer marked required in the tools' input schemas; a single call that leaves one out is still refused, naming it.
- **`model_add` and `model_update` take the `source_reference` block** that `model_show` and `changeset_show` return, with all its locations (#2630), so an element's reference can be written back as read. The flat `source*` fields may stand beside it; one that says something the block doesn't is refused, naming both, and `addSourceLocation`/`removeSourceLocation` don't go with it.
- **`codebase_verify` and `changeset_verify` answers spend their budget on the entries** (#2673, #2739, #2811). A call with `sections` or `offset` no longer repeats the explanation the first answer carried. When a default `codebase_verify` answer on a large model would give each list fewer than 5 entries, it counts `matched`, `relationships.matched`, `ignored` and the `not_checked` ids without listing them (then the tests links to check and `test_files`), gives `not_checked` reasons in brief, and `more` names the `sections` that list them; `detail: "full"` leaves nothing out. A `limit` of yours may now fill one 40 KB tool result, `limitReduced` says what bounds a cut page and names one layer in its call, and that limit is now measured in bytes, not characters. Suggestion groups say their confidence once, and their samples no longer repeat it. A layer under `layers` no longer repeats its `status_text`, `coverage` and `page`: they are in `status` and the top-level `page`. A default `changeset_verify` answer that would give each list fewer than 5 entries counts the leads of `onChangedFiles`, `unreferencedChangedFiles` and `testsWithoutSketch`, with the call that lists them, drops evidence rows that count nothing and names only the first 5 moves in the note on lifecycle progress (`sections: ["notes"]` has them all). A later page (`offset`) of its compact report does the same, with a short `interpret`.
- **`changeset_verify` marks a matched link that only your own edit of the as-built changeset holds as `unbacked`.** A hand-added link, or a hand-staged delete, that extraction didn't suggest and the code read doesn't show is still matched, counted in `summary.relationships.unbacked` and said under `confidence` (#2806).
- **`changeset_brief` lists what the description names but the plan doesn't change (#2710).** `descriptionMentions` has the element ids in the plan's description that no staged change or relationship touches, `unchanged` ones apart from `notInModel` ones. Full ids only, never loose words; an element named as context is expected there. It is also a section.
- **`changeset_brief` counts the elements from the same source file as peers (#2814).** A test sketch left out of the coverage target its file's other sketches are in showed no gap. A connection at least half of them have (and two) is now a `peer-pattern` gap that says `from the same source file`.
- **`project_status` on a branch says when there is no plan to land (#2828).** When nothing in the diff changes the model, no model change may be needed, and the files stay counted as drift until a reconcile on the base branch. Both branch sentences name that run with `purpose: "reconcile"` and an intent: without them it made no reconcile on a model with no reconciled commit.
- **`changeset_verify`: a lifecycle move carries `takeBuilt`.** A match whose `status` the build moved forward (a test sketch `draft` in the plan, `automated` as built) offers the `model_update` for the built status, on `elements.matched` too, on any element type (for a test file's sketch built as one per case, when every case has that status; not for one paired on a shared file alone). It is offered, never applied; without it the plan lands with its own status (#2831).
- **CI runs the `mcp` unit tests as four jobs side by side**, and a test file that two blocks run is refused like one that none does.

### Fixed

- **A route is one route however its parameters are spelled (#2930).** `reject` with `keep: true` on `GET /users/:id` for a route the code spells `GET /users/{id}` answered "kept" and wrote a rule that matched nothing. Now:
  - `reject`, `decide`, `except` and `clearRejected` take either spelling. A kept rule holds the card's spelling; for a route no card has, the first of the code's, a landed record's and the one sent that names its parameters. Where the item names a route as a landed record spells it, with the router's prefix, it is settled under that spelling as well as the code's. The answer says what was recorded when it is not what was sent.
  - A rule already written the other way (`^GET /users/:id$`) now applies, so it can conflict with a later rule on the same route.
  - A `reject` of a route that no card or record has is checked against the routes the analyzer reads: one it doesn't read, and the file doesn't quote, is recorded for the worktree with a warning, and no rule is kept (write it in `extraction-rules.yaml` if the code has it). A route in a file that isn't there is refused, as `file#symbol` is.
  - A `:` inside a path segment is part of the path: `POST /files:batch` and `POST /files:copy` stay two routes here.
- **Two branches can each keep a rule on a symbol (#2695).** The generated name could be the same for two files' symbols, and the merged `extraction-rules.yaml` was refused. A rule on one symbol of one file now has a name of its own, the same rule twice is read as one, and two different rules under one name are refused, by name. dr 0.25.0 refuses a file that holds the same rule twice: remove one of them where it is still in use.
- **A `codebase_extract` read or reject that names `since` is of that range (#2927).** `view`, `list`, `page` and a `reject` of cards with `since` and no `changeset` now take the latest run of that range in the checkout (the plan in force's first), whichever changeset is active: before, they were refused when several runs were read at the commit. When no run is of that range, or the changeset named holds another, the call is refused, naming `since` and the call that reads the range first. Before, a `reject` was recorded against the other run's cards, and a record kept after its plan landed, or of a run with no cards, was read whatever `since` said. A `reject` sent beside a preview's `view` or `list` is checked against the cards of that preview.
- **`codebase_extract` says so when `files` or `view` doesn't filter the list asked for (#2922).** `list: "notRelationships"` returned every record whatever `files` said, `view` was echoed beside lists it never filtered, and other lists refused `files` with a message about something else. Each is now refused, naming what does filter.
- **`codebase_extract` suggests more of the links the code plainly makes (#2774).**
  - A call made in a private function or method is suggested for the modelled function that calls it (`CALL_VIA_HELPER`) when the helper has no element, not only once you have rejected it, and also when it is a method of a modelled class: `Model.saveManifest` through `writeManifest` to `writeFile`. A helper whose card suggests an element is still left alone.
  - A JavaScript or TypeScript test case that calls a method on an instance is linked to the method, not only to its class, when the test says what the instance is: `new Storage()`, or a project function whose declared return type is one class, also through a hook or a helper of the file. A parameter, a class the test declares, a mocked module or method, or a value that can be two things links nothing.
  - An element three or more test files call is still taken as a helper of the tests, but no longer for a case whose title names it (`inCliTerms`, `Storage.load`, or `changeset_brief` for `changesetBriefHandler`); `codebase_tests` follows the same rule. For a method called on an instance, the whole project's test files that import its class the way the run's tests do are counted, not only the run's.
  - Of two doc comments stacked above a declaration, a card reads the nearest one. Both became the description, markers included.
  - `testLinks.inferredFromFileName` counts the links the run suggests, no longer ones outside the `since` range or rejected before.
  - `codebase_verify` shares the reading, and now confirms a `tests` link the model holds when a call shows it, however many test files call the element: before, it was left in `tests_to_check`. On this repository's own model `tests_to_check` went from 7,601 links to 2,275, with none lost from `matched`. Expect `in_graph_only` to list more links the model lacks after upgrading (228 to 613 here): `codebase_verify` finds more of the calls the tests make; the model has not got worse.
- **Extraction ties a JavaScript or TypeScript use to the name it imports, not to any name of the file it imports (#2714).** A card's `sharedUse` and a suggested link no longer rest on a local variable that shares a name with something in an imported file, and a name re-exported through a file that isn't an index file (`export ... from`, or an import exported again) is now followed to its definition. The code graph doesn't say which name a default, namespace or renamed import, a `require` or a bare import brings in, or tell a default import named like its file from a named one, so those still tie the whole file, and other languages are tied by file as before. Runs saved by an earlier version are extracted again.
- **An assignment to a local variable is no longer read as a write to a class member, or another file's symbol, of the same name (#2823),** in JavaScript, TypeScript and Python. The false `accesses` link is not suggested; it is listed under `weakCallPairs` as `name-matched`.
- A test case sketch whose test is gone is no longer read as a duplicate of another because their titles end in the same file extension (`saves a.yaml` and `loads b.yaml`, or two such titles under a suite): `codebase_verify` reports it in `in_model_only` again. A dot splits only a symbol that is one code name (`OwnerTests.testShowOwner`).
- **A `codebase_extract` `since` run's evidence lists hold what the range touched (#2726).** `storeCandidates`, its `unplacedWrites` and `unmodelledCalls` listed the whole repository's (170 folders for a range of one), or every call of the changed files. They now hold the folders with a changed or deleted file or a changed line that names, writes, reads or keys them (marked `changedInRange`), and the calls a changed symbol makes or takes; `outsideRange` counts the rest and names the `list:` call that reads them. A run with no `since` lists everything, as before.
- **A store candidate's `referencedBy` no longer counts strings that name no folder (#2726):** `"\n"`, `"/"`, and `"application/json"` read as a path inside the folder it is written in. A changed file under `contentChanges` says code names it only when what the code names takes the file in: the file, a glob that matches it, or its folder (a folder's name doesn't count for its README).
- **A page of cards is no longer cut to keep the run's other lists whole (#2879):** they shorten to their counts and `list:` calls first. A page that is cut, and a read by `offset`, report `offset` and `nextOffset` instead of `page` and `pages`, so `page: 2` can no longer pass over the cards a cut left out.
- **A `codebase_extract` answer of no cards says what it doesn't cover (#2808):** how many of the range's changed files gave no symbol to compare, and of which kinds. With no as-built changeset, `next` no longer suggests `changeset_verify` against the base, which compared nothing: it suggests `against: {code: true}` when code was read, and reading the files when none was.
- **A view or list with no changeset named no longer says no run was made when the last run's changeset is no longer active (#2904):** it names the changeset and the call that reads it, and `view` and `list` read the record kept after a plan has landed: its cards are kept, and nothing is indexed or written for the read.
- **A `query_graph` result the analyzer cuts without a next page is an error (#2893),** where the rows read so far were returned as the whole result.
- **The MCP server rereads the model when a changeset the active one depends on changes (#2893).** Only the active changeset's own files were watched, so read tools could show the dependency as it was.
- **A `model_update` that is refused no longer leaves its change in the MCP server's cached model (#2893).** Reads showed it though nothing was stored, and sending the update again answered `unchanged`, so it never landed. Later items of the same list still see it (#2905).
- **A next call a `dr` command names can be run as printed (#2902).** `more` came out as the tool's name
  turned into a command with its JSON arguments after it, a `"--model"` key inside. `dr changeset brief`,
  `impact`, `verify`, `commit` and `show`, and `dr project status`, now print the command, between backticks
  and quoted for a POSIX shell. A structured `next` of the status carries it as `cli`, and `nextStep.cli.commands`
  has the step's arguments where the command takes them. A call with no command, or with an argument the command has
  no option for, stays the tool call, whole, with the project as its `rootPath`, and says so. A call that left your
  long list of ids to "the same ids" writes them all. With `--model`, a call an answer names, `nextStep.cli` and a
  landing refusal's commands name that project, by `--model` or, having no such option, by `cd`; a command written
  into a sentence mostly reads as written. A landing refused over a field both sides changed names its plan in the
  `keep-base` command, which run without it would land whatever changeset is active. Names you chose, in quotes, and
  an element's attributes are no longer rewritten as tool names. `dr changeset verify`'s confidence reasons read in
  CLI terms. MCP answers are unchanged.
- **A `codebase_extract` `decide` answer names the element a symbol already has (#2756),** with the `model_update` or `changeset_unstage` call that changes it, for a `card` item and for the cards a `where` item skips as `modelled`.
- **`decide` answers say what was recorded (#2761).** A second `name` for one element in a call is refused, naming the first item. `none` on a symbol another element also names answers `applied`, not `no-match`, naming that element. A `none` whose changeset write fails is taken back with the rest. A `where` item no longer answers `matched-untouched` when it passed over changed cards (`no-match`) or they wait (`waiting`), and one with `as: "none"` says what it unstaged.
- **A `decide` name an element of the type already has is said (#2832).** The second element is still staged; its result warns, with the calls that make the two one. `list: "suggestedLinks"` drops links of an element unstaged since the run.
- **A moved function stays its element's (#2797).** An element staged for it follows it unchanged into another file once the old one no longer has the name. A symbol that left a file the range added is `symbol-missing` with `movedTo`, not "never matched". A card whose code moved unchanged is tied to the element even when the suggested type differs, and a rule's add for it is held.
- **Every pointer in a `codebase_extract` preview reads the preview's record (#2870).** `list: "planCoverage"` and others written outside a call lacked `preview: true`.
- **`changeset_verify` names each dead source location of the plan's elements (#2744),** under
  `sourceReferences.stale`, against an as-built changeset, the base or the code: an element with one
  location that resolves and one that does not was flagged by nothing. Each entry says why and carries
  the `model_update` call that removes it. What a file can't settle is `not checked`, never dead.
  `changeset_adopt_source_references` reads its `stale` list the same way, by whole words with comments
  left out, so a name the file holds only inside a longer one or in a comment is now listed.
- **A new module's hand-added component no longer lowers `changeset_verify`'s confidence (#2822).**
  Extraction makes cards only for symbols. A component that names no symbol, whose files the range
  added and hold extracted symbols, is marked `notCounted`; its match still asks for your confirmation before a
  source reference is copied.
- **`codebase_verify` pages `acceptedGaps.contradicted` (#2886),** with its true total in `page.totals`:
  a long one crowded every other list out of the answer.
- **`codebase_verify` applies the project's kept relationship rules (#2821).** A tests link the code shows that a kept rule or a recorded rejection covers is listed under `relationships.ignored`, each with why, and counted in `summary.relationships.ignored_count` and the layer's status sentence. It is no longer drift (a rule's link read as a difference) and no longer dropped unseen (a recorded rejection's link). `codebase_extract` no longer reports a rule that only left links out as `decidedNothing`.
- **`files` and `since` reach every list of `codebase_verify` (#2817).** `consumedApis` (its counts too), `acceptedGaps.contradicted` and the `suggestionDrift` lists were left whole. A finding about an element is scoped by that element's own files, not every caller of the same host or variable; `since` only orders `acceptedGaps.contradicted`, since a change to the model alone can bring one. A modelled client is found in any file that calls the API, not only the five the card samples (it read as a client the model lacks). `relationships.accepted_gaps`, which the report held and the MCP answer left out, is listed. `changeset_verify`'s `layers` and `ids` now narrow `onChangedFiles` in the default answer, as they did with `sections`.
- **A small default `codebase_verify` page counts the suggestion groups** before it shows fewer than 5 differences a list.
- **A new file named like a pattern, such as `app/[id]/page.tsx`, is read as not there at the base.** `git show` prints nothing for it, so `since` read it as an empty file that was already there.
- **A base edit no longer lands on another element that took the id (#2775):** when a plan deleted an element and gave its id to another, an edit the base then made to the deleted one landed on the element that took the id. When two elements swapped ids, nothing said so. A rename now records the element it was made on, as the plan found it (`madeOn` on the staged change, in `changes.yaml` and the REST changeset), and a landing that would give away the id of an element the base has edited since is refused, as below. A swap undone before anything landed leaves nothing staged, and each base edit stays on its own element. `changeset_show` marks the update "(another element takes this id)", `changeset_overlaps` reports a plan that edits the replaced element beside the one that gives its id away as a conflict, and the warning about a base branch that will conflict names such an edit, which a `git merge` after the landing could still put on the wrong element. A renamed element now keeps its own stored id (UUID) when it lands, where it got that of the element it replaced, or a new one at a free id, so a later landing knows which element the base has, and a plan that depends on the rename still lands once that is staged again. A relationship that named the replaced element by that UUID names the id instead. When a slice of the plan has already landed the element that takes the id, the plan's update is an edit of it: a field both changed is refused, or kept with `onConflict: "keep-base"`. A changeset staged before this holds no `madeOn`: where such an update's two sides were created at different times and the base edited the element since, its landing is refused too.
- **A landing of element changes is refused where an edit would reach the wrong element or be lost with one that moved or was replaced (#2775):** cases that used to land, some naming nothing. The plan edits or deletes an element whose id the base has given to another, with or without its name. The plan moves an element (a rename, also to a free id, or a swap) that the base has edited or moved since, or moves one to an id the base gave to another element, whatever its name. The plan gives an element's id to another and the base has edited, deleted or moved the first since, or what the base has there can't be told apart. An element with no creation time whose id the base gave to another of the same name counts as another. The refusal names both elements and the values, writes nothing whatever `onConflict` says (`keep-base` included), and is settled by unstaging the changes to those ids (`changeset_unstage`) and staging again what is still to do; the drift's `merge` has it as `unclear`. An element the base deleted and made again under the same name is still the same element, and a plain delete, which gives the id to no other, still lands over a base edit and names it. **Not covered yet:** some of what `changeset_merge` stages from a branch that moved elements (#2935: a link the other branch added or removed on an element this one renamed, for one); a `git merge` through the model merge driver (#2851); and two plans, one deleting an element and one giving its id away (#2855). A rename an older version staged with a new name still loses a base edit to the element, and one of two elements created at the same moment can be taken for the other.
- **Every staged change says which element it was made on (#2866).** An add, an edit and a delete now carry `madeOn` too, with the element's stored id (a rename already had it, with the whole element). The landing, the view and the validation read it, and no longer work out from names, times and content which element a change is of, except in changes an older dr staged. A change of an element or of its links is refused, naming both elements, where two elements of the base have its stored id (copied by hand, say: the refusal gives an `id` to put in the model file), or where a 0.25.0 dr swapped two in the base without their stored ids. A plan's file grows by about 2%. `changeset_merge` stages an element the other branch renamed as that rename: landing it lost the element, or left its links behind (#2935). One that this branch changed or moved too stays where it is and is listed as `moved-there-changed-here`: rename it with `model_update` and `newId` if the move stands.
- **A plan's links stay with their elements (#2866).** A staged link named its ends by id alone, and what a delete or a rename did to links was staged as if someone had made those changes. So when the base moved an element too, or a delete was unstaged, a link could land on another element, come back after it was removed, or be lost. A plan now holds only the changes made to links, each with the elements it was made on (`madeOn` with `source` and `target`, in `changes.yaml` and the REST changeset), and what its deletes and renames do to links is worked out from the base as it is: by the view, the validation and the landing alike. The link changes that follow from a delete or a rename stay in the file for an older dr, marked `implied: true`. A link the base made or changed on an element the plan renames goes along, with the base's properties, and one the base removed stays removed. Unstaging a delete or a rename brings every link back as it was, and a removal made on purpose stays. A landing is refused, whatever `onConflict` says, only where the plan and the base changed one link in different ways, the plan's link is on an element that is gone, or an older dr dropped the record that says which elements the plan's change was made on, or whether a removal was on purpose, and the readings would land different links; it names both sides, and what to unstage and stage again. Unstaging is refused for the same reason, with the same advice. A removal that finds no link to remove still lands, and the answer names the link and what has its ids now. `changeset_unstage` of a link takes back the plan's change to it; one that is there or gone only because of a delete or a rename has none, and the answer says so, in `dr changeset unstage` and `discard` too. A plan keeps its newest 200 unstaged and rewritten changes, and now also the older ones that say which element a staged change is on: at most two for each element a staged change names, and those a staged link removal was made with, gone once nothing staged names the element.
- **A reviewed commit that fails leaves the plan as it was (#2866).** The commit takes out the changes the reviewer dropped before it lands the rest. Where the landing then failed, they were put back, but not the links whose changes that had rewritten. Where one of the dropped elements has been changed in the plan meanwhile, they stay out, and the answer says so: before, two changes of one element were staged and one was lost. A write of a changeset that fails midway now puts back the files it had written, too: the next read could drop staged changes.
- **A landing that can't make one of its changes is refused, and changes nothing (#2866).** It answered `committed` and counted the change under `failed`: an edit of an element the base had deleted was lost that way, and the rest of the plan landed. The refusal names the change and what to unstage, and the model and the plan stay as they were. `failed` in the answer is now always 0. Deleting an element that is gone, adding one that is there, and an edit that the plan's own delete follows still land. With several plans in one call, the ones before the refused one stay landed, as before.
- **A landing that would leave a link with nothing at one end, or one element at two ids, is refused (#2866),** where the base doesn't have that fault already, and the refusal gives the `changeset_unstage` call that takes the cause back. Two branches of a plan that git merged could land either without a word. So is a delete where the base has since given the id to another element, made another of the same name there, or changed the element's name: stage the delete again if it is still meant. And so is a rename to an id the base gave the same element too, where the plan had edited it, or had deleted the element that was there and the base moved it away: the edit, or the delete, was lost. So is a rename of an element the base has deleted, which brought it back, and an add where the base has moved an older element of that name to the id, which was skipped.
- **A call at an id leaves what is staged there for another element (#2866).** Where a plan gives an id from one element to another, an unstage or an edit there could drop or take along the other one's changes: a delete was lost, half a rename was undone without a word, or a link went with an element it wasn't on. Each now takes its own changes only, `changeset_unstage` says which half of a rename stays and how to take it back, and a call that would drop a delete is refused and names both elements.
- **Moves that are refused or land whole (#2866).** An edit or delete of an element the base has renamed to a free id is refused with the id it has now; it failed, or was skipped without a word. So is a plan that moves an element and leaves it at its old id too, as a rename does once its delete is unstaged; an element the plan adds at an id the base has given to one of another name, where the add was skipped and its links went to the base's; and a rename where the base has given the id to another element, which staged that one's content for the plan's. An element a plan moves away and back to its id keeps what the base gave it in between. A part of a plan takes a link that moves with an element whole or not at all, and `leaveStaged` that names one half of it is refused.
- **Deleting, unstaging and making again many links is one write (#2866):** each took a write per link. Deleting an element with 2,000 links took over three minutes and takes under a second. A plan's file is also read faster: an edit in a plan of 4,000 changes took 1.3 seconds and takes 0.3.
- **Git merges two branches of one plan by element, or stops (#2851).** The plan's files were merged by line, so an edit could land on the element that took another's id, a change one branch had unstaged could come back, and an element or a link could be lost, all without a word. dr now registers a merge driver for them (`dr merge-changeset`, `merge.dr-changeset`) in each clone where it registers the one for the model files. Branches that staged different things merge as before, in a rebase and a cherry-pick too.
  - **Changed behaviour: some merges that went through now stop.** Where one branch deletes what the other edits or renames, or unstages a change the other goes on from, or both set one field differently, the merge is a git conflict that names the elements and gives a `changeset_unstage` call for each branch. A rename on one branch beside a delete on the other landed before, with the rename kept: it is asked about now. dr doesn't read the plan until the conflict is settled.
  - **A merge by line is checked when the plan lands:** one made by a host's merge button, or without dr on the PATH. The landing reads git's merge commits of the plan and refuses, with the call that clears it, where the two branches clash or the lines came to something else. A squash merge or a rebase made without the driver leaves no such commit and is not checked, as before.
  - **What is added to a clone:** `merge.dr-changeset` in `.git/config` and two lines in `.git/info/attributes`, beside any you have. To keep it out, set `git config dr.changesetMerge false`, and delete the two lines if they are there. `dr upgrade --dry-run` and `project_upgrade` list them.
- **Two branches of one plan keep the order of their changes (#2866).** Once git merged them, a change numbered like one of the other branch's got a new number, and one staged after it could then come first: a link given other properties lost them, and the older of two edits won. What followed is numbered after it now. Review decisions on those changes are asked for again. Unstaging a change on one branch no longer drops the other branch's change to the same element. Where one branch moves an element and the other edits it at its old id, that edit was lost without a word: the landing is refused, and names both ids.
- **Plans an older dr staged or has written to (#2866)** carry no record of a link's elements. Links and removals are read from the ids and the order, as an older version leaves them, and land on their elements in more cases than before, not in all. Where the base has since given an id that such a link names to another element, nothing shows which of the two is meant: the landing is refused with both named, where it landed on the one there now, right or wrong. Where an id of a link has had two elements and the plan's rows, landed one by one as an older version lands them, leave another link than read by their elements, staging, unstaging and landing are refused the same way. Some still land wrong without a word, as before or where 0.25.0 landed them right: most often where the base has also edited the element that took the id, so that its name fits it, where a 0.25.0 dr landed a swap in the base, which left the stored ids at the old places, or where it wrote to the plan partway. After git merges two branches of a plan that an older dr has written to, it can be unclear whether a link was removed on purpose, or which of two sets of properties is meant, or one branch deletes an element whose id the older dr gave to another on the other: the landing is then refused, with what to do, also where it happened to come out right before.
- **A link's properties can be changed in a plan (#2866):** `relationship_delete` and then `relationship_add` with other properties, as the tool advises, answered `restored` and kept the old ones. Both changes are staged now, and the new properties land, with a part of the plan too. Where the base has added the same link with other properties, the drift says the plan's don't land.
- **A part of a plan lands both halves of a move or neither (#2775):** `changeset_commit` with `ids`, `milestone` or `withSourceReference` could land an element at its new id and leave the delete at its old one staged, where an edit the base made in between was lost. Such a part is refused with the id to add, and `crossing: "include"` brings the other half along.
- **A conflict in updates an older version stacked can be settled (#2765):** an older version could stage two updates of one element, say one that set the description and one that set it back. A landing refused for such a field said to send it again, `model_update` answered `unchanged`, and the landing was refused again. The landing, the preview and the views now read stacked updates as the one they amount to, as the next write folds them: that field reads as never changed, the base's value stays and is named, and sending the plan's value lands it. A field a later stacked update changed over a value the base had moved is now refused, as it already was after a fold; send it again to land it. An update that recorded no element it was made on gets one when the element is next updated, so `description: ""` clears the description, and a later conflict can be settled.
- **A reader no longer sees a model file half written (#2869).** A second process could read the manifest while it was being written and get parts of two writes. The manifest, layer files, `relationships.yaml`, landing files, and what a migration or a backup restore writes are now replaced (a temporary file, then a rename), keeping a symlink, the file's mode and, as far as the writer may set them, its owner and group. Changeset and annotation files were already replaced (#2132); a symlinked one is now written through, not replaced. A hard link to a replaced file no longer follows it. Files you name with `--output` are written in place, as before. A temporary file that a cut-short write leaves is not read, and a new `documentation-robotics/.gitignore` (`*.tmp`) keeps it out of git: commit that file. It costs about 0.4 ms for each file written.
- **Every reconcile call `project_status` suggests names `purpose: "reconcile"` (#2876).** When the manifest's `reconciled.read_commit` isn't in the repository, the suggested run made a verification record, which never lands, so the drift stayed. The refusal to land a verification record, `/dr-plan` and the `dr_change_planning` skill name it too.
- **A saved extraction run is not reused once the code is indexed again (#2856).** At the same commit with no file the run read changed, a decision or preview after a re-index (a changed ignore list, a new analyzer mode) planned from the old run, so symbols could be missing without a word. The call now reads the code and says so (`scope.savedRunNotUsed`), as it does for a run that doesn't say when its index was taken. With a file it read changed since the run, or a commit since, it is still used, so that decisions on the changed files wait, and `scope.savedRun.indexedSince` says what only the new index holds is not in the plan.
- **A rule's warning counts only what it changed (#2785).** Symbols that already had an element, in the model or staged in the changeset, were counted as suggested elements that are "not staged" (by a `none` item) or decided differently (by a typed one).
- **The same-file advice no longer replaces an element's source locations.** Cards and `decide` answers said to add one more location with `model_update` and `sourceFile`, which replaces the ones the element has; they say `addSourceLocation`.
- **`planCoverage` no longer says `none` of a planned update whose code is there (#2720).** An element the model has, in code the range changed, is a candidate with `codeChanged: true` to read (counted in `planCoverage.codeChanged`); one the range left alone, or one outside a run limited by `files`, says which. A narrower run no longer lists a planned element twice, and leaves what an earlier run said of an update it didn't read. Candidates whose symbol holds the planned name are listed first.
- **A `model_update`, `gap_accept` or `gap_reopen` list that settles a landing conflict shows what the base held** (#2863). Its answer pointed at `resolvedConflicts` and left it out, and sending the list again didn't bring it back. Each item concerned now carries it, and is listed whatever the `limit`. A long base value, or any in a very large list, is given as `baseBytes`, with the `model_show` call that reads it.
- **`changeset_merge` works when the project is reached through a symlink.** It failed with git's `is outside repository`, as for any project under macOS's `/tmp` or `/var`.
- **`changeset_verify` no longer rewrites `last-verify.yaml` when only the time or the commit changed** (#2864). The file is tracked, and committing it moved HEAD, so the next verify rewrote it. It keeps the date of the first verify with that result, and the landing warning says so.
- **`changeset_verify` matches a planned `depends-on` or `uses` link whose source's code calls the target**, inside the source's closures too, where the as-built changeset lacks the link (TypeScript and JavaScript). It was listed as not found in the build, or as a call path or suggestion to check (#2709).
- **A rename keeps who staged a link it moves**, so a suggestion you accepted doesn't read as your own edit afterwards (#2806).
- **`changeset_verify` says which suggested links nobody decided name an element the build adds** and are neither planned nor built; no list had them (#2813).
- **`changeset_verify` reads a method called on a generic or returned instance as the declared method**, where it reported it could not tell (#2709).
- **A `codebase_extract` answer names the call that reads what it only counted.** A run whose cards are more than a page puts the `view` call first in `next`, with the run's changeset and `since` (#2757). A preview that would leave cards names the preview read before the real run (#2833). A `page` hint keeps the `pageSize` the call named, so following it skips no cards.
- **A preview read follows the `since`, `layers` and `files` it names.** A `preview: true` read (`view`, `list` or a later page) that names a `since`, `changeset`, `layers`, `files` or `forAdded` previews with them first, then reads; one that names none reads the last preview. It was refused when an earlier run's cards waited under another `since`, and whenever it named `files` (#2826).
- **`detail: "full"` no longer empties its lists and cuts to one card because a range has many files.** The lists of files read and not read are shortened last, with the `list` call for the rest. A page that still doesn't fit is cut and names the offset for the rest (#2809).
- **`list: "suggestedLinks"` holds more links a page.** Call sites name their symbols without the code graph's project prefix. After a `decide` the list takes what the run's answer leaves of the budget, at least half of it, and keeps the `limit` asked for on its next page (#2677).
- **`list: "notElements"` takes `files`**: a file, folder, glob or `file#symbol`, with how many decisions are recorded in all (#2473).
- **An analyzer that won't start says why, and what is running (#2786).** `dr` dropped the analyzer's own refusal and its last words on stderr, and suggested a longer timeout and `--version`, which can't help while the shared analyzer process is busy or hung. The error now carries the analyzer's reason, and names your account's running `--cbm-daemon-internal` process and index runs with their process id and age. `dr` stops none of them, and leaves the analyzer's advice to stop one out of its own messages, the stderr it repeats included.
- **`changeset_verify` no longer says no analyzer is installed when the installed one failed to start (#2807).** Its note says it could not be started, with the error and what to try.
- **An index built by another analyzer names both sides (#2688).** A terminal and the dr MCP server can resolve different `codebase-memory-mcp` installs. The index now records the binary that built it, and the stale reason, `codebase_index`, `dr analyzer index` and `dr analyzer status` name each side's version and path before rebuilding. `dr` still picks neither. An index from an earlier `dr` names a path for one side only.
- **When `detect_changes` can't resolve a commit, `codebase_extract` says to run again, not to re-index (#2689),** and records what a report can be read against: whether git resolves both commits at that moment, and which analyzer daemon ran. It already asked twice before falling back to git's changed lines, and the cause isn't known.
- **Creating a plan no longer slows down as a farm's plans add up (#2549).** Listing the other checkouts' plans (`changeset_create`, `project_status`, `changeset_overlaps`) asks git a fixed number of times instead of several times per checkout, and reads a changeset's `metadata.yaml` again only when the file changed. On a farm of 27 worktrees holding 120 plans, one create went from about 1.8 s to 0.5 s, and 120 creates in a row from 220 s to 66 s. What the listing says is unchanged.
- **A changeset folder left behind no longer stops a run (#2773).** Checking out a commit from before a changeset removes its files and leaves its ignored `base-index.json`, and `codebase_extract` then refused with "corrupted (missing metadata.yaml)". A folder with nothing staged in it (empty, or holding only files `dr` derives) is now no changeset in that checkout. One that holds staged work and lost a required file is still refused, naming the folder and how to restore it. No folder is deleted.
- **`changeset_verify`: a shared file alone no longer pairs two elements that name different symbols in it.** `Order.cancel` and `Invoice.cancel` are different symbols, and so are two paths that only end alike. Such a pair is made only when the descriptions and names also read alike and the planned element's own symbol isn't found declared, so a rename within a file still pairs. Otherwise the planned element is unverifiable, with the declaration found or the built elements in the file as candidates. `codebase_extract`'s plan coverage follows the same rule (#2693).
- **`changeset_adopt_unplanned` doesn't take a built element that may be a planned one under another name.** It is listed in `notTaken` with the planned element it may be and the call that takes it by id, so a bulk call doesn't land both (#2693).
- **`changeset_verify`: one planned link already in the base is no longer reported as the plan having been applied before it was built.** `confidence` and the reasons say what the base already holds; only a committed plan's matches are called possibly the plan matching itself (#2693).
- **`changeset_verify` no longer says to extract again for a hand-added element of a type extraction can't produce.** The note on as-built elements that share an id with the plan's adds says to confirm those in the code, as it does for one whose files extraction makes no cards from (#2727).

- **Your git display settings no longer change what `dr` reads (#2777):** with `log.showSignature` on and signed commits, `project_status` reported the code drift as `unknown`, and settings such as `diff.noprefix`, `diff.renames`, `log.follow`, `log.showRoot`, `status.showUntrackedFiles` and a textconv driver changed what extraction, the drift count and stale changesets read. Every git call that reads now sets them for that call, the CI model check's included. Your git config is not changed, and settings that say what a repository holds (`core.excludesFile`, `core.autocrlf`) still apply.

- **The test suite leaves your machine as it found it (#2778, #2513), for contributors:** tests now run git without your global and system config, under `npm test` and a bare `bun test` from `cli/`, and a temporary project's code index is deleted with the project. Indexes left by earlier runs are not removed.

- **`fresh` means the analyzer holds an index of the project.** `dr analyzer index`, `dr analyzer status` and `codebase_index` read only DR's own record of the last run, so after the analyzer's index was deleted or its cache cleared they said the index was fresh. They now ask the analyzer (one call): `dr analyzer index`, `codebase_index` and `codebase_extract` index again, and a status read says the code is not indexed. A worktree whose index was deleted no longer passes on its main checkout's, and a damaged index is rebuilt. `codebase_query` and the other graph reads say "The code is not indexed" and name the call, instead of the analyzer's own "project not found" (#2812). `project_status` still reads local files only.
- **A committed change to a YAML file makes the index stale.** Only source code counted, so a change to an Ansible task file, a workflow or a Kubernetes manifest, which the graph holds, left the index reading fresh. YAML and other declarative and configuration files the analyzer makes nodes from now count, as do decision records; other documentation, generated files (lockfiles, snapshots, changelog fragments) and files the analyzer skips don't. Uncommitted edits are judged by the same list, and `codebase_index` now indexes again, without `force`, when content the index read uncommitted is no longer what any commit holds. What the model drift counts as code is unchanged (#2815).
- **A refused write says which shapes it accepts (#2474).** The tools that take one thing or a list (`model_add`, `model_update`, `model_delete`, `relationship_add`, `relationship_delete`, `changeset_unstage`) name both forms when a call sends a list under a name the tool doesn't take (`changes` was answered "did you mean `changeset`"), or sends the list argument as something else. `model_update` reads `changes` as `updates` when it is a list of updates, or one update with its `id`, and the call has no `id` of its own; a description string or a single update's fields wrapped in `changes` is refused with both forms, not under the name `updates`.
- **`changeset_verify` with `against: "code"` or `"base"` names the object form (#2474)**, when no changeset has that name. The adoption tools do the same.
- **`model_list`, `model_info`, `dr list` and `dr info --layer` answer a layer with no elements as empty (#2728)**, not as "Layer not found". Inside a changeset they also refuse a name that is no layer, which they answered as empty.

## [0.25.0] - 2026-12-29

A change planned in the model lands as the changeset shows it, and verify separates what it found missing from what it could not check. Edits keep what they don't change, a rename leaves no copy under the old id, a plan can land after the slices built from it, and a part of a plan can leave chosen links staged. `changeset_verify` calls something missing or absent only on evidence, and lists the rest to check. `codebase_verify` says how much of each layer it compared and, with `since`, which drift was there before the branch. `codebase_extract` accounts for every file of a range, keeps the decisions already made when the branch moves on, and can be limited to some of the files.

**Specification Support:** v0.21.0 (unchanged: there is no spec migration to run)

**Upgrading from 0.24.0**

What scripts and agents read has changed:

- **`changeset_verify`: a low `missing` count no longer means every planned link was found.** Most links it could not confirm are under `unverifiable` with `notFoundInBuild: true`. Read `summary.relationships.notFoundInBuild` as well as `missing`, and read the code for the links it lists (#2803). Most planned link deletes the built side still has are now in `deletionsToCheck`; `deletionsNotDone` keeps those the build stages again (#2400).
- **`codebase_verify`: a layer that was only partly compared reads `partial`, not `in_step`.** A script that passes on anything but `drifted` or `not_checked` should test for `in_step` (#2633).
- **`codebase_extract`: `plan` replaces `previousActive`, and `extended.changedDecided` is gone** (see `carried`). `scope.changedFiles` and `scope.deletedFiles` count every file of the range (#2472, #2653, #2632).
- **`dr validate` and `model_validate` have two new warnings**, for ids that don't match the name and for test sketches no coverage target composes. `--strict` fails on them, as on any warning (#2382, #2443).

Calls that worked before may need a change:

- **Pass `rootPath` on every MCP call that writes, stages or indexes when the repository has more than one worktree**, or when the session's folders are in different checkouts. This includes `changeset_verify`, which now writes a note. Without it the call is refused. A session pinned with `DR_MCP_ROOT_PATH` is not affected. Remove worktrees you are done with (#2701, #2341). A `rootPath` that doesn't exist is refused too (#2312).
- **`codebase_extract` with `since` and `files` and no `changeset` now starts a run limited to those files.** To narrow a pass inside an earlier run, name that run as `changeset` (#2444).
- **A `since` run that verifies a change no longer makes its as-built changeset active.** A write after it, such as `model_add`, goes to the active plan or, with no changeset active, straight to the base model. Use `decide`, or name the as-built changeset as `changeset` on the write (#2472).
- **Rules in `extraction-rules.yaml` may decide some cards differently.** The rule that covers fewer cards wins, whether it says `none` or a type; two that disagree and overlap only in part leave the card open. Preview a run first (#2660).
- **A `decide` item can be held for moved code.** One that types a moved symbol without saying which `element` it is waits for your answer: name the element, or send `separate: true` (#2658).
- **A changeset name two changesets share is refused.** Use the id (#2738).

Before you go on with work in progress:

- **Run an open extraction again before deciding on its cards.** Decisions already made stand (#2670, #2653).
- **Upgrade everyone who works on a model, and its CI, before committing a record limited by files.** A 0.24.0 dr doesn't know `scope.limitedTo`: it reads the record as covering the whole range, so it can call unread code missing and leave unread files out of the drift (#2444).
- **Commit `last-verify.yaml` with the plan.** `changeset_verify` now writes it to the plan's folder, and a plan landed without one gets a warning, not a refusal, if the branch changes code (#2432).
- **In a changeset with `dependsOn`, a rename staged by 0.24.0 of an element the dependency adds** still leaves the old id: `model_delete` it in that changeset before landing (#2750).

When you run `dr upgrade`, `dr init` or `dr analyzer tier1`:

- **`.gitignore` may gain a last line naming a `tier1.json` that holds an API key**, where git would otherwise add the file. If you keep files under `.dr/` tracked (`--dot-dr keep-tracked`, or `gitignore: "keep-tracked"` on `project_upgrade`) and a `.gitignore` inside `.dr/` shows that file, the line can be `/.dr/`: the tracked files stay tracked, but new ones there no longer show in `git status`. The upgrade preview says so first (#2782). A key is not written into a `tier1.json` git would add (#2766).
- **A repository git can't read stops the upgrade** before anything is written (#2745).
- **Models from before spec 0.16.0:** an HTTP, HTTPS or REST application interface with no `interfaceType` is now listed for you to review instead of being set to `api`. If an earlier release migrated your model, check the `api` values it wrote (#2453).

### Added

- **An extraction can be limited to some of a range's files (#2444):** someone checking merged work whose range also held other PRs' commits had to filter the cards by hand. `codebase_extract` now takes `files` with `since` on a first run, such as a diff's file list: cards, counts, suggestions, notes and the record cover only those files, and the answer says what of the range was left out and which entries name no file of it. The record is a verification record that carries `scope.limitedTo`; `changeset_verify` against it reports what it can't place in those files as unverifiable, planned `tests` links, call paths and link deletes with an end outside them included (source-reference candidates are still offered from the whole range), and the drift check credits it for those files only. Changed: `since` with `files` and no `changeset` always means such a limited run; before, it narrowed a pass inside an earlier run of the range when one was found (name that run as `changeset` to do so). A 0.24.0 or older dr ignores `scope.limitedTo` and reads the record as covering the whole range.

- **Test cases without a sketch are named at PR time (#2419):** a range could add a test file and nothing said the model had no sketch for it. `changeset_verify` lists `testsWithoutSketch`: by file, the cases in the test files the range changed that no test case sketch names in the plan, the as-built record or the model, new ones apart from older. Landing the plan, and its preview, warn about files with new cases and are never refused for them. A kept rule sets a file's tests aside (`as: none`, with `files` and `label: TestCase`). JavaScript and TypeScript tests are read; Python, Go, Java, Kotlin, C#, Ruby, Groovy and Scala test files are named, for you to read.

- **Links whose calls a range removed are listed to check (#2712):** ten functions stopped calling one loader and eleven links of the model were left untrue, with nothing saying so. A `codebase_extract` run with `since` lists `linksToCheck`: the model's links that a call supported at the base and none does now, each with the call the base had (`callAtBase`) and, where something may still hold the link, `stillUsed`. Both sides are read from each element's own code, so the base needs no index. Outside JavaScript and TypeScript a link is listed only when the caller's file no longer names the callee at all. Nothing is staged and none is drift: a call made under another name (an alias, a dispatch table, an injected dependency, an event) is not seen, and the list says so.

- **Status shows what a landing left behind (#2349, #2634, #2687):** `changeset_commit_preview`, `changeset_commit`, `dr changeset commit`, the viewer's Apply and, for the active plan, `project_status` warn when the base branch changed, since the branch left it, what the plan changes, so that the two will conflict; a relayout of the same file does not warn, since the merge driver merges it. After a merge brings model changes in behind a landing, `project_status` says the landing is not the last model change and lists the text it brought that names an element the plan deleted, to read, never as drift. For a landed plan, its next step verifies against the code, where it named the as-built record, which reads as empty once the model holds the landed changes.

- **A plan can land after the slices built from it (#2337):** a milestone plan and the slices staged under its ids edit the same elements, and once the slices had landed the plan was refused until every changed field was sent again by hand. `changeset_commit` and `changeset_commit_preview` take `onConflict: "keep-base"` (parts and `changesets: [...]` included), and `dr changeset commit` takes `--on-conflict keep-base`; it is off by default. A field both the plan and the base changed stays the base's, the plan's other fields land, and the result names each value kept beside the plan's (`kept`, marked `bothChanged`); the preview also names an element left with nothing to land, and the committed record shows the value that stands. The refusal now gives both values and names the option. Fields only the base changed already stayed the base's, and adds it already had were already skipped (#2732).

- **Renamed ids and loose test sketches are named (#2382, #2443):** an update that changed an element's name and kept its id, and a test case sketch no coverage target composed, landed without a word. `model_validate` (and `dr validate`) now warn about both, as the kinds `id-name-mismatch` and `uncomposed-sketch`: the counts come with the first five and the call that fixes each, `warnings: [kind]` lists them, and `dr validate` prints five and lists the rest with `--verbose` or `--output`. `changeset_commit_preview`, `changeset_commit`, `dr changeset commit` and the viewer's Apply name the elements the changeset renames without moving the id, and the sketches it adds that no coverage target composes. An id an earlier naming rule gave does not count; one chosen by hand (`dr add --name`, `newId`) does, and stays listed. A sketch that accepted having no coverage target (`gap_accept`) is not listed; a flagged gap is. Where an element's stored type is a short form (`service` for `business.businessservice.x`), `renameId: true` keeps the id's type segment, where it moved the id to `business.service.x`. Both are warnings: nothing is refused, renamed or linked (`--strict` and `strict: true` treat every warning as a failure, these included). On a model with many unlinked sketches the warning count rises.

- **A write can name its changeset (#2249):** staging into a changeset that isn't active took two `changeset_activate` calls around the write. `model_add`, `model_update`, `model_delete`, `relationship_add`, `relationship_delete`, `gap_accept`, `gap_reopen` and `codebase_tests` take an optional `changeset` (id or name). The call stages there, validates against the model as that changeset leaves it, names it in the answer, and leaves the active one as it was. An unknown name, one several changesets have, and a landed, discarded or recorded changeset are refused with what to do instead. A named write is allowed in changeset-only mode. The ready calls that take a value into a plan (`takeBuilt`, `notTaken`, a stale location's removal) and `changeset_brief`'s call to reopen a gap name the plan, so it need not be active when they are sent. `changeset_adopt_unplanned` compares the active changeset with the plan by id: an active changeset of the same name took its writes. Without `changeset` nothing changes.

- **Drift entries say whether they were there before the branch (#2315):** with `since`, `codebase_verify` marked an entry by its file, so an old route in a changed file read as the branch's own. Each entry in `in_graph_only`, `in_model_only` and `relationships.in_graph_only` now carries `difference_at_base`: `absent` (the same difference was not there at the merge base), `present` (it was) or `unknown` (it can't be told: a symbol moved, the base can't be read), with `difference_at_base_why` when the reason is the entry's own. `range` and `range.lists` count the three. It reads the base's version of the files and the base's model, not an index of the base, so `absent` and `present` are said only where those two show it and anything in doubt is `unknown`. The compact form, the default with `since`, now also lists an `absent` entry, and an `unknown` one with a reason of its own, whose file the range left alone (the model changed), puts the drift lists in the order `absent`, `unknown`, `present`, and says how many it did not list (`not_listed`).

- **A partial landing can keep a link to a base element staged (#2290):** a staged link between a chosen element and one already in the base landed with the part though what it describes was not built, and the preview did not list it. `changeset_commit` and `changeset_commit_preview` take `leaveStaged: [{source, predicate?, target, op?}]` with `ids`, `milestone` or `withSourceReference`, and the part's `linksToBase` lists the links it takes to elements it does not land, in that form. A name that matches no staged link is refused. `ids` also accepts an element the plan only links, which takes its links.

- **`changeset_adopt_unplanned` takes the as-built record's updates and link deletes (#2704):** they were left out, and link deletes without a word. Fields the record updated are staged into the plan as a `model_update` batch, and with `deletes: true` the link deletes too. `notTaken` names what it did not take, each with the calls that do: a delete without `deletes`, a field the plan gave its own value (never overwritten), an accepted gap, a field no call sets.

- **`model_update` takes `descriptionPatch` (#2442):** changing one sentence of a long description meant sending all of it again. `descriptionPatch` is a list of edits, each `{oldText, newText}` or `{append}`, applied in order to the description as the active changeset leaves it, alone or per item of `updates`. An `oldText` that is missing, or occurs more than once, refuses the whole update and writes nothing; an edit whose result is already there is not applied twice. It cannot be combined with `description`.

- **A test file's row in `codebase_verify`'s testing layer carries one ready call for its suggested test cases (#2471):** hundreds of `suggested_to_check` entries came with no bulk path. Read with `sections: ["test_files"]`, a `test_files` row with any now has `call`, a `codebase_extract` `decide` call that takes that file's suggestions as test case sketches, as the agent's own decision. It is offered and never sent, and cards no answer has listed are held until `confirm: true`. Where `.dr-verify-ignore.yaml` covers other suggestions of the file, the call names the tests it takes. `tests_to_check` has no call and no "checked" mark: the list stays until the model changes.

- **A landing says what it was checked against (#2432):** `changeset_verify` (and `dr changeset verify`) leaves a note on the staged plan it verified, `last-verify.yaml` in the plan's folder: what it was compared with and what it judged, and how much of the plan was built, missing or unverifiable, or that it failed. It is written for a verify against an as-built record, against the base with `extracted`, or against the code (not in a read-only chat), and a repeat with the same result at the same commit leaves it alone; commit it with the plan. `changeset_commit`, its preview and `dr changeset commit` / `apply` read it: a plan with no note, one whose last verify failed or found nothing it planned, or one with changes staged since it, lands with a warning that names the calls (`codebase_extract` with `since` and `plan`, then `changeset_verify`). Nothing is refused, and a branch that changes no code (only the model, changesets and Markdown) is not warned. The landing's summary says what the last verify found, and its result carries it as `verifiedWith`. The viewer's Apply carries the warnings in its response. `changeset_verify` is therefore no longer read-only: it writes that note (and no element).

- **A `decide` item on a card takes `element` and `description` (#2628, #2534, #2417):** `element` names the element of the plan or the model the card is. A planned one is staged under its own id and name; one the model has gains the card's code as a source location. A test case sketch takes one test (one `it.each` counts as one): a second live test is refused. `description` is staged with the element.

- **`reject` takes code no run showed, as `file#symbol` (#2378):** code outside the `since` range could only be dismissed with a kept rule. Code an element names is not recorded, and a symbol its file does not have is recorded with a warning. `notElements.inRange` counts the symbols of a range that earlier decisions left out, so a run with no cards says why.

### Changed

- **A planned link reads `missing` only on evidence that the code lacks it; the rest are listed to check (#2803, #2759, #2707, #2713, #2729, #2722, #2734):** an answer agents and scripts read changes. `changeset_verify` and `dr changeset verify` counted a planned link the build didn't show as missing unless a rule named its case, so links the code has read as gaps.
  - A link is now `missing` when an end of it is not in the build, or when the code that would show it was read and doesn't use the other end, and the code index has both ends and no calls between them. The reason names what was read.
  - Most other links the build doesn't show are `unverifiable` with `notFoundInBuild: true`, with the line or the files to read, and why. Without a fresh code index, that includes the links only the code could settle. Code in languages other than TypeScript and JavaScript is not read for this, so links between elements built there are listed too. A link to software the project runs that has no source reference, or one outside the files of a limited record, is `unverifiable` without the flag.
  - Any link with the flag may be a gap: `summary.relationships.notFoundInBuild` counts them, a note leads with the number, the report lists each on its own line, and `last-verify.yaml` and the landing keep the count. A plan that read `missing: 3` may now read `missing: 0` with three links to check.
  - A planned `tests` link the build lacks is listed to check, as before, now with the test and target files and what the test's text shows. A link a sketch rename carried over is a probable match when the built side or the base model holds it under the old id and the renamed test still refers to the target.

- **`changeset_verify` says absent, not done, unchanged or missing only when the evidence shows it (#2371, #2400, #2684, #2685, #2819):** an answer agents and scripts read changes.
  - Against the code, a symbol the index does not hold while its file names it (a C or TypeScript file-level constant, say) is not checked, kind `notIndexed` with the line, never `absent`; so is a link with such an end, which read "no path". `absent` now means the file was read and does not name the symbol, or is gone. A route whose file holds only its last path segment is listed too, and says so. Against an as-built record, a C or C++ typed declaration or macro is now found as text.
  - A planned relationship delete the built side still has is listed to check, in a new `deletionsToCheck` list with the files to read, not under `deletionsNotDone`, unless the as-built record stages the link again or the range removed its call (#2742, below): extraction stages no relationship deletes, so the model still having the link says nothing about the code.
  - A planned add whose card a recorded rejection stopped names the rejection, the changeset that recorded it and the `clearRejected` call (`planCoverage` says it too). Where a kept rule that gives a type may cover the card too, it says the rejection may have stopped it, and names both rules. "Unchanged in the range" is said only when the range left the file alone; a symbol declared before in a file the range changed is `existed-before`.
  - `sourceReferences` no longer offers back a location the plan's own update removes, so `changeset_adopt_source_references` can't restore it.
  - A planned add, update or delete whose source files are all ones extraction makes no cards from (TOML job files behind a `technology.artifact`, or files `.cbmignore` leaves out) is unverifiable, with the files to read, not missing or not done, as long as one of them is there; links to an added or deleted one are unverifiable too, and so is a staged add compared with the base. It still reads missing when its files are gone, when extraction reads one of them, when it is an operation with a route, or when a file that would name its symbol doesn't (code in an indexed language, a Kubernetes resource or variable in YAML). A delete still reads not done while a file names the element's symbol, unless the plan gives that code to another element or the symbol is a resource's in YAML, which is yours to read.

- **Decisions stay with their as-built changeset (#2454, #2653):** a later `codebase_extract` run made a new as-built changeset for each commit, and the decisions of the one before had to be sent again. With no `changeset` named, a run now goes on with the staged as-built record of the same range and plan, at whatever commit it was read, and says so in `changesetChosen`. Its decisions stand, and `carried` says what became of the others:
  - A decided card whose code changed comes back first, with `checkAgain`: what was decided, and why. It stays staged until you decide it again, and also when the new decision can't be staged. A kept rule that says otherwise is named on the card (`keptRule`) and replaces nothing. Moving or re-indenting code is no change. This includes cards decided `none`, and elements added by hand.
  - A renamed test's sketch follows the test, with its relationships, when the body is the same and only one new test fits. The same holds for any staged element whose symbol was renamed.
  - A staged item whose symbol is gone is unstaged; one the run can't be sure of is listed under `carried.toCheck` and kept. `list: "carried"` reads all of them when there are more than the answer shows.
  - An element a new decision replaces is unstaged with the links staged at it; `carried.replaced` names them, so you can add the ones that still hold.
  - New cards are offered: no earlier decision is applied to them. `extended.changedDecided` is gone; those cards are check-again cards.
  - The warning in `changeset_commit`, and the note in `changeset_verify`, that a verification record is behind the branch give the whole call that brings it up to date (#2388).

- **A run never replaces the active changeset (#2472):** a `since` run made its as-built record the active changeset, so a `model_update` meant for the plan went into the record. A plan that is active now stays active, named with `plan` or not. Only a bootstrap or a reconcile becomes active, and only when nothing is. In the answer, `plan` (what the run is compared with) replaces `previousActive`, and `stillActive` names the active changeset whenever the as-built one is not it. `project_status` sends an active plan that has a staged as-built record to `changeset_verify`.
  - **After upgrading:** `model_add` and the other writes no longer reach the as-built changeset after a run while a plan is active. Decide cards with `decide`, or name the as-built changeset as `changeset` on a write by hand. Run an open extraction again before deciding on its cards: what a saved run holds has changed. Decisions made before the upgrade stand; those on files that changed since are listed once in `carried.cantTell`.

- **The spec 0.16.0 migration leaves `interfaceType` empty on an HTTP, HTTPS or REST interface (#2453):** it set `api` on every such application interface, in-process ones included. An interface with one of those protocols and no `interfaceType` now keeps none and is listed for review, also where MCP, GraphQL or gRPC is read from its name or description. REST and HTTPS are still written HTTP, and the other protocols still set the type. The plan, the upgrade run and `project_upgrade`'s applied result (`applicationInterfaces`) list every interface changed or left for review. The applied result's list is never shortened, and an empty `interfaceType` on such an interface is removed. A model migrated by an earlier release keeps its `api` values: check them.

- **Staged elements and links are counted once everywhere (#2697):** `dr changeset list`, `status`, `staged`, `preview`, `apply`, `commit`, `unstage`, `discard` and `import`, the viewer API's `changes_count`, a partial landing's `lands` and `stays`, the changeset's `stats` (`changeset_show` in full, the viewer's changeset detail, `dr changeset export`) and the comparison of a landed changeset with the base counted staged entries, so an element deleted and added again, or updates an older version stacked, counted more than once. Lists still show every entry, and say how many there are when that differs. The viewer API's `revision` is unchanged: it is a review cursor, not a count.

- **A call that writes is refused in a repository with more than one worktree when it names no `rootPath` (#2701):** a subagent in a worktree of its own shares its coordinator's connection, so when the coordinator's folders agreed, its write landed in the coordinator's checkout. A call that writes, stages or indexes and would act on a repository with a linked worktree is now refused, with the same refusal as for folders that disagree, listing the worktrees and the `rootPath` of each. Reads still answer, with a `note` naming the checkout they read, and start no automatic index. To upgrade, pass `rootPath` on every such call, from the main worktree too; leftover worktrees count, so `git worktree remove` those you are done with. A repository with one worktree and a session pinned with `DR_MCP_ROOT_PATH` are unchanged.

- **A call that writes is refused when the session's folders disagree about the checkout and it names no `rootPath` (#2341):** the write used to land in whichever checkout the server served, with the note coming after. The folders disagree when the client's roots are in more than one checkout, when the roots and the folder the server started in are in different ones, or when a client gives no roots and the server started outside the checkout it would serve. The refusal lists the `rootPath` of each checkout the session knows. Reads still answer and say which checkout they read, and start no automatic index. Some clients start the server in a project's main worktree while their roots name a linked one: worktree sessions there must now pass `rootPath` on every call that writes, stages or indexes.

- **Drift credits a plan only for what reached the model (#2623):** a verified, landed plan took every file its landing merge brought in out of the drift, also when its own as-built record added elements on a file that never reached the model. Such a file now counts as drift while the element's symbol is in it, in `project_status` and, for the paths it counts, in the CI check; the commits the landing reconciled stay out. An element a later commit took out of the model again, or that the model has under another id for the same file and symbol, did reach it, and a file the plan read and found nothing to add on stays credited. `codeDrift.recordedNotInModel` counts the elements and `list: "recordedNotInModel"` names each with its file, plan and record (`symbolNotFound` when the file no longer has the symbol: listed, and the file stays credited); `scripts/dr-model-check.mjs drift` lists them too. Records of any age are read the same way.

- **`codebase_verify` has a new layer status, `partial`: an answer agents and scripts read changes (#2633):** a layer where nothing differed among what was compared read `in_step` however little that was (1 of 144 technology elements). It now reads `partial` when any element was not checked or not indexed, or a code entry was held out for a stale index, with no percentage threshold; `in_step` means every element was compared. `drifted` is as it was, `not_checked` still means nothing was compared, and the coverage counts stay in the answer. The text and markdown reports of `dr analyzer verify` print it as "Partial", and the interpret block, tool description, server instructions and `dr_verify` skill say what it means. A script that took anything but `drifted` or `not_checked` for a pass should test for `in_step`.

- **`codebase_extract` saves what a run read, and decisions, accepted links, rejects and previews are planned from it (#2670):** each of these calls read the graph and the code again, 18 to 24 s for a range of this repository, to apply a decision on cards already shown. They now read no code: only the model, the plan, the rules file and the recorded rejections, fresh on every call. A decision on a file that changed since the run waits and is listed in `waiting`, with the call that reads the file, and the call's other decisions apply. When the run is missing or was read by another version of DR or the analyzer, a decision or a rejected card is refused with the call that reads the code again: after an upgrade, run an open extraction again before deciding on its cards. `scope.savedRun` names the run, and `unjudged` the elements whose files it did not read. The run is kept in the checkout's git-ignored `.dr/analyzers/extract/runs/`, with the text of the files it covers, uncommitted changes included.

- **A `since` re-run after a commit plans the whole range again from the merged run (#2670):** it still reads only the changed files, takes the rest from the saved run, and gives the cards a full read gives. The cards of unchanged files were carried as the earlier run read them, without calls and links that changed code had added to them. A changed rules file, Tier 1 setting or switch no longer makes it read the whole range.

- **`codebase_extract`'s `scope` counts and names every file of a `since` range (#2632):** `scope.changedFiles` and `scope.deletedFiles` count every file the range changed or deleted (DR's own folders left out), where they counted only the files in extraction's scope. `scope.files` counts them by what became of them, `scope.read` names the files whose symbols were read, and `scope.notRead` has a list per reason: `staleIndex`, `noCardKinds`, `noGraphNodes`, `outsidePass`, `vendored`, `notCode`. A shortened list names the call for the rest, `list: "rangeFiles"`.

- **`codebase_extract`'s decisions follow one set of rules (#2660, #2305, #2534, #2560):** a `none` item took every card it covered, ahead of more precise items of the same call. Now an item that names a card wins; among groups, the one whose cards are a part of the other's wins, `none` or typed, sent or kept in `extraction-rules.yaml`, whatever the order. The cards two disagreeing items share in part, or cover alike, stay open; where both are kept rules, `ruleWarnings` names them. Two items of one call can't share a `name`, and an item with a kept rule's name needs `keep: true`, which replaces it. A second item for one card is refused. A kept rule can decide a card differently from before where a narrower or wider one covers it too.

- **Each `decide` result says what it matched, decided and skipped (#2629):** `skipped` groups the cards an item matched and did not decide by reason, with their symbols, the decision that took them and what to do. `decide.recorded` and `decide.keptRules` say what a decision leaves behind, what it covers and how to undo it (#2305).

- **Only the decision that reaches cards you were not shown is held (#2552):** the rest of the call applies, its `reject` items included. An argument of the call sent inside an item (`preview`) is refused with where it goes.

- **A `decide` item without a required attribute is refused in the call as in its preview (#2560):** its status is `needs-attributes`, where it read `applied`, and a rule that could stage nothing is not kept.

- **For contributors: CI runs the whole unit suite and checks the layer skills' copies (#2702):** pull requests and pushes to `main` ran only the smoke tests. Each block of `npm run test:unit` now runs in a job of its own, defined once in `cli/scripts/test-blocks.mjs`, and a test file no block runs stops the run; 37 files that neither `test:unit` nor `npm test` ran do again, in the release gate too. CI also runs `npm run check:skill-relationships`.

### Fixed

- **A changeset being made is no longer read as corrupted (#2791):** a call that read the changesets while another was creating one could fail with "Changeset … is corrupted (missing changes.yaml)" and advice to check the disk, as parallel `codebase_extract` decisions could. A new changeset's folder is now written under a hidden name and renamed into place, and a discarded one leaves in one step, so a reader finds it whole or not there. `changeset_list` and `project_status` no longer report another write's lock folder as a changeset that may be corrupted. A folder that really lacks a file is reported as before. Discarding or deleting a changeset now waits for a staged change being written into it, and is refused while it is being landed (wait for the landing to finish): either could otherwise leave half a folder behind.

- **An upgrade no longer leaves a keyed `tier1.json` where git would add it (#2782):** `dr init`, `dr upgrade`, `project_upgrade` and `dr analyzer tier1 enable` replace the `.dr` lines of `.gitignore` with `/.dr/`, and a line such as `/.dr/analyzers/` or `/.dr/analyzers/cbm/*.json` may have been all that hid a `tier1.json` holding an API key, where a `!*/` line defeats `/.dr/`. Where the file they write would not hide it, it now ends with `/.dr/analyzers/<analyzer>/tier1.json*` (a folder above it, where a `.gitignore` inside `.dr/` outranks a line naming the file; where only `/.dr/` can, keep-tracked says what that costs), and the preview says so and why. A `.gitignore` whose `/.dr/` already does the job gets no new line, and a `tier1.json` that holds no key is not newly hidden.

- **New test cases get suggested links (#2137, #2755):**
  - A `since` run listed no `tests` link for a test case the range added unless the case's target changed too. A changed case now keeps its links.
  - In a `since` run or one scoped to files, a test file the code graph holds no node for still gives its cases; their cards say the calls were not read.
  - A case's call to a helper follows the helper visible where it is made, so same-named helpers in other `describe` blocks no longer add their calls to it. `codebase_verify` and `changeset_verify` read cases the same way.
  - A call of a value a factory made (`const handle = createHandler(deps)`, then `handle(x)`) is linked to the factory, through hooks, destructuring, local helpers and wrappers.
  - A case's `vi.fn()` mock or parameter is no longer linked to the production function of the same name. An optional call (`client?.fetch()`) is linked from every case that makes it, not only the one on the graph's line.
  - An open test case card lists under `notFollowed` calls that could not be followed, and why. Not every one is listed: read the case.
  - A changed route or test suite also counts as changed in a `since` run, so it keeps its links.

- **`codebase_extract` links a call to the element whose code it is (#2367, #2387):**
  - When several elements name one function, the function's own element takes the call. A feature matched first took it before, and the link was lost.
  - A call made by a closure counts for the function or method its line is in, or that method's class, also when the caller's file is outside the `since` range. One made through a private helper you rejected counts for the modelled function that calls the helper. That link is listed as `CALL_VIA_HELPER`, with the helper in `via`; `acceptLinks` by `edge: "CALLS"` does not take it. A helper more than three elements call, or one reached only through more than three helpers, suggests no link for them; `helperCallsLeftOut` lists it.
  - A call is never given to an element whose code is in another file. An element sourced at a whole file still takes the calls to symbols nothing else names, and `rolledUpEnds` says so.
  - A link's three call sites include the ones the range changed, so a new call is no longer lost behind older ones.
  - `unmodelledCalls` leaves out reads and writes matched only by a variable's name, and calls matched only by a name of one or two letters. `nameMatchesLeftOut` counts them.

- **`all: true` beside other conditions no longer accepts everything (#2768):** `acceptLinks: [{all: true, files: "src/a"}]` took every suggestion. The other conditions now narrow it, in `acceptLinks` and `acceptDeletes` of `codebase_extract` and `acceptLinks` and `acceptClusters` of `codebase_tests`, where `minMembers` now narrows `keys` too. A delete that only its id takes must also meet the item's other conditions.

- **A new symbol in a file several elements share is offered one only with a reason (#2763):** the first by name was suggested. `sameFile` now lists the only element of the type in the file, or ones whose symbol's name extends the new one's, each with `why`, and is absent otherwise.

- **`changeset_verify` reads a planned rename as one change (#2742):** a renamed element read as a delete not done, with a delete to check for each of its links. `renames` now lists each with the links it moved and any code the old id named that is still there, and `summary` counts what it folds as `renamed`. Deletes and adds that could pair several ways are left as they were, with a note.

- **A planned link delete whose call the range removed reads as done (#2742):** it is a probable match when the source's code no longer calls the target, the code graph has both ends and shows no other path of calls and extraction doesn't suggest the link; otherwise, and always for a `tests` link, it stays to check, with what was seen.

- **A planned `tests` link says how its test reaches the target (#2446):** each `testsToCheck` entry has a `reading`: `refers`, `path` (with the helpers and calls on the way), `no-path` (saying how far the graph was searched), or `not-followed`, such as a test that starts the program as another process. Links with one reason share one line. A planned `composes` link to a sketch says whether the sketch's file has the case.

- **A range read through a symlinked folder no longer comes back empty:** `since` listed no changed files where the project's path held a symlink.

- **No key is written into a `tier1.json` git would add (#2766):** `dr analyzer tier1 set` made no ignore check, and `enable` wrote a kept key where there is a `.git` and git isn't installed, so a `.gitignore` that re-includes part of `.dr/` let the key be committed. `enable` and `set` now share one check: where git tracks the file or would add it, or there is a `.git` and git can't say, a file holding a key is not written, and the message says what to do. A file written outside git can still be added after `git init`: `dr analyzer tier1 status` and `test`, `tier1_status`, `codebase_extract`'s `tier1.warnings` and the index job's log now warn when git would add a `tier1.json` that holds a key. `dr init`, `dr upgrade` and `enable` no longer replace a `.gitignore` line that ignores a `tier1.json` when they write DR's `.dr/` block. The `git rm --cached` they print for a tracked file now has `-f`, which git needs when the file was staged and then changed.

- **Renaming an element another changeset stages lands one id (#2750):** in a changeset with `dependsOn`, `model_update` with `renameId: true` or `newId` on an element the dependency stages added the new id and staged no delete of the old one, so landing both left the two. The old id's delete is now staged too, recording the element as the dependency leaves it, and its links move to the new id. Renaming back leaves nothing staged (`restored: true`), where it was refused because the old id was still there. A plan staged before this keeps what it staged: `model_delete` the old id in it before it lands.

- **An element that takes a deleted element's id no longer takes the base's earlier edits to it (#2771):** renaming an element onto the id of one the changeset deleted was read as a rename undone, so where the two held the same value, an edit the base made to the deleted element landed on the new one, and the rename said nothing. The rename now tells the two apart by what the changeset staged and by the creation time a rename keeps. Where a rename does leave a field at the base's value, as undoing one should, a warning names the field. An edit the base makes after the rename still lands where the two values were the same; the preview and the landing list it, unless the element was renamed again since (#2775).

- **Moved code is offered the element it has (#2381, #2658):** of 18 moved symbols, 3 were listed, because the old file still imported or re-exported the rest. With `since`, a symbol that a file declared at the base and only names now is a candidate delete when another file of the range declares it, and `movedTo` names those files whether or not a card asks (its `cardId` is then absent). A `decide` item that gives a card `element` replaces the element's old location; one that decides the card as a type without `element` is held (`hold: "moved-symbol"`) with the element offered, and `separate: true` on the item stages a second element.

- **A deleted file is no longer hidden by an element's other locations (#2317):** an element with two locations, one in a file the range deleted, was not listed, and `acceptDeletes` naming it matched nothing without a word. It is listed with `otherLocations`, and `alsoGone` when more than one location is gone (only its id accepts it). Each element the plan deletes and the run does not suggest is in `plannedDeletesNotSuggested` with why, and each `acceptDeletes` id with no suggestion says why.

- **An upgrade's plan names every file it adds to or takes out of git's view (#2746):** with `keep-tracked`, a file a replaced `.gitignore` line had hidden was left out of the adds; a linked `.dr/spec` listed files a rule kept git from showing; and a model already on the spec previewed `gitignore: "untrack"` without saying that it removes files from git's index. The files are now asked of git under the ignore rules as the run leaves them, and `gitignore` answers name what is untracked, replaced and, for files the install doesn't write, newly shown (`unignore` in a preview, `unignored` once applied, `unignore` lines in `dr upgrade`), long lists shortened like the others. The up-to-date preview also returns `outsideModelErrors` when a check fails, where it said nothing was pending. A linked `.gitignore`, which git doesn't read, and a `.git` with git not installed are now said.

- **`dr analyzer tier1 enable` keeps no key in a file git doesn't ignore:** with `/.dr/*` and a re-included path, by hand or from `keep-tracked`, the folder read as ignored while `tier1.json` could be committed. git is now asked about the file.

- **A repository git can't read stops the upgrade (#2745):** a `.git` with a missing or empty `HEAD`, or one that couldn't be opened, read as no repository, and the upgrade wrote `/.dr/` to `.gitignore` over tracked files without asking. `dr upgrade` and `project_upgrade` now stop before writing anything and say what to fix, as does a broken worktree link, which used to warn and go on. A broken `.git` inside a repository git can read is caught too.

- **A landing no longer leaves landing records behind (#2324):** on a model an older dr wrote, whose `manifest.yaml` still listed its `changeset_history`, the first save of any kind moved every entry into new files in `model/landings/` that nothing named, so the commit dropped the history from the manifest and left the records untracked. The history now stays in the manifest until an upgrade moves it, and `project_upgrade` and `dr upgrade` say to commit the files with the manifest. `project_status` names landing records that are untracked, staged or changed, with what to do, and `dr changeset commit`, `dr changeset apply` and the viewer's Apply name the files to commit, as `changeset_commit` did. Records already missing are not rebuilt.

- **The suggested landing order accounts for what the base holds (#2338):** `changeset_overlaps`, and the order a `changesets: [...]` landing suggests, put a plan before its landed-or-landing slices because it "adds" an element the base already had. An element the base holds is no longer a reason to put its adder first, where two changesets add one element differently, or their updates of one are refused in both orders, the one that alone sets a source reference goes first; and two updates are read against the base in each order, so the order that merges is otherwise preferred to the one that is refused. A `dependsOn` between two changesets still fixes their order. Two updates of one element are no longer called a silent replacement: landing merges them field by field, and they conflict only where both set a field differently (accepted gaps and references included). A changeset that deletes an element and adds it again still replaces what landed before it, and takes its links: it is now ordered first, and a link to that element is no longer called untouched.

- **What a changeset shows is what lands (#2732):** when the base edited an element after the plan first updated it, `model_show`, the brief and `changeset_show` showed the plan's older copy while the landing kept the base's value. A field set back to the value the plan first found answered `unchanged` and was dropped at the landing, as were a source reference or a description cleared after the base added one. The view now shows the element the landing leaves, those writes land (`resolvedConflicts` names the base's value they replace), and an update no longer takes base values it only saw for changes of the plan's. A field the plan never changed still takes the base's newer value: the preview and the landing now give the value kept, the one the plan holds (`merged.elements[].kept`, `drift.overlapping[].merge.kept`) and how to land that one. `gap_accept`, `gap_reopen`, `codebase_extract` and `model_add` renumbering workflow steps follow the same rule and report the base's values they replace (`resolvedConflicts`); taking back a gap the plan accepted keeps the others the base accepted. The preview also reports accepted gaps the base changed. A rename (`newId`, `renameId`) is refused while a field of the element is in conflict, where it landed the plan's value over the base's unsaid, and one undone in the same changeset keeps what the base changed since. Changesets already staged are read as they are, with nothing to migrate.

- **`dr changeset verify` gives the same evidence as `changeset_verify` (#2735):** it read no code graph, so it had no `callPathsToCheck` and could not place changed-file leads by their symbols' lines. Both now verify through one path. The command's text report also prints the lists it left out: links and deletions extraction suggested and nobody decided, and links with a call path between their ends.

- **A changeset name two changesets share is refused (#2738):** two branches that each made a changeset of one name, merged, leave two of it, and a call by name acted on whichever folder was read first; `changeset_discard` could delete the wrong plan for good. Every tool, `dr changeset` command and the viewer's commit and discard that acts on a changeset by name now refuses such a name and lists each one's id and status; an id always works. A `changeset_commit` of several is refused before the first lands, and `changeset_overlaps` labels two plans of one name with their ids. `dr changeset import` no longer makes a second changeset of one name: a taken name is saved under the next free suffix (`name-2`), and the command says so. Landing one of two same-named changesets no longer deletes the other's landing record, nor does a landing delete the record of an earlier, since removed, changeset of its name.

- **A verification run that stages nothing leaves no changeset folder (#2284):** with `intent` it made an empty record in the tracked tree. The decision that stages first makes the record now; `intent` still makes a bootstrap or a reconcile.

- **Decisions sent at the same time all end up in the extraction record (#2692):** each call read the record before the others had written it, and the last one wrote over what they had recorded, so `changeset_verify` took their elements for hand-added ones. Calls take turns now, and one that waited reads the state again.

- **Reading on after a page cut for size repeats and skips no card (#2431):** the answer gave a page number computed for a smaller page size, which could repeat cards, or skip some when followed with the size asked for. It now gives the `offset` of the first card not shown, which `view` takes, with the same `pageSize`.

- **A verification record takes the plan a later run names (#2667):** when an earlier run at the same commit knew no plan, `plan` was ignored and the note said there was none to verify.

- **The next steps of a verify no longer say that landing the as-built first needs `force` (#2731):** the plan's adds of the same elements would be skipped, so its descriptions would not apply.

- **Code after JSX text or a regex literal is no longer hidden as a comment (#2718):** `<p>src/*.ts</p>`, `<a>http://x</a>` or `if (s) /\/*$/.test(s)` made the comment stripper blank the code after it, so a registration or declaration there was not found. JavaScript and TypeScript comments are now the ones the TypeScript parser finds. A name that is only in a comment therefore reads as absent there, as in other languages, where `changeset_verify` against the code used to list it to check; and a route registered right after an interpolation (`` `${base}orders` ``) is found. A type a JavaScript file declares in a doc comment (`@typedef`, `@callback`) is still not called absent.

- **An upgrade names what it changes in a tracked `.dr/` (#2445):** installing the spec reference rewrote files git tracks under `.dr/` while the plan called the folder "per-checkout, not committed", `--model-only` included. The plan (`dr upgrade`, and `project_upgrade` as `outsideModel.specReferenceInGit`) now names the tracked files it rewrites or removes and the untracked ones it adds, before anything is written, and `--model-only` says the same. Names git would quote are named too, the files listed as added are the ones `git status` shows afterwards (not ignored ones, nor those the run's `--dot-dr` or `gitignore` choice ignores), a check of git that fails is said, a repository git refuses to read (another owner's, a broken worktree link) is no longer taken for one that tracks nothing, so no ignore rule is written over it, and an upgrade's own changesets no longer leave a write marker under `.dr/changeset-writes/`. A `modelOnly` preview no longer asks for a `gitignore` choice it would not apply, and `--dot-dr` or `gitignore` given with it is said to have no effect.

- **A decision without `since` no longer covers the whole repository after a run that read a range (#2675):** with the as-built changeset not active, its cards still waiting, or its run's record gone from the worktree, such a call staged and recorded every match in the code. It is refused, naming the arguments to pass.

- **The testing layer skill asks for a sketch per test (#2417):** it said routine unit tests need none.

- **The remedy a refused landing names works (#2711):** when the base and a plan had both changed a field, `model_update` with the merged value was folded into the staged update without changing what it was compared with, so the landing was refused again. A field sent again whole that conflicts (`model_update`, `dr update`; `description` rather than `descriptionPatch`, a source reference as `sourceFile` or `clearSourceReference`) is now read as changed from the base's present value, also when it is the plan's own value; the answer's `resolvedConflicts` shows the base value it lands over, and the plan's other changes and the base's other edits are kept.

- **The release publishes the package its gate tested (#2641):** the release gate packed, install-tested and ran the test suite beside one build, and "Release CLI" then built the package again and published that one. The gate now uploads its tarball, and the publishing job checks its sha256 against the gate's, publishes that file with provenance and attaches its `dist/` files to the GitHub release, building nothing. A tag that doesn't name the version in `cli/package.json` now stops the gate.

- **A nested function is grouped with what encloses it, not with whatever else is in its file (#2233):** in a `since` run, `codebase_extract` folded a function's local helpers under any one element sourced to the file, an unrelated function's included, or one that cited the file only through a secondary location. A nested card now says `nestedIn`, naming the functions around it or the exported variable whose declaration holds it, and is folded only under the element of what encloses it (a function, class or variable), or under the file's one element with no symbol; otherwise it stays its own card. An element that cites a file through a secondary source location holds a helper of it only when that location names what encloses the helper, and never a test.

- **Shared use is counted only for uses of that symbol (#2430):** the code graph matches `USAGE` edges by name, so a local helper or a test function got `sharedUse`, and its shared-component suggestions, from files that only had a variable or function of the same name. A use now counts when the using file imports the definer (through index files), shares its Go, C# or JVM package (across source sets such as `src/main` and `src/test`), or has a call to it resolved by type or import. Imports tie files, not names. Where name matches would make the difference, a card that is not nested, local or private lists them as `unconfirmedUse`, which says the graph can't tell: what the analyzer's imports don't resolve (Swift, a dynamic `import()`, `from pkg import module` under a `src/` folder, a re-export through a file that isn't an index) reads that way for real uses too. Tier 1's "Used from" counts the same tied uses. `unmodelledCalls` entries say how many calls only a name matched (`nameOnlyCalls`), list those callees last, and no longer include builtins.

- **A release's version bump adds no drift (#2624):** a `package.json` or `plugin.json` change that only moves `version` was left out of the PR check but counted by `project_status` and by the drift count on main. One rule now serves all three, by file and by commit; `codeDrift.versionOnly` says which files it left out.

- **A rename undone in the same plan leaves no delete plus add (#2563):** renaming A to B and back staged a delete of A and an add of A, so the element got a new stored id and the review showed a removal. Renaming to an id the changeset deletes now restores that element (`restored: true`): the delete and the relationship deletes are unstaged, and only what really differs stays, as an update. (The other half of the issue, limiting `model_show` on a hub element, shipped in 0.24.0 as `maxConnections`.)

- **`sourceFile` alone keeps the element's symbol (#2567):** `model_update` and `dr update` with only the file the element already references dropped its `sourceSymbol`. A file the element has now keeps its symbols; other files are still replaced. `sourceSymbol` alone is accepted when the element already holds that symbol, however many files it has, and the refusal among several files now names the locations and says how to add one (`addSourceLocation`).

- **What an update removes stays removed in a changeset (#2442):** a cleared description, an attribute removed with `attributePatch: {key: null}` and cleared accepted gaps read as still there while the changeset was active, and a second edit of the element wrote them back, so they landed. The plan now reads, and lands, the element as the update left it.

- **A staged edit reads back as written (#2248, #2319, #2323, #2343):**
  - A name too long for an id is stored under a cut one, and every MCP tool now reads the untruncated id (`layer.type.whole-kebab-name`), in its arguments and in a batch file, as the stored id, with a note in `argumentNotes`. A `model_add` list also answers `shortenedIds`, each such name with its id (`[{name, id}]`).
  - A changeset counts each element and link once: `changeset_show`, `changeset_list`, `changeset_commit`, `changeset_discard` and `project_status` no longer count the updates an older version stacked on one element (`totals.stagedEntries`, and `stagedEntries` on a landing, say how many are staged). The next `model_update` of the element folds them into one.
  - `changeset_show` and `dr changeset show --json` report the `revision` the other tools report; it was one higher.
  - `model_add` with `after` or `before` no longer stages a `flows-to` that contradicts a neighbouring step's accepted gap: `inserted.flowsTo.skipped` names it, with the calls that would add it (`toAdd`).

- **`codebase_extract` with `since` accounts for every changed file, and claims nothing about code it did not read (#2632):** a changed file in scope only because an element names it (YAML tasks, defaults and templates in an Ansible repository) was in no list when it gave no card, and a run that read no symbol still said the model already says what the code says. Each file of the range is now carded, read, or named with the reason it was not, and the message of a run that read no symbol says nothing was compared with the model.

- **`codebase_extract` says when it has not read a file that changed after the index was taken (#2672):** new or edited uncommitted files the index had not seen gave no card, and the run answered that nothing in the range is observable, with the reason only in `warning`. Such a file is now in `scope.notRead.staleIndex`, and `message` and the first step in `next` give the `codebase_index` call. `detectChangesFallback.next` no longer says nothing needs doing in that case.

- **A `rootPath` that does not exist is refused by name, never read as the project above it (#2312):** an MCP call naming a folder that was gone (a removed worktree, a mistyped path) walked up and read, wrote or staged in the parent project. Every tool now refuses a `rootPath` that is not an existing absolute folder, before anything is read or written; an empty `rootPath` counts as none. A named folder is also not looked up outside the git checkout it is in (a nested clone without a model answers "No DR model"), and `Model.load` no longer walks up from a folder that is not there. A shared-process session whose working directory was removed is refused the same way instead of being served the default checkout, and `dr visualize --stop <missing folder>` no longer picks the parent project's viewer.

- **The automatic index says what it wrote to `.cbmignore` (#2334):** the run DR starts by itself has no result of its own, so the file it wrote into the checkout went unsaid. The run's record now keeps it, on to the next run when no caller has been told, and `codebase_index` (`ignoreFile`) and `project_status` (`indexing.ignoreFile`) report it: the path, the lines added and how git hides the file, or the lines a developer's own `.cbmignore` lacks. The file itself is still written, because `codebase-memory-mcp` takes exclusions only from it.

- **A git worktree of a registered checkout is named with its project, checkout and branch (#2457):** a repository registered after the shared DR process started answered `project`, `checkout` and `branch` as null until the process restarted; the registry is now read again before a path is answered as unknown. Registrations made at the same moment are saved one at a time over what `farm.yaml` holds, and the file is written whole. Where no farm project owns the repository, answers carry a `note` with the command that registers it (`dr farm add <name> --codebase <main checkout>`, never the worktree), and the sibling-plan check's reason names the same command. `model_stats`, whose answer has a `project` field of its own, now carries `checkout` and `branch` too.

- **The warning that an as-built record is behind the branch reads the latest record only (#2572):** after a second extraction at head, a landing still warned about each earlier run. It now judges the plan's latest record, by when its extraction ran.

- **An as-built record that names no plan is no longer left behind by the landing (#2625):** a record extracted with no plan active stayed staged, so it gave the model no drift credit and nothing said so. When the branch added exactly one plan, landing it ties the record and marks it recorded with it; a `changeset_verify` against the record ties it too, when it finds something of the plan in it. Otherwise (several plans, or one the base branch already had), the landing names the record and the call that ties it.

- **A decided card of a type the code mapping can't produce counts as extraction's (#2388):** `changeset_verify` no longer lists an element a `codebase_extract` `decide` staged (a `testing.testcoveragetarget` from a function's card, say) under `agentAdded` and `copiedFromPlan` because extraction "can't produce it there". An element added by hand still does not count.

- **Adopting source references keeps what an element already references (#2335):** `changeset_adopt_source_references` (and `dr changeset verify --adopt-source-references`) adds to the element's staged reference, or the base model's when the plan's update says nothing about it, instead of replacing it with the as-built location. `references` for an element that also has an as-built match are added beside the copy instead of skipped. `changeset_verify` and the plan's projected view read such an update as keeping the reference, as landing it does.

- **Test sketches' source references are no longer skipped as "no longer resolves" (#2380):** a title path (`describe > it`) is looked up among the file's test calls instead of as text, escapes, template titles and `#2` repeats included.

- **Stale source locations are replaced or flagged (#2440):** after adopting, a location whose file is gone is removed when another of the element's resolves (`replaced`); any other location the code does not hold, and what the checkout can't see (outside the codebase root, or in a named repository), is listed under `stale` with why and a `model_update` call that removes it. With only the plan, `stale` is listed and nothing is written. Adoption writes on top of the reference landing will keep, so a plan still lands when the base's reference changed after it was staged.

## [0.24.0] - 2026-12-26

One tool contract: the dr MCP tools take the same names for the same things (`changeset`, `id`, `base`, `detail`, `sections`, `limit`), every list answers (empty if need be), every hint or next step is a call its tool accepts, and every answer stays within a 15 KB compact budget, folding what is over to counts and the exact call that pages the rest. A contract test and a size-budget test hold every tool to this, and neither has exceptions left. A tool refuses only when it isn't ready or the input is wrong, and then in one error shape that says what to do; `codebase_verify`, `codebase_extract`, `changeset_verify` and `codebase_query` answer on an index that is stale in only some files, holding those files out as not checked. `project_status` and the drift check read the index, sibling plans and changesets as they are. **Upgrading:** `project_status` drops the deprecated `spec.cli` (read `spec.bundledSpec`, and `server.version` for the CLI's own); `project_status` and `model_trace` answer compact by default (pass `detail: "full"` or `sections` for more); `changeset_verify`'s `unreferencedChangedFiles` entries are objects (`{file, reading}`), not strings.

**Specification Support:** v0.21.0

### Added

- **`changeset_verify`'s compact `unreferencedChangedFiles` reads each file as new or changed, new first (#2613):** the header listed the files the range changed that no element references as bare paths, the first twenty by path, so a new source file could sit behind docs and changelogs. Each is now `{file, reading}` (`new`: added whole in the range, read from git's record of the base, so a new document or data file is new too; `changed`: edited, with `lines`, the new-side lines the range touched, 0 for a deletion only, for source files, where git places lines; `unplaced`: git could not say which), listed new first, and the header counts them per reading (`new`, `changed`, `unplaced`) beside the exact call that lists them all. The `unreferencedChangedFiles` section and the full report carry the same shape. `onChangedFiles` already listed each lead with its reading, changed then unplaced then unchanged (#2605); a test now holds the compact header, with hundreds of leads of both kinds, under the 15 KB compact budget. **Shape change:** `unreferencedChangedFiles.first` (and the section's `files`) hold objects, not strings. The text report (`dr changeset verify`) now lists both the `onChangedFiles` leads and the unreferenced files, which it never printed.

- **A `codebase_extract` answer on a large `since` range stays within its budget, folding what is over to counts and the exact call (#2612):** a range with many data folders and documents put the compact answer at 29 KB and the default one past 17 KB (the `contentChanges` samples and reading files, the same long reason repeated on every contradicted accepted gap, the files `scope.notRead` lists, the first-run reading guide). When the answer is over 15 KB it now folds one section at a time, in a fixed order, until it fits: `contentChanges` to counts per folder, `acceptedGaps.contradicted` to each reason once with its count and gaps, `scope.notRead` to its first files, then those lists to their totals and the `list:` call that reads them in full, then `interpret.start` to its first lines. Every total stays whole, nothing is dropped, and `foldedForSize` names what was folded. `testLinks.sharedHelpers` honours the list limit like the other lists. A fixture range of 60 data folders and 150 documents, and the contract harness's since run and its `decide`, are now held to 15 KB (`codebase-extract-compact-size.test.ts`, `tool-size-budget.test.ts`). On this repository, a range of about 375 files went from 28.9 KB to 11.9 KB compact and 17.9 KB to 14.8 KB at the default detail.

- **A held `decide` names the rule it applied, how many cards you were shown and the call that confirms (#2614):** a `decide` item over a `where` is held when the cards it covers include some no answer of the run listed. The held answer now says what counts as listed (a card of a page you read, a page cut for size counted whole because the cut names the cards it left out, a member of a group the answer listed, a card you name with `card`; a grouped or compact answer lists none), how many cards the earlier answers listed, each held item's `beyondView` and `inView` counts, and the same call with `confirm: true` that applies every item as sent. The hold rule is unchanged; a test pins that a page cut for size counts whole and that reading the next page lifts the hold.

- **`changeset_verify`'s `onChangedFiles` places a test-case sketch by its test's lines (#2607):** a `testing.testcasesketch` is sourced to its test file with the test's title as its symbol, and the code graph has no node by that name, so every sketch in a changed test file read `unplaced` (68 of the 69 unplaced leads on #2606's own build). The analyzer's `symbolLines` now also returns the lines of each test case the test-case reader finds in the files (`testCaseLinesIn`, which calls the same `collectJsTestCases` that `codebase_tests` and extraction use, so nothing is parsed twice). A sketch whose test the range left alone reads `unchanged`, one whose test it touched reads `changed`, and a sketch the reader can't find stays `unplaced` (listed after `changed`, never dropped, never drift). `symbolsNamed` takes a symbol whose name is the whole source symbol before splitting it on dots and slashes, so a title like `v1.2 > loads` is found by itself. If the test reader fails, the graph's own lines still place everything else, the sketches read `unplaced`, and a warning says why.

- **`codebase_extract` on a partly stale index lists every held delete and every sketch once (#2609):** the deletes and sketch locations held out for a stale file were counted and the first ten named; the rest could not be read. They are now two run lists, `heldDeletes` and `heldSketches`, in full and paged like the others (`list: "heldDeletes"`, `limit`, `offset`), and `staleIndex.held` says the exact call for what it does not name (`more`). A test sketch that several source locations quote is one entry in `sketchesToCheck` with each location in `locations` (it was one entry per location, with `file` and `symbol` on the entry); a sketch with a location in a current file stays listed with that one while its stale locations are held. Direct tests cover `holdStaleInPlan` and a `since` and a verify-mode run on a partly stale index.

- **`codebase_verify` and `codebase_extract` answer on an index stale in only some source files (#2603):** as `changeset_verify` and `codebase_query` do (#2597, #2602), an index stale in only some files (commits since it was taken changed them, or they changed after it read them) no longer refuses the call. Items in those files come back as not checked (kind `staleIndex`, neither missing nor drift) with the exact `codebase_index` call, in a `staleIndex` block. `codebase_verify` holds the entries in stale files out of each layer's comparison (the model's own elements among them listed under `not_checked`) and works the statuses and counts out again over the rest; `codebase_extract` holds the candidate deletes and sketches to check in them out of the plan (its cards stay, from the index as it was, and are counted). A missing index, or one stale as a whole (no HEAD, another analyzer's, git can't compare), still refuses and names the call.

- **`codebase_extract` lists the test sketches it skips because the file still quotes their title (#2600):** a sketch whose title the test file still holds as a string, with no test the reader found having it (a callback shape it doesn't know?), is not judged and is not a candidate delete. It comes back in `sketchesToCheck` (`why: "title-still-quoted"`, with how to look at it, paged like the other lists) and as a next step, instead of being skipped silently.

- **A refused call is answered in the shared error shape, not the MCP SDK's validation dump (#2590):** a call a tool refuses on its input (an argument it doesn't take, a wrong type, a missing required argument, a key a list item doesn't take) came back as `MCP error -32602: Input validation error: Invalid arguments for tool ...` followed by a JSON dump of zod issues. The server now registers each tool with `deferredInputSchema` (`registeredInputSchema` whose failed parse rides to the tool callback instead of failing in the SDK), and the callback answers `errorResult`: `error` (one sentence per problem, an unknown argument first), `category: "user"` and `suggestions` (the nearest match for an argument the tool doesn't take, every argument the tool takes with the required ones marked, and the shape each refused argument takes). A union that refused (`crossRepo`) says what its closest form refused, not "Invalid input". A call sent with no `arguments` at all is read as one with none: a tool that needs none answers it, one that needs some names them. `tool-contract.test.ts` checks the shape for every tool through a real server.

- **`changeset_verify` against `{code: true}` answers when files outside the plan are stale in the index (#2597):** an index stale only in some source files (commits since it was taken changed them, or they changed after it read them) no longer refuses the call. The plan's items whose symbols are in a current file are looked up as before; an item whose symbol is in a stale file is listed not checked (`kind: staleIndex`, never absent or missing) with the exact `codebase_index` call that refreshes the index; stale files the plan doesn't name are only named, in `staleIndex`, with the same call. Only a missing index, or one stale as a whole (no git HEAD, no code, another analyzer's), refuses, and says the call. `codebase_query` answers on such an index too, with a warning that names the stale files and the call. `codebase_verify` compares whole layers and `codebase_extract` indexes first, so both are unchanged.

- **Every refusal of an argument a tool doesn't take names what the tool takes (#2586):** the contract test (`tool-contract.test.ts`) holds every registered tool to it: a call with an unknown argument, at the top level or inside a strict object (an `elements[]` item, `against`), is refused naming that argument and every argument the tool does take, and a near-miss of one of them names the one meant. `changeset_create`'s `purpose` is refused that way (it takes `intent` or `description`, `name`, `activate`, `dependsOn`), also through the MCP tool surface, which a test sends the issue's call to. `model_update`'s `addSourceLocation` and `removeSourceLocation` said only `Unrecognized key`; they now name `file` and `symbol`.

- **The batch writes and `changeset_adopt_source_references` take the shared `detail` (#2575):** `model_add`, `model_update`, `model_delete`, `relationship_add`, `relationship_delete` and `changeset_adopt_source_references` take `detail` (`compact`, the default answer, or `full`, every item) in place of `verbose`. `verbose: true` is still read as `detail: "full"` and `verbose: false` as `compact`, with an `argumentNotes` line naming what to send next time. The six `names <tool>` entries leave `CONTRACT_GAPS`.

- **A contract test holds every dr MCP tool to the tool contract (#2460):** `tests/unit/mcp/tool-contract.test.ts` walks the registry. It checks that each argument named for a shared concept is built from that concept's fragment and reads the concept's other names. It checks that every `list` and `sections` value a schema offers answers on an empty model, empty with `total: 0`. It checks that every call an answer names (`nextStep`, ready calls such as `takeBuilt`, calls in prose and in refusals) parses against the named tool's registered schema. The hint check also reads every answer of the size-budget run on the large fixture. Tools that can't pass yet are listed in `contract/contract-gaps.ts` with their issues (#2575). A step that only points at a tool (`nextStep`, `then`, `also`) may leave out the arguments the agent supplies, so only the names and values it gives are checked; a ready call must parse whole (#2576).

- **`project_status` says what the farm and git hold, read-only (#2546, #2093, #2329):**
  - A branch whose base is a local branch behind its upstream says so in `codeDrift.branch.sinceWarning` (and `changesets.landedOnBranch.sinceWarning`), in the sentence `codebase_extract` and `codebase_verify` give (`baseRefWarning` in `analyzers/code-changes.ts`, the same check as `sinceWarning`); the branch sentence in `nextStep.info` carries it.
  - A folder no farm project owns is "not registered": `checkout.register` names the call that registers it (`dr farm add <name> --codebase <repository>`, with the name a second clone gets when its folder's name is held, as `review_open` derives it) and says `review_open` registers it too and starts the central process. `project_status` still registers nothing.
  - A farm entry whose repository sits inside another project's checkout is flagged: `checkout.nested` in `project_status`, `nested` on the entry in `project_list`, with the call that drops the entry. Nothing is removed.
  - `dr project status` says it is the command's own process answering (`server.serving.mode: "cli"`), not the shared DR process, that it started no central process, and how to stop one (`dr serve --stop`). The viewer note says the same when none runs.
- **A reconcile takes in commits that land while it is decided (#2525):** a `codebase_extract` since run into a staged reconcile, with a `since` inside its range (from where it started up to the head it read), extends the run instead of being refused as another run's extraction. It re-reads its own `since` up to the current head, its decisions stand, new cards come in undecided, and its landing stamps the newest head it read. `extended.changedDecided` lists the decided cards whose files the new commits changed, with each one's decision, for the agent to read again; nothing is re-decided for it. A `since` outside the range is refused as before, and the refusal says how to extend. A separate since run merged into the reconcile was considered and not built.
- **An empty plan says it stages no model change and names the check (#2516):** `changeset_brief` (in every form) and `changeset_impact` answer a staged plan with no change with `emptyPlan`: "this plan stages no model change: the check is `codebase_extract` with `since=<the base>`, run once the build is committed; 0 cards means the change adds nothing to the model", and `emptyPlan.next` is that call (`since` is the PR's base branch, as `project_status` finds it; with no base branch found the message says what to pass and `next` is left out). `changeset_create` says the same for a plan that stays empty. A test checks that the call named is one the registered `codebase_extract` takes.
- **`project_status` takes `detail` and `sections` (#2109):** `detail: "full"` shows each list's first entries as the answer did before; `sections: ["codeDrift"]` (or `checkout`, `model`, `spec`, `server`, `changesets`, `codeIndex`, `indexing`, `viewer`, `tier1`, several at once) returns only those sections, in full, with `project` and `nextStep`, and `sectionsLeftOut` names the rest. `list` takes neither. `dr project status` has `--detail` and `--sections`. `list: "siblingPlansNotRead"` pages what could not be read in the other checkouts, which was one unpaged list of grouped notes.
- **The model reads take `base: true`, the committed model only, while a changeset is active (#2069, #2164):** `model_list`, `model_validate`, `model_show` and `model_search` take the shared `base` that `model_trace` has (the canonical true-or-false switch; a git ref is `since`), `baseOnly` and `committed` are read as it, and a read that used it says `view: {model: "base", note}` naming the active changeset it left out. `model_validate` refuses `base` with `changeset`. `model_trace` with `base: true` finds an element the active plan deletes (it looked the layer up in the projected model, so it answered "not found").
- **`model_trace` takes `layers` and `excludeLayers` (#2241):** the lists (dependents, dependencies, changed elements and edges) keep only the layers named, as `model_search` does; the walk stays whole and `filter.leftOut` counts what each list left out. A paged trace that has test sketches names `excludeLayers: ["testing"]`.
- **`model_show` takes `sections` (#2320, #2332):** `sections: ["description"]` (or `attributes`, `sources`, `relationships`, `acceptedGaps`, several at once) returns only those parts of an element, each whole, with its id, name and changeset status: a whole description without the relationships, which was either truncated in the card or 50 KB with the element read whole. With `ids` it is ten elements a page. `maxConnections` now caps the relationships at every detail level (it was ignored with `detail: "full"`): the rest are counted, never dropped, and the answer says how many.
- **`model_search` by `sourceFile` names the source location that matched (#2316):** a result whose primary location is not the file searched has `matchedSource` (`file#symbol`) for the secondary location that did, and the elements whose primary location matches come first. `sourceFile` stays the primary location.
- **`changeset_brief` and `changeset_impact` count test sketches in their compact answers (#2494):** a changed element with more than three test sketches the plan leaves as they are lists three and says `testSketches: {total, listed}`; test sketches the plan adds or removes are always listed, and `sections: ["changes"]` (with `ids`) lists every connection. `changeset_impact` lists five reached test sketches (`testSketches` counts them, `reachedByLayer.testing` too) and takes `layers` (`dr changeset impact --layers`) to list the elements of some layers only: `layers: ["testing"]` lists every one. `detail: "full"` is as before. An updated element tested by about 80 sketches made both answers longer than the plan.

- **`codebase_verify` takes `since`, `files` and `detail`, and every tool that takes a `since` says when the base is behind its upstream (#2508, #2531, #2268):**
  - `since` (a git ref, the branch the PR started from) marks every entry, link and test-file row in a file the range changed or deleted with `in_range: true`, lists those first, and counts the rest per list under `range.lists` (`in_range`, `outside_range`). The default with `since` is compact: only the in-range entries are listed and the answer names the call that lists the others (`detail: "full"`, after the in-range ones). The file is the grain; lines are not compared, and nothing is decided or hidden: `status`, coverage and `summary` stay over everything.
  - `files` (a path, folder or glob, or a list) narrows every list to matching files (a link stays when an end of it is in one) and `filter.lists` counts what it left out per list. With `since`, the in-range entries of those files come first.
  - A `since` that names a local branch behind its upstream (a `main` not pulled) answers `sinceWarning` with the commits behind and the `since` to pass, the sentence `codebase_extract` gives: it is now one function in `analyzers/code-changes.ts` (`behindUpstreamWarning`) that every tool reading a base ref calls. `project_status` takes no base ref and is not changed here.
  - `since` and `files` are built from new shared fragments in the argument vocabulary (`sinceArgument`, `filesArgument`); `codebase_extract`'s `since` uses the same one.

- **`codebase_verify` says when it lowers `limit`, takes `sections`, and holds `consumedApis` to counts (#2197, #2056, #2422, #2477):**
  - `limitReduced` (when the size target lowers a `limit`) now carries `limitAsked`, names the longest lists by their true length and gives the call that reads the longest one at the limit asked. `sections: [...]` (`matched`, `in_graph_only`, `in_model_only`, `not_indexed`, `ignored`, `suggested_to_check_groups`, `not_checked`, `relationships.matched`, `relationships.in_graph_only`, `relationships.tests_to_check`, `relationships.inferred_to_check`, `consumedApis`) gives entries for those lists only, in every layer asked for: the others stay counted in `page.totals` and come back empty, so `limit` is spent on the list asked for (`page.sections` names them).
  - `consumedApis` is `{total, groups, elements, byKind, more}` by default, with the call that lists the findings, instead of every finding in every call; `sections: ["consumedApis"]` lists them grouped per element and kind (one client element repeated once per environment variable is one group with every `where`), paged with `limit` and `offset`, and `summary: true` keeps the counts. It is read only when `layers` includes `api` (or `sections` names it); otherwise the block says the code's API clients were not read.
  - Findings name each element by its dotted id and name, not its uuid, and a client is no longer flagged `unlinked-client` when a relationship row links it to an operation or an external application component by the dotted id: the check only looked an element up by its uuid, so a relationship written with the dotted id never matched.
  - `apiClientCandidates` (`codebase_extract`) and `consumedApis` no longer read a base-URL variable that is only shown in a comment or a string literal, or a URL call written in a comment: the doc comment above the analyzer's own `BASE_URL_ENV` produced the candidates `API_URL`, `VITE_API_URL` and `X_URL` on this repository.

- **`codebase_verify`'s summary adds up, the testing layer comes counted per test file, and a route's reject hint is a call that works (#2262, #2449, #2189):**
  - The top-level `summary` is the sum of the verified layers' own summaries (it was the API layer's alone, so a call for the testing layer read all zeros beside a testing block with 1,864 matched); `total_graph_entries` and `total_model_entries` stay, for the API layer, when it is verified.
  - The testing layer has `test_files`: one row per test file (the most left to read first) with the sketches the model ties to a test there, the tests in the model only or the code only, the suggested tests, and the `tests` links to check, a zero left out. `sections: ["test_files"]` lists the rows, paged with `limit` and `offset`; `summary: true` keeps the counts over every file (`files`, `with_sketches`, `with_open_items`, ...). The lists themselves are as before. The bulk decision per file is #2471.
  - `codebase_extract` `reject` takes a route in the code only as `file#METHOD /path` (`file:METHOD /path` is read as it), with no card and with or without a run: `in_graph_only` routes have no card, so `card` and `files` refused them. `codebase_verify` offers the call as `reject_call`, one item per route on the page with the reason left for you to write, and its hint says so. A route in a test file is listed like any other, never left out for its path.

- **`codebase_extract` lists recorded relationship rejections and reads suggested links by the conditions `acceptLinks` takes (#2160, #2476, #2483):**
  - `list: "notRelationships"` lists this checkout's recorded not-a-relationship decisions with their reasons, run or no run, as `list: "notElements"` does; `notRelationships.total` in an answer says the call.
  - `list: "suggestedLinks"` takes `linkFilter` (`edge`, `predicate`, `files`, `source`, `target`, `minConfidence`, `keys`: an `acceptLinks` item without `all` and `reason`), matched by the same rule, so it lists the links the same `acceptLinks` item matches (`acceptLinks` stages those with no conflict and both ends in the model). The answer's `total` is of the links that match, with `suggestedInAll`, the tallies `byEdge` and `byPredicate` of what it lists, a `matchedNothing` line when none match, and `noRecordedConfidence` when `minConfidence` missed links that record none; the call for the next page repeats the filter.
  - A `view` or `list` with no `changeset` names, in one `otherRecords` line, the other records a read left alone (an older run's waiting cards, the last run that left nothing, a newer preview), each with the call that reads it.

- **A size-budget contract test holds every tool's answer to its budget on a large model (#2461):** `tests/unit/mcp/tool-size-budget.test.ts` calls each registered dr MCP tool against one synthetic model built at test time (about 2,500 elements, hubs, 1,400 test sketches, 28 checkouts with 120 sibling plans, an active plan of 110 changes, a 20-file `since` range over a fake code graph), at its default detail and at `compact` where it takes one, and holds each answer to 40 KB (default) or 15 KB (compact), set in one place. A cut list must say how to read on. The calls over budget today are allowlisted with their issues (#2539 to #2543); the release needs that list empty.

### Changed

- **`codebase_extract` and `changeset_adopt_unplanned` answers keep to the one 15 KB budget (#2589):** a run, a card page (`view`) and a list read answer within 15 KB at the default detail (40 KB with `detail: "full"`), not the 28 KB a run and its card pages kept to. An answer that would pass it leaves its reading notes out first (`notesLeftOut` says so and how to get them), then lists fewer items (a list keeps at least one, with the call that reads on), shortens its cards and last cuts the page, with the exact paging call. A list read (`list: "storeCandidates"`, `unmodelledCalls`, `notElements` and the others, with or without a run on record) holds as many items as fit and gives the exact call for the next page. `changeset_adopt_unplanned`'s preview pages its elements, then its deletes, by bytes, with `offset` and the exact call for the next page (`page` holds the paging; `confirm` still stages every one). A decide's same-file warning names each set of neighbours once. Measured on a real PR-time verify step (#2584), the largest answers went from 35 KB (`notElements`), 28 KB (`view: {}`, `storeCandidates`), 21 KB (`unmodelledCalls`) and 20 KB (the run) to under 15 KB each.

- **A `codebase_extract` `since` re-run after a commit reads again only what the commits changed (#2565):** when an earlier run of the same range at an older commit is on record (the changeset's record, `pending.json`, `last-run.json`), the run reads again only the files the new commits changed, the files uncommitted then or now, and the files where a decision was undone since, and carries the earlier run's cards for the rest. Each run records what it read its cards with (`basis`: the analyzer and its version; a hash of the project's rules, Tier 1, DR's own version and `.cbmignore`; the decided symbols per file; the routes with no file of their own that the range's files reach, since such a route's card takes its handler's file; the range files the graph has no nodes in). A different basis, a rewritten history, a base model that changed, git unable to list the changes, or Tier 1 on means a whole read, and `scope.incremental.wholeRead` says why. A carried card keeps the evidence it read from other files (callers, reach, `sameFile`) as the earlier run read it; `planned` is read now. `scope.incremental` names the earlier run, the files read again (by reason) and the cards carried. The cross-file evidence lists (`unmodelledCalls`, `weakCalls`) keep the earlier run's items for files not read again, so a caller count there can lag a whole read; the answer says so. On this repository a re-run after a one-file commit went from about 32 s to 24 s; the index itself (about 12 s) stays whole, since codebase-memory-mcp 0.13.0 has no incremental index mode. The stale-index refusal of a preview or reject names the fast re-run.
- **Extraction reads each whole-graph edge type once (#2565):** several readers sent the same whole-graph CALLS, USAGE and IMPORTS queries (up to four times each); `cbmCardGraph` now reads each once per graph with every column any reader asks for and gives each its own columns (`sharedEdgeRead`), and a run over at most 25 exact files searches each label file by file (`searchLabel`). Extracting one file went from about 16 s to 8.5 s on this repository, with the same output.

- **`project_status`'s `list` pages are sized by bytes (#2558):** a page holds as many entries as fit 15 KB (`COMPACT_ANSWER_BYTES`) unless `limit` is given (it was 50 entries, which was 33 KB for 24 changed source files and 26 KB for 120 sibling plans in the size-budget fixture), and its `more` line is the exact next call with your own arguments (`project_status {"rootPath":…,"list":"changedSourceFiles","offset":n}`). The status itself, with or without `task: "plan"`, has been compact since #2109 (about 12 KB on this repository; 0.23.0 answered 28 KB). The size-budget contract test now calls `task: "plan"`, `detail: "full"` and every list on a fixture with code drift, staged plans and uncommitted edits.
- **The worktree-heavy `project_status` and sibling-plan tests give their own timeout (#2562):** each test and hook in the files that build farms and worktrees takes 120 s (`FARM_TEST_TIMEOUT_MS`), not bun's 5 s default, so a loaded machine no longer fails them. The global default is unchanged.
- **The server instructions have headroom under their cap, and their length test says how much (#2559):** `SERVER_INSTRUCTIONS` was 4,095 of the 4,096 characters Claude Code takes (the cap is the client's, not DR's), so any edit meant cutting other words. It is now 3,786: the verify step no longer repeats what `changeset_verify`'s answer and the plan skill say (report what you checked, corrected and couldn't settle; landing the plan records a kept as-built), and the extract paragraph leaves `intent`, `acceptLinks` and `acceptDeletes` to the `dr_extract` skill and `codebase_extract`, and the result's `filesToCommit` to the landing's own answer. It no longer says `keep: true` records a rule next to `as: "suggestion"`, which `codebase_extract` refuses to keep. The length test (`SERVER_INSTRUCTIONS_CAP`) prints the headroom and, over the cap, names the longest sections; another checks that every argument the text spells out is one its tool takes.
- **`model_export`, `changeset_overlaps` and `model_list` (compact) answer within their size budget (#2539, #2540, #2543):**
  - `model_export` writes the export to a file (`.dr/exports/<format>.<ext>`, or `out`, which must be inside the project and not in `documentation-robotics/` or `.git/`) and answers with the path, size, line count, first lines and, for markdown, an outline with the line offset of each heading (it returned the whole export, 1.8 MB on a 2,600-element model). `offset` and `limit` read the export through the tool instead, a page of lines within 15 KB with the exact call for the next.
  - `changeset_overlaps` lists the plans that overlap or depend on one another and counts the rest (`plansNotListed`, with the calls that list them); it took every sibling plan whole, 54 KB for 120 plans. It takes `detail: "full"` for the old listing, and names plans it is asked about whole. Its plan pairs are the 25 with most conflicts, the rest counted (`pairsNotListed`), and its overlaps page by size.
  - `model_list`'s compact page is sized by bytes (15 KB with `detail: "compact"`, 40 KB otherwise; at least one entry), not 150 entries, and a page that stops short ends with the exact call for the next (`model_list {...,"offset":N}`). `full` and an explicit `limit` work as before.
- **`codebase_extract` compact answers fit the 15 KB compact budget, and its stale-index and first-run paths name a call that works (#2536, #2542, #2538):**
  - A compact view (`view` with `detail: "compact"`) is fitted to 15 KB, not 28 KB: its cards start at compact detail, and what repeats from card to card on a page is said once: each file's `sameFile` elements (`sameFileElements`, by file), a rule's suggestion `source` and `evidence` (`suggestionRules`, by rule) and a label-default `hint` (`hints`, by `hintFrom`). Each card keeps the key that names the shared value, so nothing is dropped. A page cut to fit counts the cards and names the next page with `detail: "compact"`. On the size-budget fixture the compact view went from 28.6 KB to 13.7 KB, with all 25 cards of the page; the compact run answer is 7.3 KB.
  - A `list` or later page on a stale index (a commit since the run) reads the run's record instead of refusing "The index is stale": its `stale` block says the code moved and names the exact run call that reads it as it is now (`changeset`, `since`, `layers`, `view: {}`, which indexes first). A preview or reject-only call that is still refused names that call too.
  - A first run with no `changeset` names the exact call that makes the as-built changeset, with its `since` and an `intent`, in `message` and the first `next` step (a since run with a plan active pointed at `changeset_create`, a second extra call). The `intent` description says to give both on the first run.
- **`changeset_brief` sections and `changeset_verify` page their compact answers to the 15 KB compact budget (#2541):** compact means the same in every tool. Without a `limit`, `changeset_brief`'s `sections` (`targetBytes` default 15,360, `SECTIONS_COMPACT_TARGET_BYTES`; it was 40 KB) and `changeset_verify`'s compact and sections answers (`VERIFY_RESULT_TARGET`, now 15 KB, the shared `COMPACT_ANSWER_BYTES`) hold the pages that fit it: the build view of a 110-change plan was 39,969 bytes and a compact verify 17,603, and both are now within 15 KB. Each page names the exact call for the next (`Next page: changeset_verify {…}` carries the call's own arguments with the next `offset`; `changeset_brief` already did), and a build view cut into pages without a `layers` filter also names the layers with their counts (`page.summaries.changes.byLayer`) and the call that reads the first one, so a build reads it page by page or layer by layer. `detail: "full"` keeps its size (the whole report or sections), and a `targetBytes` or `limit` of the caller's still goes beyond the budget. The skills, the server instructions and `docs/CHANGE_MODELING.md` say the same.
- **`codebase_verify` pages its answer to the 15 KB compact budget (#2553):** the default and compact answers of the size-budget fixture were 39,599 bytes and are now 15,086 (`VERIFY_SIZE_TARGET` is the shared `COMPACT_ANSWER_BYTES`; it was 40 KB), so the size-budget contract test passes with no `OVER_BUDGET` entry for it. The default page is the most entries per list that fit (`VERIFY_MIN_PAGE_SIZE` is now 1, as the fixed parts of the answer take about 9 KB), `more` names the exact next call (`codebase_verify {…your arguments…, "offset": n}`), and `limitReduced` says it was lowered to the compact budget. `sections` still reads one list at a larger page. Nothing is left out: the reject call and the `model_delete` ids cover the page's entries, and the lists' true totals and the call for the rest are on every page.
- **`changeset_show` lists 75 changes a page compactly, and `codebase_tests` 25 entries a list (#2461):** their default answers were 22 KB and 53 KB on a plan of 110 changes and a model of 1,400 test sketches; both are pages with true totals, and `codebase_tests` now says how to read on with a `more` line naming the next call when a list is cut (it gave `page.nextOffset` alone).
- **`model_trace` answers compact by default (#2518):** ten ids of each list instead of 100, `predicates` (the direct relationships of each side per predicate), `summary` (each side by layer and type), the true lengths in `page.totals`, and `more` naming the exact calls that read the next page and, with `detail: "full"`, 100 ids a page as before. An explicit `limit` is still the page size. A trace whose lists all fit in ten ids is unchanged. Next to a hub the default answer was tens of KB.
- **`project_status` answers compact by default (#2109), a behaviour change:** every list is counted, not listed: `checkout.otherCheckouts`, `checkout.siblingPlans`, `changesets.staged`, `codeDrift.changedSourceFiles`, `codeDrift.landedSince.changesets`, `codeDrift.uncommittedSourceFiles`, `codeDrift.unreferenced.first`, `codeIndex.changedSinceIndex`, `uncommittedEdits` and `checkout.siblingPlansNotRead` come back empty with the true count under the section's `pages` and a `more` line naming the `list` call for each, and the prose and names a count makes redundant are left out: `codeDrift.rule`, the first names of `coveredByVerifiedPlans`, `unreferenced.cbmignored.first` (its `files` count stays) and the file names of each `unreferenced.excludedByRule.rules` entry (which carries `fileCount` instead). `changesets.staleNext` stays when a changeset is stale. On this repository the answer fell from 18.9 KB to 7.9 KB; on a farm with many worktrees holding the same plans it no longer grows with them. Every status, count and `nextStep` is computed over the whole lists, so they do not change. Anything that read a list from the default answer passes `detail: "full"` (the first entries, as before) or `list`.
- **`codebase_extract plan:` on a landed plan names the call that checks it in the message (#2241):** `changeset_verify` with `changeset: "<plan>"` and `against: {code: true}`, or leave `plan` out.
- **`model_search` with `match: "any"` matches whole words (#2438), a behaviour change:** a query word counts only where it is a whole word of the id, name or text searched (`pin` finds `pin-popover` and `PinPopover`, not `mapping` or `spinner`; a camelCase name is its words). `match: "substring"` is the old behaviour: at least one word, found inside other words too. `phrase` and `all` are unchanged. An `any` search that finds nothing says `substring` would look inside words. A query that relied on `any` finding part of a word now needs `match: "substring"`.
- **`model_show` with `id` read whole lists up to 25 relationships per predicate and direction (#2320, #2332):** the rest are counted per `predicate → layer` in `relationships.notListed` (with `total` and a message). `detail: "full"` lists every relationship, as it always did; `maxConnections` sets the number at any detail level. A hub with 70 test sketches no longer fills the answer.

- **`changeset_commit_preview` and `changeset_show` default to the active changeset (#2071):** with no `changeset` named they act on the active one; with none active the refusal names `changeset_list` and `changeset_activate`. `changeset_commit`, `changeset_activate` and `changeset_discard` stay explicit.

- **`model_add` takes an `id` only when its name derives it (#2333):** an `id` (single form or an `elements[]` item) equal to the id its name derives is accepted; any other is refused naming the derived id, and the schema says ids come from names.

- **`codebase_extract`'s counts of the cards left to decide are one number (#2160, #2226):** the answer leads (after a warning) with `open: {cards, list}`, and `open.cards`, `undecided.total`, `budget.open`, `interpret.cards` and `cards.open` are the same count. `interpret.cards` was the cards read before a `since` run's untouched symbols were taken out (a run of 7 untouched symbols said "0 card(s)" and `interpret.cards: 7`); it and its suggestion counts are now of the cards of the run, with the untouched ones counted apart (`open.untouched`, `undecided.untouched`). The `cards` block gives `open`, `needsAttributes` and, under `tier0`, the analyzer's own tally before rules, decisions and the range (`cards`, `decided`, `rejected`, `narrowed`, `undecided`, `no_source`), whose `decided` and `rejected` are suggestions, not decisions (it was top-level `cards.cards`, `cards.undecided`, … beside the true counts). `contentChanges.total` counts the folders it lists, `contentChanges.files` the files in them, and the message says both.

- **The dr MCP tools share one argument vocabulary (#2171):** `changeset`, `id`, `base`, `detail`, `sections` and `limit` are built from one set of fragments (`cli/src/mcp/argument-vocabulary.ts`), so every tool that takes the concept takes it the same way; no argument is renamed and tools/list is unchanged. One concept table reads each concept's other names as the name a tool takes, with an `argumentNotes` line: `changesetId`/`changesetName` as `changeset` (and the other way round), `elementId`/`element` as `id`, `detailLevel` as `detail`, a single `section` as `sections`, `pageSize`/`maxResults` as `limit`. A name is read only when its value fits; a call that sends both a name and the one it is read as is still refused. `changeset_activate` and the other one-changeset tools read `id` as the changeset. `base` is the true-or-false switch that reads the committed model, not the active changeset's view (`model_trace`); a string sent there is refused, naming `since` for a git ref. `codebase_extract` refuses `base`, naming `since`; `changeset_merge` keeps its string `base`, the merge base's ref, as its own meaning, and reads `mergeBase`/`baseRef` as it.
- **A refused argument names the closest one and its shape (#2436):** `model_show` with `detial` answers "did you mean 'detail' (one of compact, full) for 'detial'". A transposed pair of letters counts as one edit. `changeset_adopt_source_references` and `acceptDeletes` name the shapes they take, and `from` on the adopt tools is read as `against`. A `sections` value a tool doesn't take is refused listing the ones it does, with why where it matters (`changeset_verify`'s `summary` heads every answer).
- **`changeset_verify` with no `against` uses the plan's only staged as-built record (#2297):** the notes say which record was used; an active as-built record is compared with the plan it verifies; with several records the call is refused naming them, and with none it names `codebase_extract` with `since`. `changeset_adopt_unplanned` takes the same default. `changeset_update` sent element fields says it edits the changeset, and names `changeset_activate` then `model_update` for a staged element. `changeset_commit` says when the plan's as-built records moved to recorded, that their folders are in `filesToCommit`, and how to drop one.

### Fixed

- **`project_status`'s compact answer is back under its 5000-byte budget, and a test now holds the compact size, not the full one (#2620):** the integration test `mcp-project-tools.test.ts` asked for `detail: "full"` and measured that, so the answer that opens every session was unwatched and grew past 5000 bytes (5045 on macOS in the test's drifted, unregistered, in-process fixture) while the test still read the full answer's size. The compact answer already left out `codeDrift.rule`; it now says where it is (`sections: ["codeDrift"]`, in the top-level `more` and the tool description). The prose that repeated itself is shorter in both answers: the unregistered-checkout `reason` no longer repeats the farm root that `farm.root` holds, `register.alsoRegisteredBy`, `server.serving.summary` and the reconcile call in `nextStep` say the same in fewer words, and the compact answer says `server.serving.packageRoot` (when it is the folder `server.comparedWith` names) and `codeDrift.reconciledBy.codeCommit` (when it is `countedFrom.sha`) once. The compact fixture answer went from 5045 to 4530 bytes, and a unit test (`project-status-tool.test.ts`, which CI and the release gate run) holds a drifted repository's compact answer under 4000 bytes without `rule`. The budget is unchanged.
- **A re-run of a `codebase_extract` run keeps the record of the cards you were shown, and `contentChanges` says what its total counts (#2617, #2618):** a re-run that listed no card (a grouped run, or any answer that groups a pile) replaced the shown record with `[]`, so a bulk `decide` sent after it came back `held` for cards you had read. The record now only grows within a run (a card in a file a later commit changed is still dropped), so a hold names only cards no answer listed. And `contentChanges.total` counted folders while the message beside it led with files: the message now leads with the folders (`in N folder(s) (F file(s) in all)`), `contentChanges` and a `list: "contentChanges"` read carry `unit: "folders"` and `files`.
- **`changeset_verify`'s `onChangedFiles` reads each element against the lines the range changed, not the file (#2605):** an element sourced to a large changed file (one edit to `codebase-extract.ts`, about 7,500 lines) made every element sourced to that file a lead, listed alphabetically with no way to read past the first 20. Each lead now says how it stands (`reading`): `changed` (a symbol the element names holds a line git says changed, or it names the whole file; `symbols` lists them), `unplaced` (the code graph can't place its symbol: no such symbol, no lines, a file the index doesn't hold as it is now, no usable index or git diff, with the reason in the notes) or `unchanged` (the file changed, the element's symbols didn't). The header counts the three and shows the first 10 changed and unplaced ones, and `next` is the exact call that lists every one, `unchanged` last, a page at a time: `sections: ["onChangedFiles"]` (new, with `unreferencedChangedFiles`, which had the same 20-entry cap). Nothing is dropped: they are leads to read, never drift or missing. The analyzer takes `symbolLines` (the code graph's symbols with their lines, beside `callPaths`). `codebase_verify` has no `onChangedFiles`: its `since` marks entries by file, a grain the entries (tests, routes, tables) have, and its lists are already paged by bytes with the exact next call.
- **A `codebase_extract` list read takes `limit` of 1 or more, and `reject[].relationship` takes the key (#2595, #2596):** `list` with `limit: 0` held no items and named a next-page call that repeated its offset, so an agent following it read the same empty page forever; it is now refused, naming the range and the call that lists (`limit: 0` stays the counts-only report of a decide, reject or accept batch; the groups' and held symbols' next calls name a real page size). `reject: [{relationship: "source::predicate::target", reason}]` takes the key that a suggested link, `list: "notRelationships"` and `clearRejected` carry, as well as `{source, predicate, target}`, and a shape that is neither names both. The contract test now fails a hint that repeats the call that gave it, and checks that the keys an answer hands out are taken back.

- **A test whose callback is a call is read as a test case (#2592):** `it(title, wrap(fn))` and `test(title, withFixture(async () => ...))`, with a written title, now read as cases like `it(title, async () => ...)`: `codebase_extract`, `codebase_tests` and `codebase_verify` give them the same title, file and line, so a fixture or retry wrapper no longer turns every sketch of the file into a `symbol-missing` candidate delete. A sketch whose title the file still quotes as a string but that no read test names (a runner's own test function the reader doesn't know) is no longer a candidate delete: it is not judged, left for you to check in the file.

- **`acceptDeletes` never stages nothing without saying why (#2588):** `acceptDeletes: {all: true}` (or an evidence kind, or files) still leaves out a suggested delete that is probably a rename or a move (`renamedTo`, `movedTo`, or an element the plan updates), which only its id takes, but the answer now says so: each item that matched nothing has a `message` naming why, and `heldBack` lists the deletes left out, why each, and the exact `acceptDeletes: [{ids: [...]}]` call. A shape `acceptDeletes` or `acceptLinks` doesn't take (`{all: false}`, `true`) is refused with the forms it takes and an example call, instead of "Invalid input".

- **A narrowed `codebase_extract` re-run stays narrowed after re-scoping to the decision records (#2565):** the re-scope reset the changes to the whole range, dropping the narrowed file set and the detect_changes seeds; it now keeps them.

- **`codebase_extract`: the links a decision leaves come in its answer, and a list read before any run names the call that makes one (#2564, #2581):** `decide`, `acceptLinks` and `acceptDeletes` take `list` (and its `limit`, `offset`, `linkFilter`): the answer carries that list read from the run they just made, under `listRead`, held with the answer to the 15 KB compact budget with the call for the rest in it. It was refused ("it can't be combined with list"), so reading the suggested links a decision left took a second call. Decisions that come from `file` still can't carry a list, and the refusal names both calls. A `list` or `view` read in a checkout where no run has been made is an error that says so and names the two calls that make one, `codebase_extract` with no page, view or list (the whole code) and `codebase_extract` with `since` (a change's range), instead of "no extraction changeset named extract-<commit>"; the contract test reads every list with no prior run.
- **`codebase_extract` `list: "ruleDecided"` answers a rule that decided nothing (#2460):** with total 0 and a `ruleNote` naming the rules that did decide, instead of refusing it. Without `rule`, the refusal names the rules that decided something in the last run, with the call for one, instead of a few of the other lists.
- **A plan's landing is where its record first reached the line (#2566):** `project_status`'s drift reading and the PR model check took a plan's landing from the newest commit on any branch that touched its kept record, so a later PR that carried a flattened copy of the record moved the landing to its own merge, and the first plan lost the credit for the files it brought in. The landing is now the oldest commit on the measured line's first-parent history that wrote the record: the plan's own merge (or squash commit). Both copies of the rule, `core/drift-rule.ts` and `scripts/dr-model-check.mjs`, read it the same way (`firstLanded`, which replaces `lastTouched` and `landingPoint`).
- **The build no longer stops on an unzip prompt, and fails when `src/generated` is incomplete (#2537):** `scripts/download-viewer.sh` downloads and extracts the viewer bundle in its own `mktemp` folder (zip included), removed when the script ends, instead of the shared `/tmp/dr-viewer-extract-<version>` and `/tmp/dr-viewer-bundle-<version>.zip` that parallel worktrees collided on (unzip then waited on its "replace?" prompt, and in a session with no terminal the build went on without writing `src/generated`). `unzip` runs with `-o` and no stdin, and a download that is not the viewer bundle fails with the reason. Every build script now ends its generating steps with `scripts/check-build-outputs.js`, which exits 1 naming each `src/generated` file the build did not write, so the bun tests' STALE BUILD no longer has to be the first sign. Tests: `tests/unit/scripts/download-viewer.test.ts`, `check-build-outputs.test.ts`.
- **A verification record re-run at a newer head names that head (#2551):** a `codebase_extract` re-run into an as-built record read the cards at the new head but left the record's `scope.codeCommit` at the first run's. It now moves to the head the re-run read.
- **An active reconcile or bootstrap is no longer taken for the plan a since run verifies (#2525):** `codebase_extract` with `since` while one is active decided the run was its verification record and compared the build with it (`planCoverage`). Only a changeset whose purpose is `plan` is verified; otherwise the run decides its purpose as with no plan active.
- **Drift leaves out what a verified, landed plan covers, in `project_status` and the CI check alike (#2447):** builds the decision "what counts as reconciled". A plan covers a changed file its kept as-built record names, or that the merge it landed in brought in, while the file is unchanged since that merge or since the code the record read, so a review fix or a merge of main after the record no longer loses the coverage. The commit count leaves out commits that changed only covered files (and docs or config, for `project_status`), and commits up to a plan's landing stay reconciled for the files it reached when one later changes again, so one edit no longer brings back the plan's whole build. `coveredByVerifiedPlans` counts the commits too, and marks the files to check: `changedAfterRead` (changed after the record read the code) and `rangeOnly` (no element on it named; its elements are leads). The record's landing is the commit that wrote it, not a merge that carried it in from another branch, and the point it joined the measured line is found when the plan landed on a side branch (`git rev-list --first-parent --ancestry-path` found none). `scripts/dr-model-check.mjs` reads records in both `changes.yaml` forms. On this repo the CI check read 19 commits and 21 files since the last reconcile; it now reads 0 and 0, every one covered by a verified, landed plan.
- **`project_status` reads the spec reference, the older analyzer and the active changeset as they are (#2105, #2517, #2524):**
  - `spec.reference` says whether the checkout's `.dr/spec` copy is `installed`, `missing` or `stale`, with the same line `model_validate` gives when it is behind the model; both now say it is a per-checkout copy for tools that read `.dr/spec`, not a problem with the model.
  - When the analyzer this dr runs is older than the one that built the index (`analyzerMismatch.installedIsOlder`), `nextStep` names both versions and the binary and says to fix the server's PATH; re-indexing, which would rebuild the index with the older one, is the `also`, no longer the step.
  - `indexing.note` is left out when `indexing.supersededBy` says a failed run is past.
  - `unreferenced.files` and the `unreferencedFiles` list count a changed file as referenced when the active changeset stages elements for it, and `unreferenced.referencedByActiveChangeset` says how many. The drift count stays on the committed model.
- **Two test sketches take the ids their names derive (#2526):** the model kept ids made from earlier, longer test titles after PR #2515 reworded them (a rename through a plan keeps the id), so `id-rules-existing-model` failed on main. The two elements are renamed through a changeset, which moves their links.
- **`review_open` and `viewer_link` open a review from a second clone of a registered project (#2161):** a clone whose folder name another repository already holds is added to the farm under a name of its own (the folder with its parent folder: `heimdall-work`, numbered while that is taken), and the answer says so (`notice`), where it refused with "register it with `dr farm add`". A folder the farm cannot take (not in a git working tree) is refused with the `project_list` / `rootPath` call that works. `dr farm add` and `dr visualize` still refuse a name another repository holds.
- **The baseline agent copies are checked against their source agents (#2498):** `npm run check:plugin-agents` and the plugin-agents test compare every agent in `cli-validation/test-project/baseline/.claude/agents` with its source in `integrations/claude_code/agents` (a missing copy, a copy that differs, a file with no source), and `npm run build:plugin-agents` writes them. The baseline `dr-advisor`, a release behind, is brought up to date.
- **`codebase_extract since`: `routeCandidates` lists only the route lines the range changed (#2521):** a registration in a changed file on a line the range did not touch (the `/mcp` route of a file whose only change was near `centralHealth`) is no longer listed; `routeCandidates.outsideChangedLines` counts those, and when git could not give the changed lines the answer says `changedLinesUnread` and lists each changed file whole, as before.
- **`codebase_extract` with `changeset` and `intent` on a read that no run left cards for names a call that works (#2509):** a `view`, `list` or later `page` that names the waiting run's changeset and gives `intent` makes the as-built changeset (the #2493 fix, now tested for each kind of read). Under any other name it is refused as before, but the suggestions now say the two calls that make it: the waiting run's name with the same `intent`, or a run under the new name (its arguments, no `view` or `list`), not the call it had just made.
- **Compact `codebase_extract` answers hold the files a `since` run read no cards from to counts and the first ten (#2520):** `scope.notRead.noGraphNodes` and `notCode` keep their whole `total`, list ten files (those with model elements first) and say how many are not listed; `detail: "full"` lists up to forty of each. Byte-size tests pin a compact run over a range of 150 documents, a unit test the `noGraphNodes` list (the note on what `cbmignored` and `modelElements` mean stays with it), and `changeset_create`'s answer beside many sibling plans (it counts them and lists the matching ones, under 2 KB). Measured on main: compact since runs weigh 6 to 11 KB, `changeset_create` 0.6 KB; the long lists of the issue (`unplacedWrites`, `unmodelledCalls`, `weakCallPairs`, sibling plans) were cut by #2495, #2519 and #2435.
- **`project_status` reads the code and the changesets as they are (#2198, #2448, #2101, #2326, #2490):**
  - A referenced file the change deleted is marked `deleted` in `codeDrift.changedSourceFiles` and `uncommittedSourceFiles`, still with the elements whose source references name it, and `referencedFilesDeleted` and the drift sentence say how many: leads to check, nothing is decided. It listed the file like any changed one.
  - Changed files no element references that are snapshots (`__snapshots__/`, `*-snapshots/`, `*.snap`), changelog fragments (`changelog.d/`, `.changeset/`) or lockfiles are counted apart in `unreferenced.generated` (`files`, `byKind` and a few names), not in `unreferenced.files` or the first names of the answer, where about 150 of them buried the 11 new source files. The `unreferencedFiles` list still pages them, last, each marked with its kind.
  - `task: "review"` on a branch whose plan landed names the landed plan and its kept as-built record (`changesets.landedOnBranch`) and makes `changeset_verify` the step, with `changeset_show` after it. It said there is no plan to review, or listed unrelated staged plans.
  - A landed verification record's untracked `base-index.json` no longer makes `changesets.untracked` call its folder untracked: the design keeps a record's index out of git, and the note told reviewers to `git add` it. A landed plan's own index is still reported.
  - The installed-version unit test (`a dr server older than the installed CLI`) gives its own baseline, start time and bridge instead of reading `cli/dist`'s mtime and the machine's running shared DR server, so it passes in a worktree and right after `npm run test:unit` rebuilds.
- **A `codebase_extract` decide item that accepts a `none` suggestion covers the cards the since range changed (#2502):** `{where: {suggestedBy}, as: "suggestion"}` over a suggestion that says not-an-element (the test-file rules) reached every symbol in the changed files, recorded the untouched ones as not elements unseen, and was held as beyond the view. It is scoped like every other item of a since run: the untouched symbols are counted (`untouched`) and left alone.
- **A `codebase_extract` run past its budget says its `detect_changes` result is kept (#2397):** the error names the changed-symbol count and that the same call reads it from the cache and spends the whole budget on the rest.
- **The `dr mcp` bridge says whether the DR process is busy when it does not answer initialize (#2397):** the 30 s wait covers the request itself (a process busy with a call never accepted it, and the bridge waited without a limit), then asks `/health`: the error names the tool call still running and for how long, or says the process answers and is not busy, or that it does not answer `/health` either. `/health` (with the token) lists the running MCP tool calls as `toolCalls`.
- **`codebase_extract` decide answers stay compact (#2497, measured):** a decide over a busy range answers about 7.5 KB against the 23 KB of the run's own report, with no store, call or route candidate repeated. The release 0.23.0 sent them whole (#2495 fixed it); `codebase-extract-compact-size.test.ts` pins the numbers.

- **The changeset tools' answers match what is stored, and their arguments read as one vocabulary (#2278, #2231, #2437, #2489, #2510):**
  - `changeset_brief` names an element the plan stages both an add and a delete of (`netZero`: count, ids, and the `changeset_unstage` call that takes the pair out). The two cancel, so the element is in no count, and a changeset staged before a delete unstaged its add (#2046) showed no sign of it.
  - The compact `changeset_brief` `sourceFiles` are the stored repo-relative paths (`scripts/lib/routed-edge-metrics.mjs`), as `model_show` gives them, not a file's name alone.
  - `changeset_brief` lists the elements the hub rule stopped the trace for as `intent.notWalked` (`counts.notWalked`), not as `untraced`: they would trace if hubs were walked through, so the answer says the trace did not walk them, for you to check. `untraced` holds the elements the trace found nothing for. `detail: "full"` is as before (`untraced` with `walk.blockedByHub`).
  - `changeset_adopt_source_references` names a confirmed id that needs no copy (its matched element has nothing the plan lacks) under `alreadyPresent`, with the reason, and counts it there. `unknownIds` holds only ids verify did not compare.
  - `changeset_create` no longer reads `purpose` as `intent`: a call that also sent `description` was refused as two intents it never sent. `purpose` is refused as an argument the tool does not take, naming `intent` (or `description`) and the arguments it takes. This undoes the `purpose` for `intent` synonym of #1973.
- **The viewer's commit route answers only after `model.updated` went out (#2499):** a commit's reload and the file watcher's reload of the same write overlap, and the one that started first is dropped; its caller used to return at once, so `POST /api/changesets/:id/commit` could respond (and send its final `done` progress) before the newer reload had broadcast the model. A dropped reload now waits for the newest one to finish.
- **Release prep's model-currency check no longer compares `cli_version` (#2505):** a manifest's `cli_version` only records which CLI last wrote the model, so it is behind any release that changed no model and no release could pass without inventing a change to stamp it. `scripts/release-versions.ts`, `/dr-release-prep` step 5a and the `dr-release-preflight` agent check each model's `spec_version` only.
- **The code index's state is read as it is, by one rule (#2060, #2196, #2232, #2239, #2396):** every tool judges the index with `judgeIndex`, and its answers now say what is true:
  - A change to a file the codebase's `.cbmignore` leaves out of the index no longer makes it stale or blocks `codebase_verify`; such files are listed in `index.ignoredChanges` (`codeIndex.ignoredChanges` in `project_status`), unless `.cbmignore` itself changed since the index (in a commit, or written after it, as DR's own git-hidden `.cbmignore` is). A deleted or renamed-away file is matched by its name. `project_status` counts unreferenced changed source files `.cbmignore` leaves out apart, in `codeDrift.unreferenced.cbmignored`, not as new code to model.
  - Edits the index read before they were committed no longer make it stale once committed as read. A file is never called an uncommitted change when the working tree has none: a file the index read uncommitted whose content has changed since (reverted, or committed differently) makes the index stale, listed in `changedSinceRead`.
  - An index built by another analyzer version names the binary this dr runs (path and version, `analyzerMismatch`). When that binary is older than the one that built the index, the answer says re-indexing would rebuild it with the older version and points at the dr server's PATH instead, and `codebase_extract` refuses rather than indexing first with it.
  - A `codebase_index` run that finishes done but recorded another process's run (`joined`) says the index is still stale and that `codebase_index` once that process is done indexes it at a known commit.
  - `project_status`'s `indexing` says when a later index replaced the one a failed `codebase_index` run left (`supersededBy`, `note`; only an index taken after the failed run finished counts), so an old failure doesn't read as the index's state now; `codebase_index`'s `next` no longer says to fix such a failure.
- **`codebase_extract`'s counts, evidence and reads match what is stored (#2230, #2478, #2484, #2493):**
  - The members of a "N helpers/tests of X changed" group the answer lists count as shown: a `decide` item over them is no longer held for `confirm: true`. (`confirm` is a typed `true` in the input schema, as `preview` is; a test pins it.)
  - A call or read from another file onto a function declared inside a function (a callback passed as an option) is read as a name-only match: it is listed with the weak calls, not as an `unmodelledCalls` entry, and the nested function's card carries no `sharedUse` (`error()` calls across the repo were read as calls to one `z.enum` callback).
  - `planCoverage` offers an element the plan gave no code to the changed cards whose symbols share words with its name or description (`sharedWords`), alone when any do, with `othersNotListed` counting the rest; the same 22 changed functions were listed under every such element.
  - A `view`, `page` or `list` read that names the changeset a run left waiting and gives `intent` makes the changeset, as the run does; the read says so in `created`.
- **Three hints that named something that didn't work (#2193, #2318, #2451):**
  - `dr visualize` tells you to run `dr farm status` to see the farm; the hint named `dr farm list`, which is not a command.
  - The dr-architect agent lists `changeset_discard`, so a review's check can discard the as-built changeset it made instead of running `dr changeset revert` through Bash; its instructions say when (the task said to leave no record, or you said so) and never for a changeset it didn't make. The plugin's copy, the project copy `dr claude install` writes and the release gate's baseline copy all list it. DrBot's chat still refuses it: discarding is the person's step in the viewer.
  - `codebase_query` says `TestCase` and `TestSuite` are the cards extraction makes from the test files' `it()` and `describe()` calls, not labels in the graph: an empty answer to a query naming one, and `view: schema`, say so and give the query that lists the graph's test files (`MATCH (m:Module) WHERE m.is_test = 'true' RETURN m.file_path AS file`).
- **`changeset_verify` reads `against` the same way with or without `changeset` (#2488):** `against` always names the as-built record and `changeset` (default: the active plan) the plan. With no `changeset`, the active changeset is the plan; when none is active, or the active one is itself an as-built record (also with `against: {base: true}`), the plan the record verifies is used (the notes say so, and when the active plan is not the one the record verifies); a record whose plan can't be found, a record named as its own plan, or a record named as the plan beside a plan named as `against` is refused with the `changeset_verify` call that names them the right way round, never compared with itself or read as the plan. `changeset_adopt_source_references` and `changeset_adopt_unplanned` read it the same way.
- **Compact answers stay in their size budget (#2235, #2370, #2406):**
  - `codebase_extract`'s compact answer leaves the repeating evidence lists out unless asked: `storeCandidates` (and its `unplacedWrites`), `weakCallPairs`, `unmodelledCalls`, `routeCandidates`, `apiClientCandidates`, the decided rules, the shared helpers and the shared test helpers each show their total and the `list:` call that reads them; the reading notes (`note`, `...Note` fields) are left out; the warnings, plan coverage and the conflicts of `acceptLinks` show their first few with the count of the rest. A busy range that was 12 KB is 5 KB, and once nothing is open the answer is 3 KB. Nothing is hidden: the open card count, every total and what the tools couldn't check stay, and `detail: "full"` is the whole report.
  - A `decide` of hundreds of items answers with what it decided (counts per outcome, what it staged, the cards still open, the warnings) and the items to check: the first ten in full, the rest grouped by reason with the positions of their first items, and `limit` lists more. It was the whole run report: 345 KB for 767 items.
  - `changeset_verify` offers a link's `relationship_add` once: a link to an element the build added is in that element's `takeBuilt`, and the unplanned link says so in `takeBuiltWith` instead of repeating the call. `changeset_adopt_unplanned` takes such a link with its element and counts it as left out when the element is.
- **`changeset_verify` honours `sections` and `limit`, and stays inside its size budget (#2163, #2458):**
  - `detail: "full"` with `sections` gives those sections whole (as `changeset_brief` does), where it used to return the whole report and ignore both; `suggestedToCheck.deletions` is a page like the other lists. `summary` and `unwired` are refused naming the sections `changeset_verify` takes and where each lives.
  - With `against: {code: true}` the default answer is compact: the counts, the elements and links the graph looked up as lines, and what it couldn't look up counted and grouped by why (`notChecked`: the files to read once per group, the first ids, never "missing"). A 67-element plan of Markdown, KiCad and workflow files was 114 KB; every one of them is still listed, by `sections: ["elementsNotChecked"]`, `["relationshipsNotChecked"]` and `["toRead"]` (and `["elements"]`, `["relationships"]`), a page of `limit` each, whole with `detail: "full"`. `ids`, `layers` and `milestone` now narrow the code answer, the counts too, with the whole plan's in `wholePlan`.
- **A planned `depends-on` to a module element isn't missing when the caller reaches another export of its file (#2479):** an element sourced to a whole file, or to one symbol of a module, may stand for the module, so when no call reaches that symbol, `changeset_verify` looks for a call path to any symbol of the target's file and lists the link under `callPathsToCheck` with `toFile`, the path, the symbol it ends at and any other element that names it. Only a `depends-on` is looked at this way; it is for you to read and decide, never counted as missing or as built.
- **Sibling plans say what is true now (#2026, #2435, #2452):**
  - `changeset_create`'s `siblingPlans` is a count, not the list: `total` (one per plan, however many worktrees hold it), `landed`, `records` and `others`, and only the plans that match this one in `matching` (with `siblingWarning`). It names `project_status` with `list: "siblingPlans"` for every plan. A plan held by many worktrees is one entry naming the first five and how many hold it, in `project_status`'s `siblingPlans` too (its total counts plans, not copies) and in the warning, which names each plan once.
  - A checkout whose folder is gone, or whose changeset folders hold no `metadata.yaml` (a scratch checkout cleaned up), is reported once as a group in `siblingPlansNotRead`, naming the checkouts and the git call that clears them from the farm, instead of a line per checkout and per folder.
  - `project_status` marks a staged changeset `stale` when it was staged 14 days ago or more, committed where the base branch holds it (its branch merged, or staged there) or on no branch, and never landed, with who staged it (git's author and date of the commit that added it) and what was read. `staleNext` says the moves once: read it and land it, discard it on the user's word, or leave it; a verification record is never landed. Nothing is discarded, hidden or landed for you.
  - The as-built-first warning of `changeset_commit` no longer fires for a reconcile or bootstrap (it has no plan to land first), and names only staged plans, never verification or upgrade records (#2452).
- **Sibling plans read as they are (#2024, #2366, #2409):** `changeset_create` and `project_status` list a sibling plan that already landed (its name is in a landing record of the asking checkout, of the checkout that holds it or of the base branch, or its branch merged into the base after the plan was staged, with commits of its own) with `landed` saying why, and never raise it as `siblingWarning`. The warning matches the same issue only where a plan names it (its name, branch, a leading `# title`, or a `Closes #n` line), no longer on any `#n` in its intent, and each reason names the text that matched (the issue and where each plan says it, the words a name or intent shares). `changeset_overlaps` reads the same plan set as `changeset_create`: a plan named from another worktree is loaded from it and compared, and with no `changesets` it compares this checkout's staged plans with the other worktrees' (landed plans and records are left out and listed); `inOtherCheckouts` says where each one lives, and it says when the other checkouts could not be read.
- **`codebase_extract`'s lists answer (#2054, #2073, #2433):**
  - `view` and `list` after a run that staged nothing and left nothing read that run's record (`last-run.json`) and answer its empty lists (`total: 0`) in one line saying no changeset was made, instead of "No extraction changeset … yet". After HEAD moved they read the run's record too, with a `stale` block (read at, now, the cards' files the commits since changed) instead of a refusal; the cards of a stale read are not offered to `decide`, and a read removes nothing.
  - A read with no record says nothing was read or created under that name, names the run's record or a preview's that exists, and gives the call that reads it. The refusals for a taken changeset name say nothing was read, staged or created.
  - A preview's `suggested.updates` and `impacted` counts carry the call that lists them (`preview: true` with `list`), and a read without `preview` says a preview's lists are read with `preview: true`.
  - `contentChanges` is listed in a compact answer (it is for you to check, not a bulk suggestion), and a list an answer shows only as a count says the call that lists all of it, not "the rest from offset 0".

### Removed

- **`spec.cli` is gone from `project_status` (#2256), a breaking change for anything that reads it:** it was a deprecated alias of `spec.bundledSpec`, kept since 0.21.0 (#2143). It never held the CLI's version: read `spec.bundledSpec` for the spec version the running CLI bundles, and `server.version` for the CLI's own.

## [0.23.0] - 2026-12-21

One verdict on the code: extraction, `changeset_verify`, `codebase_verify` and `project_status` now pair model elements with code through one matcher and measure drift by one rule, and what a tool can't see is listed for the agent to check instead of counted as missing. `dr upgrade` gains `--model-only` and `--relayout-only`, and `dr serve --restart` moves the shared DR process onto a new CLI without dropping work.

**Specification Support:** v0.21.0

### Added

- **`scope.notRead` lists the changed code files extraction could not read (#2199):** a `since` extract names the changed files the graph has no nodes in, and non-code or `.cbmignore`d files, as evidence to read, never as missing or drift.
- **`dr upgrade --relayout-only` and `project_upgrade` `relayoutOnly` (#2346):** sort and lay out the model's element files at the spec the model is on, and write nothing else: no spec migration, spec reference, `relationships.yaml` rewrite, reports or files outside the model. A model that is invalid, or far behind the spec, can take the sorted layout in a commit of its own, and the migration runs after it.
- **`dr serve --restart` moves the shared DR process onto the installed CLI without dropping other sessions' work (#2369):** the process stops taking DrBot turns, waits for a moment with no request or turn in flight (`--wait <seconds>`, default 300), refuses new work, gives up its record and exits (`POST /server/handover`, behind the token); a process on the installed CLI starts on the same port with the same token, so browser tabs and `dr mcp` sessions reconnect to it. Still busy when the wait ends: nothing is cut, the old process serves on and the command exits 1. A process from CLI 0.22.0 or earlier can't hand over: when idle it is replaced on its port, when in use a new process starts beside it. A process attached to a terminal is refused. `--json` prints the outcome. It is the command an install runs after it installs a new `dr`. Every message that advised `dr serve --stop` for a stale process now names `dr serve --restart`.
- **`project_status` reports this session's `dr mcp` bridge (#2227):** the bridge sends its own CLI version and the dr installed where it was loaded from. `server.bridge` is `behind` when it predates CLI 0.23.0 or runs older code than the process (reconnect it in the client), and `server.status` is `stale` when the bridge's install is newer than the process's own (`installedSeenBy: "bridge"`), which reading the process's own package folder could not see.
- **`changeset_verify` reads a planned test sketch's rename and a `tests` link's calls (#2375, #2398):** with `against: {code: true}`, a sketch whose title the file no longer has carries `renamedTo` candidates, and a `tests` link is `direct` (with the line) when the case calls the tested symbol; otherwise it is left to read. Against an as-built, a planned link between two hand-staged elements is listed to read, not missing. A lone unsourced add is still not paired with a lone built add (#2390).
- **`changeset_adopt_unplanned` takes the as-built changeset's unplanned elements and links into the plan in one call (#2064, #2304):** it reads the same unplanned items `changeset_verify` lists with a `takeBuilt` call each, previews them without `confirm` (counts, elements, files, what the filters leave out), and with `confirm: true` stages them as one `model_add` batch, one `relationship_add` batch and, with `deletes: true`, a `model_delete` (`files`, `types`, `layers` and `ids` choose the subset). The agent decides what belongs; nothing is staged without `confirm`. A review fix after a landing, or a branch built with no plan: `changeset_create` a plan, run `codebase_extract`, then this.

### Changed

- **The bundled viewer is 0.26.0 (was 0.24.0):** it adds the Dynamic diagram and its export to SVG, PNG, Structurizr and C4-PlantUML.
- **Cards used by two or more files carry `sharedUse` (#2362):** who uses the element, the spec's own `x-dr-distinguish` alternatives and a question for the agent. Nothing is staged or decided.
- **Verify pairs renamed files and offers compatible cards (#2391, #2393):** same-file evidence reads renamed files, suite cards list the sketches and elements that name them, `planCoverage` offers a file's compatible cards when the plan's symbol isn't the code's, and a plan-named as-built element declared `extracted` is read from the code. Offering test sketches for a new test file is #2401.
- **Changeset loads read metadata only (#2194):** by-name loads and listings no longer parse every `changes.yaml` in full, and budget errors name stage timings. A mitigation for slow `since` previews, not a reproduced fix.
- **The migration lists every relationship it drops or rewrites, with why (#2346):** the dry run and the run print one line per relationship: `rewritten <old> to <new> (catalog rule: ...)`, `dropped <relationship> (now the same as ...)` for a duplicate, and `dropped <relationship> (no replacement in the catalog: its type ... is retired)`. Before, a rewrite was not listed and the drops were counted by type in the dry run. The `relationships.yaml` sort step no longer says "the relationships are unchanged" beside a migration that changes them: it says the step changes none and where the migration's are listed.
- **A component used from several files carries `sharedUse` (#2425):** a JSX element (`<ImageTile/>`) is a `CALLS` edge in the code graph, and `sharedUse` counted only `USAGE` edges, so the shared components of a React app had none while same-named local helpers did. A call from a `.tsx`/`.jsx` file into a symbol a `.tsx`/`.jsx` file defines now counts as use, with its users listed. On image-board (#2364) `ImageTile`, `Lightbox`, `LabelChip` and the shared dialogs now come with `ux.librarycomponent` and `ux.componentinstance` as the spec's alternatives. Evidence only: nothing is decided or staged.
- **A review after the plan landed is told the one step that checks it (#2418):** `changeset_verify` of a landed plan against its as-built record, whose staged changes are all in the base now, says the record holds nothing to compare (`alreadyInBase.emptyRecord`, confidence low) and names the call that does check: `codebase_index`, then `changeset_verify` with `against: {code: true}`. `codebase_extract`'s refusal of a landed plan no longer offers `plan: <the landed plan>` (it would be refused), and the refusals of a landed plan and of a recorded as-built name the same step.
- **`codebase_verify` groups `suggested_to_check` (#2403):** a layer's suggestions come as `suggested_to_check_groups`, one per rule and suggested type, each counted with a sample of three, and `suggested_to_check_total` is the whole count, so thousands of suggestions no longer bury the relationship differences. They stay suggestions: not drift, not a gap. `codebase_extract` has a card for each symbol.
- **Cards and verify's not-checked notes cite the visibility table (#2415):** a `needs-attributes` card lists each open attribute whose table row says extraction can't see it (`proposed.cantSee`, with the row's reason) for the agent to read in the code, and `codebase_verify`'s not-checked reason for a type extraction can't produce is the table row's (`ExtractionCoverage.reasonFor`).
- **`changeset_verify` lists changed files no element references, and the CI check shows both leads (#2389):** `unreferencedChangedFiles` joins `onChangedFiles` as leads to check, never drift or missing. `scripts/dr-model-check.mjs` adds `onChangedFiles` (elements sourced to a changed file whose entry the PR leaves alone) and `unreferencedChangedFiles` to its report; neither changes the verdict.
- **One table of what extraction can see (#2353):** `ExtractionCoverage.visibilityTable()` has a row for every spec element type, relationship predicate and field of every type, each with whether extraction sees it, the producers or code edges that make it visible and the reason when it does not. A test fails when a type, predicate or field has no row. The predicates a call only suggests are now read from the call edge's inverted preferences in the edge mapping, not a fixed pair.
- **A ux element's `triggers` link into an `api.operation` is unverifiable, not missing (#2068):** a call never reaches a route from the frontend (it goes over HTTP), so `changeset_verify` and `codebase_verify` list the link with that reason.
- **A description-only plan says so first in `interpret` (#2228):** the evidence names the plan as descriptions to read, not changes the tools failed to confirm.
- **Validation errors quote the spec's rule and ask how to model the pattern (#2363):** `dr validate`, `model_validate` and refused relationship writes (a slot a cardinality limits, a triple the catalog lacks) add the predicate's meaning, the relationship's own description, the alternatives the node schemas name ("Use X instead when") and the question, all read from the spec by `cli/src/core/spec-rule-text.ts`.
- **`dr farm sync` stages no changeset (#2091):** it pulls each project, records the commit and reports the changed files, and each changed project's entry carries `next`: the `codebase_extract` call with `since` set to the previous sync commit, whose as-built record is the change. The `farm-sync-<project>` changesets, the file-to-element staging and `--auto-commit` are gone; `--auto-commit` and `--force` are accepted with a warning. The JSON entries lose `change_count`, `changeset_id`, `auto_committed`, `committed_changes` and `commit_error`; a file named by several elements no longer makes a sync `partial`. How a farm summarises changes across its projects stays with the milestone "Changes planned across farm projects".
- **One element-to-code matcher for extract and verify (#2351):** `codebase_extract`, `changeset_verify` and `codebase_verify` pair model elements with code through one matcher (`cli/src/core/code-matcher.ts`) instead of three pairing codes of their own. It reads every source location of an element, not only the first; an update's element carries its base locations; a file git renamed in the range is read at its new path; and routes pair by method and path whatever the path parameters are called (`:boardId`, `{boardId}`, `{}`) and with the router prefix a file declares (FastAPI `APIRouter(prefix=)`, Flask `Blueprint(url_prefix=)`). It produces evidence only: a suggested update, a card or a lookup, never a staged change.
- **The experiment registry records the codebase-memory version (#2410):** each experiment and build records `cbmVersion` (`codebase-memory-mcp --version`), the arm's baseline is picked on the experiment's own version (a baseline known to be on another version is never chosen; `--record-baseline` marks a baseline re-recorded later), a comparison across versions says so in its report and verdict, and the list shows the version. A source ref that only abbreviates the commit is no longer shown as a branch. `cascade-baseline-cbm013-6fab409-b6c55a` is now the baseline of `route-reach-54ffb6d-b6c55a`.
- **Cross-model references pair through the one matcher (#2376):** the other model's elements are indexed by a `CodeMatcher`, so a call's route pairs with an API operation by its attributes or any location's route symbol, whatever the parameter names, and under the router prefix the handler's file declares in the other codebase (FastAPI `APIRouter(prefix=)`, Flask `Blueprint(url_prefix=)`). The route-name regexes in `cross-model.ts` and `cbm-responses.ts` use `parseRouteName`.
- **`project_status` and the CI check measure drift by one rule (#2352):** the baseline is the commit the as-built landing's extraction read: the stamp's `read_commit` when the repository has it, else its `code_commit` (`cli/src/core/drift-rule.ts`; `scripts/dr-model-check.mjs` repeats it as plain JavaScript, and `cli/tests/unit/core/drift-rule.test.ts` runs both and fails when they differ). Before, `project_status` counted from `read_commit` and stopped with an incomplete-history answer when the repository lacked it, while the CI check counted from `code_commit` only. Large drift is now more than 25 commits in both (`project_status` said 25 or more). A plan is no longer gated on drift (#2025): `project_status` with `task: "plan"` keeps the plan step and says the drift in `nextStep.info`, the index step too; a review is still gated.
- **A verified, landed plan reconciles the files its as-built record covers (#2025):** a referenced file that changed since the baseline is not counted as drift when a kept verification record (`recorded`, committed with its plan) names it in a source reference and the file is unchanged since the code that record read. They are listed in `codeDrift.coveredByVerifiedPlans` with the plan, for the agent to check.

- **codebase-memory-mcp 0.13.0 (#2095):** the recorded fixtures moved to `cli/tests/fixtures/cbm-0.13.0/` and `cbm-docs-repo.responses.json` was re-recorded. 0.13.0 makes Go 1.22 `ServeMux` method-pattern registrations served `Route` nodes with `HANDLES` edges, which 0.12.1 missed. A documentation section's `end_line` now runs to the line before the next heading, so a doc excerpt's `lines` can include trailing blank lines.

### Fixed

- **`dr upgrade --model-only` writes inside the model only (#2345):** it no longer removes the generated `documentation-robotics/README.md` and `reports/*.md`, writes `documentation-robotics/.gitattributes` and `changesets/.gitattributes` (or registers the merge driver), or creates the `upgrade-drops-*` and `upgrade-fills-*` changesets. The dry run lists the reports under "Left alone" and no longer lists those files or changesets; the dropped relationships and the values left empty are listed in the output instead of recorded. Staged changesets in step with the model are still re-baselined (their `metadata.yaml`). `project_upgrade` `modelOnly` does the same, previewed as well as applied.

- **`consumedApis` no longer lists a baseline report path as an unmodelled client (#2404):** `BASE` in an environment variable's name now has to be a word of it, so `EVAL_BASELINE` isn't a base URL variable.

- **`dr serve` no longer spins at 100% CPU when its stderr closes (#2350):** a write to a closed stdout or stderr (EPIPE) is not logged as an uncaught error, nothing is logged once the process is stopping, a stop exits by a 5-second deadline even when a step hangs, and a second signal exits at once. An isolated process whose state directory was removed, or a `--foreground` process whose `dr serve` is gone, stops.
- **A stale DR process's refusal names the process and the fix, not the model directory (#2365):** a write refused because the installed CLI changed under the process is no longer wrapped as "Failed to persist changes … check that the model directory is writable"; it says which process runs the old code (the shared DR process with its pid, or the session's in-process `dr mcp`), the installed CLI's command that finishes the write, and `dr serve --restart`.
- **`project_status` no longer gates a PR on drift from before its branch (#2379):** on a branch, `codeDrift.branch` splits the drift at the commit where the branch left its base: the branch's own part, which its PR clears with `codebase_extract` since the base and `changeset_verify`, and the part from before, which only one reconcile on the base branch clears (the sentence names it and its size). A review is gated only on the branch's own large drift, checked from its base. `changeset_commit`'s `codeDrift` line says the same.
- **`codebase_verify` lists inferred `tests` links apart from drift (#2178, #2098):** a link the code graph shows only by inference (`TEST_FILE_NAME`, the test file's name; `TEST_CALL_VIA_REJECTED`, calls through a symbol a decision rejected) is listed under the testing layer's `relationships.inferred_to_check` with `inferred_to_check_note`, not under `in_graph_only`, and is not counted against the layer's status. The note says which call settles one: `relationship_add` if the link is right, `codebase_extract` `reject` with `relationship` if it is wrong, which now records a link between two model elements even when no run staged it. A test sketch left unpaired because another sketch already pairs its case says which sketch (#2098), and the consumed-API check no longer takes a test sketch sourced to a client file for the client.
- **`changeset_verify` pairs test sketches the way `codebase_verify` does (#2103, #2245):** with `against: {code: true}` a Python (or other non-JS/TS) test sketch is looked up as a symbol; a JS/TS sketch is found by its own title, a title under suites the sketch leaves out, a describe block it names, or a `describe.each`/`it.each` template (`%s`, `%d`, `$name`). Against an as-built changeset, a planned JS/TS sketch pairs with extraction's test-case card in the same file by those titles (a describe block pairs as a group of its cases), and is missing when no case is there. A sketch paired with a case by the shared file alone offers no rename and no source reference to copy.
- **classify-eval's `build-model.ts` no longer pays Clef for a build its agent can't run (#2395):** a build checks `claude auth status` before it makes or spends anything, and refuses when the builder agent isn't signed in. A failed build whose scratch copy is still there is run again in place, reusing the Tier-1 cache it filled, so only the cards not yet asked are paid (`--clef-cap-usd` is then the build's total across attempts). Interrupting a build now stops its Tier-1 fill. Maintainer tooling, beside the product.
- **An extracted description ends at a sentence (#2330):** a docstring longer than 280 characters is kept to its last whole sentence (the first sentence whole up to 600 characters), not cut mid-sentence with `...`, so `takeBuilt` no longer copies a description that stops in the middle. A first sentence past 600 is cut at a word and still ends in `...`; `changeset_adopt_unplanned` lists such descriptions under `checkDescriptions`.
- **`changeset_verify` with `against: {code: true}` no longer reads a link the code graph can't see as reach `none` (#2102):** a link no code edge maps to (a JSX render, so `composes` between React components) is listed under `relationshipsNotChecked` with the extraction table's reason, and a link to a `use…` hook in JS/TS with no call path is listed there too, since the graph holds no calls to hook symbols. A link only a call suggests is still probed.
- **`codebase_extract` pairs and offers the right cards (#2089, #2106, #2156, #2177, #2190):** an element claims every symbol its locations name, so a second symbol it names is no longer an "ambiguous" card; a card or a staged add beside an element of its type in the same file carries that element as `sameFile` evidence with the `model_update` that would add the location (a note, never a block); a card the plan names, decided as the type of the element the plan updates, pairs with that element (an update) instead of a second add; `planCoverage` covers the plan's updates, offers cards the range changed whose candidate types include the planned type for an element the plan gave no code, never offers a test suite for a non-test type, and says why when it is empty.
- **`changeset_verify` no longer compares an as-built record with itself, or counts an unbuilt part as missing (#2170, #2174, #2176):** with no plan named and the as-built changeset active, the plan is the one the record verifies (else the call is refused and says to name the plan); against the base, a committed plan reads low confidence and counts the matches that are the plan with itself under `alreadyInBase`; a small as-built record against a big plan gets a note naming the `ids` call that scopes the comparison to the part built.
- **`changeset_verify` reads what it cannot confirm as unverifiable, not missing (#2075, #2112, #2138, #2276):** a planned name or type update of an element the model already has is unverifiable ("extraction doesn't write name"), since extraction only names what it adds, unless the build changed it. When the as-built changeset holds no relationships, the plan's links between matched elements are unverifiable with that reason (after any call path found), with a note and `noBuiltRelationships`, instead of missing. A hand-staged, updates-only as-built record says in its warning why confidence is low and what raises it (`codebase_extract` with `since`, or reading each in the code). `changeset_verify` with `against: {code: true}` reads a line the graph returns as a numeric string, so `line` is no longer `null`.
- **`changeset_verify` lists elements sourced to files the build changed that the plan and as-built record never touch (#2175):** `onChangedFiles` and a note, as leads to check against the code, never drift or missing.
- **`changeset_verify` no longer calls decide-staged as-built elements agent-added and "copied from the plan" (#2243):** an element the run's record lists as staged by the agent's `decide` from a card is extraction's, even when the plan holds the same id.
- **A route card's `api.operation` suggestion no longer proposes a method the schema refuses (#2030):** a route the analyzer gives the method `ANY` carries no `http_method` from the code, and its card says the method is open and how to give one (`decide` with `attributes: {http_method}`).
- **`codebase_extract` reads a route only an OpenAPI file declares, or another host's, as `codebase_verify` does (#2116):** the card is an `unhandled-route` card with no suggestion and says which it is (`declaredAs`), instead of an `api.operation` suggestion verify doesn't expect.
- **`changeset_verify` pairs a plan's operation with the route card it names (#2166):** an `api.operation` pairs, as a probable match with its reason, by method and normalised path (from `http_method`/`http_path`, a `METHOD /path` name or a source symbol), or when the plan's id reads as the route (`get-api-boards-board-id` is `GET /api/boards/{}`), whatever the parameters are called.
- **`project_status` no longer counts files a kept `as: none` rule decides as unreferenced (#2142):** a rule whose `where` names files and nothing narrower decides every symbol in them, so those changed files go in `codeDrift.unreferenced.excludedByRule`, grouped by rule with its reason, outside `files`, `sourceFiles` and `newSourceFiles`. A rule that decides some symbols only leaves its files counted, for the agent to check.

- **The release preflight checks its installs first (#2340):** `dr-release-preflight` runs `scripts/preflight-deps.mjs` before any phase. In a fresh worktree without `cli/node_modules` or `cli-validation/test-suite/node_modules` it returns SETUP NEEDED, naming each missing install and its `npm ci` command, rather than a BLOCKED report for a failure unrelated to the release. It only reports; the caller installs.
- **`codebase_verify` read only an operation's first location and missed routes under a router prefix (#2159):** a route now pairs by any of an operation's locations, and a route the graph reads without its file's router prefix (an empty path included) pairs with the operation that names the full path.
- **`changeset_verify` against the code reported a parameterized route absent (#2274):** a planned route is looked up by its route key, so `POST /api/boards/{boardId}/generate` in the plan is found where the code registers `/api/boards/:boardId/generate`. Every location of a planned element is tried, links are checked across up to three locations per end, and a link end the plan doesn't change is read from the model.
- **A renamed test file read as deleted tests (#2107):** `codebase_extract` with `since` pairs an element whose file the range renamed with its symbol at the new path, as a suggested update that moves the location (the old one is dropped, not kept beside it), instead of a candidate delete and a new card.
- **A renamed test read as a deleted sketch and a new test (#2057):** when a sketch's title is gone from its file and the file has a test whose title is close to it (or is the only test no sketch names), the candidate delete names it (`renamedTo`) and its card names the sketch (`renamedFrom`), pointing at `model_update`; a bulk accept of deletes leaves such a sketch alone. `codebase_verify`'s testing check lists the same as `renamed_to` and leaves those sketches out of its ready `model_delete`.

## [0.22.0] - 2026-12-16

Parallel branches merge cleanly: two branches that each land a plan now merge without hand-edited model files. Layer files are written in id order, parts of one plan land in parallel, `dr merge-model` is a git merge driver that each clone registers itself, and a merge that still leaves conflict markers says how to finish. Review fixes after a plan lands go into a second plan. The spec is unchanged (v0.21.0).

**Specification Support:** v0.21.0

### Added

- **`dr merge-model %O %A %B [%P]`, a git merge driver for model files (#1937):** it merges a layer file by element key and `relationships.yaml` by row (source, predicate, target), three ways. An entry added or removed on one side is taken; different fields of one entry changed on the two sides merge field by field (the landing's `mergeFields`), and the metadata stamps take the later. A field both sides changed to different values, or an edit beside a removal, is never decided: that one entry is left between git's conflict markers, the rest of the file is written merged, and the command exits 1 so git reports a conflict. The result is written sorted, entry by entry. A file it can't parse, or one that isn't a layer file or `relationships.yaml` (the manifest, landing records), falls back to `git merge-file` and exits with its result. See the next entry for registering it.

- **dr registers the model merge driver (#2287):** `documentation-robotics/.gitattributes` marks the model's YAML files `merge=dr-model`, and dr registers the driver in each clone's `.git/config` (`merge.dr-model.driver`; git config isn't committed) from `project_init`, `project_upgrade` / `dr upgrade` and the first changeset write in a clone, so a fresh clone or worktree gets it without a manual step. It is idempotent and replaces a stale driver line. The driver is a shell line that runs `dr merge-model` when `dr` is on the PATH and `git merge-file` when it isn't, so a machine without dr merges by line as it did before. The upgrade scan reports a clone that has the attribute and no driver (`outsideModel.mergeDriver`, `flagged`). GitHub's merge button and other hosts run no custom driver: a PR merged there relies on the sorted layout (#2286) alone.

### Changed

- **A landed plan is a fixed record, and its refusals say what to do next (#2327):** review fixes made after a plan lands go into a new, small plan (`changeset_create`, stage the fixes, verify it) landed as the PR's last commit. `changeset_activate`, `changeset_update` (which now refuses a landed plan's name, intent and `dependsOn` too), `changeset_unstage`, staging from `model_add` / `relationship_add` and `dr changeset commit` refuse a landed plan with that step in their suggestions, one wording everywhere. `changeset_commit` answers `already-landed` with it in `next`, and with `reland: true` and the landing present adds `relandRefused`. The `dr-plan` command, the change-planning skills, the server instructions and `docs/CODEBASE.md` say the same.
- **Layer files are written in id order (#2286):** a layer's element file keeps its entries sorted by key (the element's path, else its id), so two branches that add different elements to one layer change different places in the file and git merges them. Every write goes per entry (`cli/src/core/layer-file-text.ts`): an entry whose data did not change keeps its bytes, a changed one is rewritten where it is, and a new one goes in its place by key. A new file is written sorted. The spec migrations that rewrite layer files write them the same way.
- **A landing edits a file not yet in id order in place (#2118):** it changes only the entries it touches and keeps their order, appending new ones, and doesn't re-lay out a whole file, an earlier dr's folded strings included (a file dr can't cut per entry, such as one with a YAML anchor shared between entries, is written whole with a warning naming it). A file with CRLF line breaks keeps them. `changeset_commit` no longer refuses a landing that would have re-laid out a file, and no longer warns about it; `relayout: "with-landing"` is accepted and ignored. A one-element delete is that element's lines.
- **`dr upgrade --relayout` and `project_upgrade` with `relayout: true` sort (#2286):** they sort each layer file's entries as well as laying it out, still writing a file only when its new text parses to the same data. The upgrade scan counts the files not in id order (`relayout.unsorted`) and says to run the relayout, and `project_status` counts them in `model.layout`.
- **`codebase_extract` and `codebase_verify` keep decisions per worktree (#2104):** recorded rejections live in the worktree's own git directory (`<git-dir>/dr/extract/decisions.json`), so a rejection in one worktree no longer changes another's cards mid-review. Each worktree starts from a copy of the main checkout's file (where the one shared file was) on first use, which is left as it is. A linked worktree's decisions go when `git worktree remove` removes it. The tool texts and verify notes now say so.

### Fixed

- **A merge that left conflict markers in model files says how to finish it (#2240):** two PRs that each landed a plan conflict in the layer files when git merges them by line, which it still does where the clone has no merge driver registered or no dr with `merge-model` on the PATH. A file with markers doesn't parse, so the model read without its elements: `project_status` counted none and suggested a relayout. It now reports the files in `model.mergeConflicts` and makes finishing the merge its next step: register the driver (`project_upgrade` with `apply: true`) or put dr 0.22.0 on the PATH, re-merge the files with it (`git checkout -m -- <files>`), decide any entry still between markers, finish the merge, then preview each landed plan (`already-landed`, or `reland: true`). It also says to merge main locally, since GitHub's merge button runs no custom driver. `changeset_commit`, `changeset_commit_preview`, `dr changeset commit` and the viewer's Apply refuse with the same steps while the markers are there. A layer file that doesn't parse for another reason, whose elements were dropped with only a console warning, is now named in `model.unparsedFiles` and in the next step, whatever it is.
- **A reland replaces the plan's earlier landing record (#2240):** `changeset_commit` with `reland: true` wrote a new landing record and left the earlier one (and a `discarded` marker) in `model/landings/`, so the history said the plan landed twice and the stale record was removed by hand. Once the new landing succeeds it now removes the plan's own earlier records, older relands' markers included (a record carrying a `reconciled` stamp stays unless the reland stamped too); a refused reland removes nothing. The result lists the removed records git tracks in `replacedLandings`, and their removal is in `filesToCommit`.
- **`codebase_extract` `reject` with `preview: true` no longer fails with "no undecided card" before a real run (#2322):** with no run's cards in the worktree, a preview of a reject reads the cards the last preview at this commit showed, and records nothing. With neither, the error says to run `codebase_extract` with `since` first.
- **`changeset_commit_preview` names every file a landing writes (#2188):** its `filesToCommit` now agrees with the one `changeset_commit` returns: a layer file in a layer folder the model doesn't have yet, the landing record in `model/landings/` (named by pattern in the preview, `<landing time>-committed-<name>.yaml`, since the landing sets the time), the annotations it lands, the as-built records it marks recorded, as well as the layer files, `relationships.yaml`, the manifest and the changeset's own folder (its `landed/` part records included). A part's preview uses it too. Both lists come from one function, and a test compares them with what git sees changed.
- **A bad part record is a changeset problem, not a warning (#2302):** a `landed/<part id>.yaml` with conflict markers, invalid YAML or no id and change list used to be skipped with a console warning, which brought the changes it names back into the plan to land twice. The plan now fails to load, naming the file and what to do (restore it from git, keeping one copy), so `changeset_list` lists it under `unreadable`, `project_status` says so in `changesets.unreadable` and its next step, and landing it, or asking for it by name, is refused with that error rather than "not found".
- **Identical parts landed on two branches get two names (#2302):** a part's name now also hashes a nonce of its own, so two branches landing exactly the same part of a plan no longer pick the same `<plan>-landed-<hash>` and, after the merge, list two parts under one name. The name is only a label; nothing derives it from the changes.
- **A reconcile stamps a commit the base branch keeps (#2079):** `reconciled.code_commit` was the commit extraction read, often a branch commit or a merge of main into the branch, which a squash merge never puts on main, so the drift check couldn't find it. A landing on a branch now stamps the commit the branch left the base branch at (origin's default branch, else `origin/main`, `origin/master`, `main`, `master`); a commit the base already has is stamped as before. The commit extraction read is kept beside it as `read_commit`, which `project_status` counts drift from and `codebase_extract` matches `since` against, so a fresh reconcile still reads as in step. Drift in CI since such a stamp counts the branch's own commits as well (`docs/CODEBASE.md`, CLAUDE.md "CI behaviour"). `scripts/dr-model-check.mjs` reads old and new stamps alike.
- **A command's own exit code survives a telemetry build (#2310):** with telemetry built in, the CLI exited 0 after any command that didn't throw, overriding a `process.exitCode` the command set, such as the chat permission hook's.
- **`crossing: "include"` says what it adds (#2168):** the part preview (`changeset_commit_preview`) now lists each element `include` lands, with the links that pulled it in (`includedBecause`) and the links of its own that stay staged because the other end is not landing, which is what can make an included element fail validation. Could not be reproduced; the preview is the safe fix.
- **A boolean sent as `"true"`/`"false"` is read as a boolean (#2173):** every tool reads the string for a field that takes a boolean (`changeset_update` `rebaseline: "true"` was refused); a field that takes the string is unchanged.
- **A verification or upgrade record's `base-index.json` stays out of git (#2298):** `codebase_extract` with `since` and `intent` made an as-built changeset even when nothing was staged, and `git add -A` committed it with a 25k-line `base-index.json`. A record never lands, so its folder now carries a `.gitignore` for that file, whichever way it was made (`codebase_extract`, `changeset_create` and `dr changeset create` with waiting cards, an upgrade). Records already tracked in git stay tracked. `metadata.yaml`, `changes.yaml` and `extraction.json` are still committed, and a plan still commits its own base index.
- **An empty plan's `base-index.json` stays out of git until it stages a change (#2314):** a plan made with `changeset_create` that staged nothing still had a 25k-line `base-index.json`, and `git add -A` committed it. The index is still written at create (drift reads it), but the plan's folder now carries a `.gitignore` for it until the first change is staged, which lifts the ignore, so a plan that lands is committed with its base index as before. A record's ignore (#2298) is never lifted.
- **`codebase_extract` reject works without a run in this worktree (#2281):** a card named `file#symbol` is recorded as named; any other name now fails with what to run (`codebase_extract` with `since` here) instead of "no cards recorded".
- **Parts of one plan landed on parallel branches merge cleanly (#2167):** a part is named `<plan>-landed-<hash of its changes>`, not the next free `-landed-N`, so two branches no longer give different parts the same name. Each part's record is a file of its own, `landed/<part id>.yaml` in the plan's folder, holding the sequence and content hash of each change that left the plan and the sequence number the removal took; the plan's `metadata.yaml` (`landed:`, `lastSequence`) and its base (`baseSnapshot`, `base-index.json`) are no longer rewritten by a part landing, so the rest reads the landing as content-free drift unless it overlaps what stays. A landed change that git's union merge of `changes.yaml` brings back is dropped on load. Plans whose parts landed before keep their `landed:` list and `-landed-N` names, which still read.
- **A part lands when the elements it needs are in the base (#2167):** a part no longer takes its plan's `dependsOn`, so a plan whose dependency landed only in parts no longer refuses every part of it (the workaround was clearing `dependsOn`, landing and restoring it). The part is refused only for the link ends and updated or deleted elements that are neither in the base nor in the part, named with the staged plan that adds each; `changeset_commit_preview` answers `needs-elements` for it.
- **The MCP server rereads a cached model when the active plan's `unstaged.yaml` or `landed/` records change:** a pull that brings in only another branch's part record, or an unstage tombstone, now shows in the next read instead of the stale projection.
- **`changeset_show` lists a plan's landed parts (#2167):** `landedParts` names each part's committed changeset, when it landed and its size, where the answer said nothing of them before.

## [0.21.0] - 2026-12-15

Safe upgrades and safe writes: an upgrade no longer blocks a session or lets a checkout build take over the shared DR process, and a landing, an update or a repeat staging keeps another PR's edit and records what changed. `codebase_extract`, `changeset_verify` and `changeset_adopt_source_references` also say more about what they could not confirm. The spec is unchanged (v0.21.0).

**Specification Support:** v0.21.0

### Added

- **`codebase_extract`'s `acceptLinks` items take a `reason` (#2252):** as a decide item's, it says why you accept the links. It is kept on each staged link's origin (`origin.reason` in the changeset), so the record shows the decision was yours and why. `ChangeOrigin` and its API schema also list `suggestedBy`, which was stored but not described.
- **`dr update --add-source-location <file>[:symbol]` (#2022):** repeatable, it adds a source location beside the element's others through the code behind `model_update`'s `addSourceLocation`. `--source-file` still replaces every location, and its help now says so.
- **`model_update` takes `renameId: true` (#2052):** with `name`, it renames the element to the id the new name derives (a long name's hashed id included) in the same call, with its relationships, as `newId` does. It is refused without `name` and beside `newId`; the "id no longer matches the name" warning names it.
- **`changeset_brief` names a source-location change (#2192):** an update that changes an element's source reference lists `source_reference` in `changedFields`, with the location counts before and after and the locations added and removed (`file`, or `file#symbol`); the compact brief carries them as `sourceLocations`.
- **`npm run build:dist` builds `dist/` without the viewer download (#2236):** the sources `tsc` needs, `tsc` and the schema copy, which is all the unit tests import. `npm run build` stops at the viewer download offline or in a sandbox without network, and left a fresh worktree with no `dist/`. `npm run test:unit` now says to run it when `dist/` is missing, and `download-viewer.sh` names it when the download fails. `cli/README.md` Troubleshooting and `CLAUDE.md` describe a fresh worktree's setup, `bun` on the PATH included

### Removed

- **`dr docs generate` and `dr docs validate` (#2120):** both ran `scripts/generate-layer-docs.ts`, which is no longer in the repository, so they always failed. `dr docs` had no other subcommand and goes with them; `dr docs validate` also leaves the chat agent's read-only command list.

### Changed

- **`dr mcp` serves in process when it is not the installed `dr` (#2042):** started from any other binary (`node <checkout>/cli/dist/cli.js mcp`), it serves the tools itself, so they answer with that binary's own code and the session's own environment (Tier 1 credentials included), and its tools register no root in `~/.config/dr/farm.yaml` (a scratch root no longer stays until `dr farm remove`; the viewer tools `review_open` and `viewer_link` register the root they open and start the shared DR process only when this build is not newer than it, see below). Started from the installed `dr`, it bridges to the shared DR process as before. The installed `dr` is the package the `dr` on the PATH resolves to, or the global `node_modules` beside the running node or a PATH folder (npm's Windows prefix, a Unix `lib/node_modules`), through symlinks (so an `npm link` of a checkout is the installed one, and bridges); a binary found in none serves in process (a Volta or pnpm shim is one: `DR_MCP_IN_PROCESS=0` bridges it). `DR_MCP_IN_PROCESS=1` still serves in process whichever binary runs, and `DR_MCP_IN_PROCESS=0` bridges whichever it is. One stderr line says which at startup, with the serving CLI version: `[mcp] serving in process: CLI 0.21.0 (spec 0.21.0) from <folder>, started from a binary other than the installed dr ...`, or `bridging to the shared DR process on port N (pid P), which serves CLI X; ...`. **A DrBot chat started by a DR process that is not the installed `dr` now serves its `dr mcp` in process too**, as its command is that same binary.
- **A checkout build never starts or takes over the shared DR process (#2270):** in an in-process `dr mcp` (started from a binary other than the installed `dr`), `review_open` and `viewer_link` register the root in `~/.config/dr/farm.yaml` and start the shared process only when this build's CLI is not newer than the running shared process, or than the installed `dr` when none runs (with no installed `dr` found, this build is the only one and may). When it is newer, they register and start nothing, and say so: open the viewer from the installed `dr`, or set `DR_MCP_IN_PROCESS=0` to bridge. `restart: true` is refused in process, as it would replace the shared process with this build. A bridged session behaves as before.
- **`project_status` names the spec version it reports (#2143):** `spec.bundledSpec` is the spec version the running CLI bundles, a spec version and never the CLI's own (that is `server.version`), so "0.21.0" beside a 0.20.0 server no longer reads as a stale one. `spec.cli`, which held the same value under a misleading name, stays as a deprecated alias for this release and goes in 0.24.0 (#2256); read `spec.bundledSpec`. The tool description says what each is.
- **One `detail` vocabulary for every tool that takes it (#2148):** `compact` and `full` everywhere, from `detailField` in `mcp/tools/shared.ts`, plus the levels a tool has of its own (`model_list` and `changeset_show` keep `summary`, `changeset_show` keeps `ids`). `model_validate` accepts `compact` (its default, as `summary` was) and still reads `summary` as the same. A refused value names every level the tool takes, and a contract test walks every tool with a `detail` argument.

### Fixed

- **`changeset_commit` with `reland: true` relands an updates-only changeset whose updates are not in the base (#2259):** it answered `already-landed` because it counted an update as in the base whenever the element existed. Each update now compares the fields it changed with their `after` values (several updates to one element compare as one), and an update whose fields differ is listed as missing (`update <id> (description)`), so `landed-not-in-base` offers the reland, alone or as the second of `changesets: [A, B]`. `already-landed` is answered only when every change is in the base, and says what it compared (`compared`, and a sentence in `nothingToDo`). A field edited in the base since the landing also reads as missing; relanding it is refused as a conflict naming the field.
- **Landing an update that clears an element's description clears it (#2259):** the staged `after` leaves the key out, and landing assigned over the element, so the base kept the old description and the changeset read as landed (the reland check now catches it). A landing clears a description the plan cleared, unless the base edited it since (then the three-way merge decides).
- **`changeset_adopt_source_references` lists a reference the code no longer holds instead of copying it (#2275):** an as-built record extracted before the code moved named a symbol in its old file, and adopt copied that beside (or over) the plan's correct reference. A listed reference whose file is gone or no longer holds the symbol is now left in `skipped`, saying which location no longer resolves and, when the plan's own reference resolves, that it does. So is one whose file changed since the as-built record was read (the record's commit against the working tree) when the plan's own reference resolves. Nothing is decided: pass the plan's id in `ids` to copy it anyway, or set the right one with `references` or `model_update`. A symbol is checked as text in the file, so a symbol the code declares another way is listed for you to check, not dropped. `codebase_extract` into a changeset that is landed or kept as a record names a free changeset name to read the code again into, then `changeset_verify` and adopt against it.
- **`changeset_adopt_source_references` with only the plan says where its references stand (#2255):** it answered "Nothing to verify against" for a plan whose updates already carry `sourceFile` and `sourceSymbol`. With no `against`, no `references` and no `ids` it now lists the plan's code-level elements that carry a source reference and those that have none (`unreferenced`), writes nothing, and says what to pass for the rest. `ids` without `against` is still refused, saying why. `plan` is read as `changeset` here and on `changeset_verify`, with an `argumentNotes` line. `changeset_discard` without `confirm` reaches the refusal that names `confirm`, the changeset and what it holds, in place of the schema's "expected boolean, received undefined". A `codebase_extract since` run without `intent` leaves no changeset behind (the cards wait); an empty one comes from `intent` or from `changeset_create`, as asked.
- **`codebase_extract` no longer offers a moved symbol as a new element beside the one the model has (#2260):** `cardinalityConflict` moved to another file; the model's element named it in the old file, and the card for the new one was a suggested add that `decide` staged as a duplicate with its links. A card for a symbol that an element of its type names in a file where the code no longer has it (a candidate delete) is now an `ambiguous` card with `movedFrom` (the element, the old file, the evidence) and a reason that points at `model_update` of that element ("the symbol moved"); it keeps its suggestion, and neither a bulk acceptance of suggestions nor a project rule adds it (a symbol a rule decides becomes that card; a card with no type is never compared by name alone). The element's candidate delete carries `movedTo` (the cards) and `acceptDeletes` with `all` leaves it out, as it does for an element a plan updates. Evidence only: nothing is matched, updated, staged or deleted until you decide.
- **The `project_status` behind-checkout test no longer depends on the test process's age (#2271):** the server's start came from `process.uptime()` and was compared with a `cli/` commit date git records in whole seconds, so a test process under a second old failed. `project_status`'s context takes an injected `startedAt`, and the test pins it. In production a commit made in the second the server started still counts as before it: the date can't say otherwise
- **`codebase_extract` never changes a plan's purpose (#2050):** `changeset: <a plan>` turned the plan into a verification record and dropped what it plans from what can land; the `purposeNote` said so only afterwards. A call that names a changeset that is a plan (or any staged changeset that is not an as-built record) is refused, a preview included, naming what to pass: the plan as `plan` with `since`, and a name that does not exist yet as `changeset` (or none). Refused rather than staged into a record of its own: it is the least surprising, and the agent chooses the as-built name. An empty changeset that says as-built in its name or description, and one a run made, are still extraction's. A run that staged nothing says its next step in `pending`, `message` and `purposeNote`: `codebase_extract` again with `changeset: <the run's name>` and `intent`, or `changeset_create` with that name.
- **`codebase_extract since` says when a local branch is behind its upstream (#2191):** `since: "main"` took the merge base with a `main` not pulled in a while and widened the range to earlier PRs, with nothing in the answer. When `since` names a local branch the upstream (`@{upstream}`, else `origin/<name>`) has moved past, the answer carries `sinceWarning`: the commits behind, the files the range reads, the files it would read from the upstream's merge base, and the `since` to pass. The range asked for is still the one read. A call that names a changeset and a `since` that starts at the same commit as that run's `since` is the same run, not refused as another run's; a refusal for another range names where each starts.
- **`acceptDeletes` names an unknown key and reads JSON text (#2258):** items sent as JSON text (a client without the schema) were refused as "not an item"; they are now read and checked like an object, naming the key (`An acceptDeletes[] item doesn't take 'why'`) and the keys an item takes (`evidence, files, ids, all`), as `acceptLinks` does (#2252).
- **`decide`'s `where.visibility` takes `nested` (#2261):** the cards, groups and `byKind` report a function declared inside another as `visibility: nested`, and a `where` (and a kept rule, and `view`) refused it. It now takes the value as the cards say it, with the others (`[exported, nested]`); `nested: true` still works, and `local` still covers a nested function's own visibility.
- **`project_status` says what answers the session (#2042):** `server.serving` is `{ mode: "in-process" | "central", summary, packageRoot? }`, beside `server.version` and `spec.bundledSpec`: this `dr mcp` serving in process (and why), or the shared DR process the installed `dr` bridges to. The restart advice names the in-process restart whenever the process serves in process, not only under `DR_MCP_IN_PROCESS`.
- **The `dr mcp` handover leaves an attached process alone, backs off, and logs (#2234):** (1) a process started attached (`dr serve --foreground`) or with its own options is never superseded or stopped, in use or idle, as it never stops itself and a newer process taking the record would hide it from `dr serve --status` and `--stop` (its record carries `restartsWhenStale: false`); the notice says so and how to stop it. (2) A handover that fails, or that ends on the same process, is tried again after about a minute instead of never for that installed version; a completed one is never repeated. (3) The installed CLI's version is read at most every 5 seconds, not on every `tools/call`, and the bridge logs once when it can't be read (a read that fails turned the handover off silently). (4) `spawnServeEntry` keeps the child's `error` event: a process that never spawned is reported as "could not be started (spawn ... ENOENT)", in the message and in the serve log, not as "exited with code 1". (5) A failed `terminateSession` on the process a handover leaves is logged.
- **An error prints once in text mode (#2120):** `handleError` printed it and the top-level report printed it again, so `dr show nonexistent.thing.x` and a relationship refused by the catalog showed the error and its suggestions twice. `handleError` now records what it printed for text mode too, as it did for `--json`.
- **`dr list <layer> --type <type>` with no match names the layer's types (#2120):** `--type component` said only "No elements in application layer"; it now says no element has that type and lists the layer's (`applicationcomponent`, ...). With no layer it points at the per-layer form.
- **`dr export --help` lists `mermaid-markdown` (#2120):** the list was written by hand and stopped at `markdown`, and named `jsonschema` where the formats are registered as `json-schema` (`jsonschema` stays as an alias). The help now builds its list, with each format's layers, from the formats the command registers, so it can't drift again. The `model_export` tool takes its formats from the same registry (`cli/src/export/default-exporters.ts`), where it kept a second list.
- **`dr project status` speaks CLI terms on success (#2150):** only a refusal was translated, so a status for a folder with no model told a CLI user to "Pass rootPath ..." and call `project_init`. The prose of a successful `dr project status`, `dr changeset brief` and `dr changeset impact` answer (`model.fix`, `nextStep.summary`, `more`, `note`, ...) now names `--model` and the CLI commands; `tool`, `args` and the MCP tools' answers are unchanged.
- **A target takes one parent, whatever type holds the first (#2047):** `relationship_add` judged a link only by its own catalog entry, so `ux.subview composes ux.actioncomponent` (many-to-many) was staged beside a parent the action already had, while `ux.view composes ux.actioncomponent` (one-to-many) was refused only after. The limit is now the strictest entry for the target type and predicate (`core/cardinality.ts`), and the refusal names the parent the target has and the entry that sets the limit. `model_validate` applies the same rule, so staging and validation agree: **two subviews (or a subview and a view) that compose one action are now cardinality errors in `model_validate`**, where only a view among them was before. `codebase_extract`'s `acceptLinks` has the check too: a link that would be a second parent is not staged, stays a suggestion, and its card carries `conflict` with the parent it has (in the model, the changeset or accepted earlier in the call), for you to decide. Nothing is rejected for it. A second `ux.view` parent was refused in every path tried (a batch, `model_add` relationships, base or staged elements): the gap was the many-to-many entries.
- **An `acceptLinks` item with an unknown key names it (#2252):** an item sent as JSON text (a client that had no schema for the argument) failed as "'[{...}]' is not an item". The text is now read as the items it holds and checked like an object, so the answer names the key (`An acceptLinks[] item doesn't take 'why'`) and lists the keys an item takes; any other string says them too.
- **`dr relationship add` stages the path ids of its ends (#2045):** given UUIDs, it recorded the staged relationship against the UUIDs, so the changeset named the element two ways. Each end is resolved to its path id before staging; the duplicate check already read them as one.
- **Deleting an element the changeset itself adds unstages the add (#2046):** `dr delete` and `model_delete` kept the staged add and staged a delete over it, with a removal for each of its relationships. They now unstage the add and the relationship adds naming it, in one write, and the result says `unstagedAdd`; an element of the base model still gets a staged delete. Both go through `MutationHandler.executeDelete`.
- **`changeset_verify` says when the as-built record is behind the branch (#2090):** a record read at another commit than the branch's HEAD, or from another merge base than `since` resolves to now (a review fix committed, a rebase over a newer main), gets a first note naming both commits and saying to run `codebase_extract` again. `changeset_commit` and its preview carry the same as a warning for a plan with a verification record, and `changeset_list` marks such a staged record `stale: true`. They only say it: verify, the landing and the list go on, and whether to extract again is the agent's call. The record and its committed summary now keep the merge base of the run (`base`); one made before has none, and is compared on its commit.
- **`descriptionOnly` finds a method whose parameter list runs past its first line (#2149):** `changeset_verify` said a symbol "is not declared there" for `async create(` with its parameters on the next lines. The check and the unverifiable classification each had a declaration pattern of their own; both now call one detector (`core/symbol-declaration.ts`) that reads a parameter list over several lines.
- **A `model_add` batch links its relationships only to the elements it named (#2048, #2081):** an element the batch sends again with another description, attributes or source reference than the one in the model is refused, and a relationship naming its id (or its name) is now reported ("which this call sent with another description and did not add") instead of linking to the element already there. A name too long for an id gets a shortened, hashed id, and a relationship in the same batch that names the untruncated id the name derives now links to it, with a `readAs` note, instead of coming back "not found".
- **Upgrading the CLI no longer blocks a session (#2181):** a DR process older than the installed CLI refused every write, and the only remedy it named, `dr serve --stop`, stops the process every session shares. Now `changeset_commit_preview` is never refused for it (it writes nothing; only the landing is guarded, a part's preview included). The next tool call of a `dr mcp` session after an upgrade is handed to a process on the installed CLI: `ensureCentralServer` starts one beside the older process when something is connected to it (`DR_SERVE_SUPERSEDES`), the new process takes the farm's record, and the old one keeps serving its open viewer tabs until they close, so two processes may run for a while. Until a session is handed over, a refused write names the installed CLI's command that finishes it (`dr add`, `dr update`, `dr delete`, `dr relationship add`, `dr changeset create`, `dr changeset apply`), then the restart. Sessions started before this release run their old bridge, which does not hand over: reconnect them once.
- **`model_validate` no longer adds a `specReference` note to every fresh checkout (#2143):** a clone or worktree has no `.dr/spec` until `dr upgrade` installs it, and validation never reads it, so the note said nothing the caller could use. It is there only when `.dr/spec` is behind the model's spec, in `model_validate` and `dr validate`. `model_validate` also accepts `detail: "compact"` (#2148), which it refused.
- **A fresh worktree says what `npm run test:fs-compatibility` needs (#2153):** the scripts stop with "run `npm ci` in cli-validation/test-suite" when that folder's `node_modules` is missing, instead of failing on an unresolved `yaml`. The `dr-architect` agent can preview a landing with `changeset_commit_preview` (#2162).
- **A landed update bumps the element's `metadata.updated_at` and `version` (#2136):** the landing set neither, so every element read `version: 1` after any number of updates. It now takes the base element's metadata, sets `updated_at` to the landing time and adds one to `version`.
- **A repeat update to one base element is one staged update (#2053):** `changeset_show` counted each `model_update` and `changeset_brief` counted the element once. The second update is folded into the first (`foldedIntoUpdate: true` in the result; the staged update keeps the base element as its `before`), as an update to an added element already was. `changeset_show`'s `totals` gain `updatedElements` for a changeset staged before this.
- **A direct base update records what changed too (#2238):** with no changeset active, `model_update`, `dr update` and `gap_accept` wrote the element without touching `metadata.updated_at` or `version`. They now stamp both, through the helper the landing uses (`stampUpdatedMetadata`), when the update changed something; an update that changed nothing leaves the metadata alone.
- **A repeat update staged outside `MutationHandler` is one staged update (#2238):** farm sync, upgrade fills, `workflow_step_insert`, `changeset_merge` and `codebase_extract` stage through `StagingAreaManager.stage`/`stageMany` or the storage's `addChanges`, so a second update of an element stacked and `changeset_show` counted it twice where `changeset_brief` counted it once. The fold is now in the staged-changeset storage's write, so every caller gets it, within one batch as well as across calls: the first update's `before` stays, the later one's changed fields join its `after`, and the sequence number is kept.
- **`codebase_extract`'s decide records only what the range changed (#2183):** in a since run every `none` item sent in the call is scoped to the cards the range changed and counts the rest in `untouched`, as `files` items already were. A `none` item naming only a label or a visibility used to record every matching symbol in the codebase. A sweep over the whole codebase now comes from the rules file only (`keep: true`, or a rule written by hand).
- **A decide item says when it matched only untouched symbols (#2097):** the item's status is `matched-untouched` (it stages and records nothing), not `applied`. A `keep: true` item is written to the rules file from its `where` whatever it matched, as it is a rule: one that matched nothing is saved, and its answer says what it matched.
- **A card with no visibility can be addressed (#2182):** `where.visibility` takes `none` in a decide item, in the rules file and in a view, and the groups and kinds list such cards as `none`, where they listed `-`. `RULE_LABELS` is derived from the labels cards carry (the card labels, the labels a card reads fields for, test cases and suites, decision records), so a new label can't be refused as a typo again.
- **A suggested card shows the attributes accepting it would record (#2108):** a test case's card says it suggests `testing.testcasesketch` with `status: "automated"`, a default and not read from the code, so the agent accepts it or decides with its own `attributes` (a bulk decide takes `attributes: {status}`). Nothing is staged until it decides.
- **A landing keeps another PR's newer edit to the same element (#2072):** a plan staged before the base edited an element copied its whole staged snapshot over the base's element, deleting the edit. A landing now merges only the fields the plan changed (its `before` to its `after`) onto the base's element, and refuses, before writing anything, only when both sides changed the same field to different values, naming the element and the fields. This reverses #1200's "drift never refuses a commit" for this one case: `blocksCommit` is true for it, `project_status` reads `landing: refused-on-conflict`, the REST commit answers 409, and `--force` does not land it. A field is each top-level key of the element (name, description, source reference, accepted gaps, references, relationships) and each key of `attributes` on its own; a value below that, a source reference's locations included, is one field. The brief, the commit preview and the landing result say which fields land from the plan and which stay the base's (`merge` on each overlap, `merged` in the result), and a clean merge no longer needs `--force` on an unattended `dr changeset commit`. An update that recorded no `before` still lands whole.

## [0.20.0] - 2026-12-14

This release fixes what agents reported from CLI 0.17.0 to 0.19.0 while using DR on its own repository. Sessions that only have the CLI get `dr project status`, `dr changeset brief` and `dr changeset impact`. The dr MCP tools read the usual alternative argument names and say what a call did or why it was refused. `codebase_extract` and `codebase_verify` stop suggesting links and operations the code does not have, and changeset files are written atomically. The plugin drops its retired pre-MCP commands.

**Specification Support:** v0.21.0
**Bundled viewer:** v0.24.0

### Added

- **`dr project status`, `dr changeset brief` and `dr changeset impact` (#2016, #2036, #2121, #2125):** the CLI faces of `project_status`, `changeset_brief` and `changeset_impact`, for a session without the dr MCP tools. They run the tools' own handlers and print the tool's JSON; options are checked against the tools' input schemas (`--task`, `--list`, `--limit`, `--offset`, `--sections`, `--layers`, `--from`, `--depth` and the rest), and a refusal exits 1, as JSON with `--json`. `project_status`'s `nextStep.cli` names the CLI command for each MCP tool the step names, or says no command does it (`codebase_extract`). A test fails when a tool has no entry or an entry names a command the CLI lacks.
- **The dr MCP tools read the common alternative names for an argument (#1973, #2032):** `name` or `changesetId` for `changeset`; `path` for `id` on `model_update`, `model_show`, `model_trace` and `model_delete`; `ids` for `elementId` on `changeset_unstage`; `type` for `otherType` on `gap_accept` and `gap_reopen`; `changes` for `updates`, `purpose` for `intent`, `from` for `against`. `argumentNotes` in the result says which name was read. `tools/list` and every existing call are unchanged; a call that sends both a synonym and its canonical argument is still refused.
- **`model_validate` takes `ids` and `changeset` (#2020):** they keep only the errors, warnings and orphans about the elements you check (a changeset's adds and updates, as it leaves the model). The whole view is still checked; `valid`, the counts and `narrowedTo` are of the elements asked for. An id the model lacks is refused with a close one named.
- **`model_update` takes `sourceFile` and `sourceSymbol` with `addSourceLocation` (#1939):** set the primary location and change the locations beside it in one call.
- **`project_status` pages the checkouts of a root with no model (#1980, #1996):** `model.fix` names the nearest three once, and `list: "checkouts"` pages every registered checkout under the root, nearest the working directory first.
- **`project_status` says which CLI answered, and how a checkout's build differs (#2099, #1998):** when the root is the dr repository and its `cli/package.json` is older or newer than the server's, `server.note` names the version that answered; a checkout ahead of the server also gets the steps to install its build. `checkout.label` names a checkout by its real branch.
- **classify-eval, maintainer tooling beside the product (#1593, #1900, #1901, #1902, #2002, #2003, #2004, #2010, #2080):** `cli/scripts/classify-eval` runs an extraction experiment from a CLI checkout (`experiment.ts`), builds a held-out corpus's model with that checkout's `dr` and an agent (`build-model.ts`), judges the model's completeness against per-corpus question suites (`judge.ts`), compares an experiment with the baseline of its arm without spending anything (`compare-experiment.ts`), and reports two arms against each other (`arms-report.ts`). Experiments are recorded in a committed registry that refuses a repeat run and is safe for concurrent writers. The measures and corpora are in `docs/analyzers/EXTRACTION_EVALUATION.md`, with today's extraction cascade recorded as the baseline. Claude Haiku 5.5 with and without the suggestions came out level overall (type 64.3% with, 66.3% without, p 0.163): the rules win on the cards they decide, and the kind note costs accuracy where it is the only suggestion. See the classify-eval README.

### Changed

- **The dr plugin for Claude Code drops its pre-MCP commands (#2092):** `integrations/claude_code/commands/` holds only `/dr-plan`, `/dr-extract` and `/dr-verify`. dr-design, dr-analyzer, dr-changeset, dr-info, dr-init, dr-model, dr-relate and dr-validate are retired, so `dr claude install` no longer copies them and upgrading a project's `.claude/` removes the copies an older dr installed. `dr_changeset_reviewer` becomes a shared skill (Claude Code and Copilot copies are the same text) that reviews with `changeset_brief`, `changeset_impact` and `changeset_overlaps`; `dr_codebase_memory` leads with the codebase tools. `dr validate`, the audit report and `dr claude install` point at the three remaining commands.
- **A session without the dr tools is told what to do, first (#2016):** `/dr-plan`, `/dr-extract`, `/dr-verify` and the `dr_change_planning`, `dr_extract`, `dr_verify` and `dr_changeset_reviewer` skills open with it: look for `mcp__plugin_dr_dr__*`, load deferred tools with ToolSearch, and with none say the `dr` plugin is not installed and a new session is needed. `MCP_SERVER.md` has the same checklist.
- **Route cards say how the code graph reaches each route (#2062):** a Route card carries `reach`: the edges into the route by type (`HANDLES`, `HTTP_CALLS`, `CALLS`), with the first symbols and files and whether they are tests. A route that only `HTTP_CALLS` reach no longer carries the `api.operation` suggestion, and `routeCandidates` also lists method-pattern registrations such as Go 1.22's `mux.HandleFunc("POST /v1/users", ...)`.
- **`codebase_extract` holds a decide that covers cards you were not shown (#1941, #1977, #1994):** a `where` item that reaches cards your last answer did not list applies nothing; the answer says `held`, with each item's count and symbols, and the same call with `confirm: true` applies it. A typed item whose cards a `none` item of the same call takes is held the same way. The held answer lists what the call already recorded; `where.label` takes `Variable` and `Channel`; `reject` with `files` and `except` protects every element staged on the extraction or the active plan; `where.name` is the rule's name, and the answer says so.
- **`codebase_extract` says what happened (#2028, #1940, #1991, #1992, #2067, #2066):** each rule and decide result says `saved` (`rules-file`, `this-run` or `would-save`); a `detect_changes` failure is `detectChangesFallback` at the top of a `since` answer; `suggested.updates` is always present; `acceptDeletes` takes an item, `"all"`, an evidence kind or a list; `view` takes `limit`, `pageSize` and `page`; and a decide with no `since` while a `since` run's extraction is active is refused, naming the call. The cards you were shown survive a commit that leaves their files alone.

### Fixed

- **Changeset files are written atomically (#2132, #2141):** `metadata.yaml`, `changes.yaml`, `unstaged.yaml`, `review.yaml`, `extraction.json`, the cards record, the active-changeset marker, the landed note, the last-writer record and the base index were rewritten in place, so a reader holding no lock could read one half-written (`metadata.yaml is not valid YAML`, or a marker read as empty). They are written to a temp file and renamed over the target, and the temp name carries the process and call, so two concurrent writes of one path no longer clobber each other. This was the `staging-area-landing-serializes-writes` flake under the `--concurrent` unit block.
- **A refusal from the CLI faces speaks CLI (#2123, #2134):** `dr changeset brief`, `impact` and `dr project status` print no `[mcp] tool error:` line, name the command in their suggestions (`Use "dr changeset list"`, `--model`, `dr init`), and say so when no command does what a tool does. MCP answers are unchanged. `tests/unit/commands/` now runs under `npm run test` and `test:unit`.
- **The `dr-architect` agent has the code checks wherever it runs (#1990, #2029, #2038):** its source in `integrations/claude_code/agents/` now lists `codebase_index`, `codebase_extract`, `codebase_verify` and `codebase_tests`, the plugin copy is a rename of it, and a test fails when the two lists differ. It re-indexes when the index is missing or stale and reports a missing code-check tool as an incomplete check. DrBot never has them.
- **A worktree session is no longer told to switch to the main checkout (#1998):** when the server started in a project's main worktree and the session is rooted in a linked one, the answer says in one line which worktree answered.
- **The code-graph reads survive a reindex between pages (#2111, #2124):** when codebase-memory-mcp reindexed while a paged `query_graph`, `trace_path` or `detect_changes` read was between pages, CBM answered `stale_cursor` and `codebase_extract` failed with a `system` error. The read now starts over from its first page, up to three times, so its rows come from one index and none are counted twice.
- **`codebase_extract` and `changeset_verify` stop suggesting what the code does not have (#2019, #2031, #2110, #2076, #2077):** a call to code no element names is no longer rolled up to an element that only shares its file (`unchanged.unmodelledCalls` lists it, and a link's evidence lists `rolledUpEnds`); a route that only `HTTP_CALLS` reach is not counted as served, in `codebase_verify` and endpoint discovery too; `changeset_verify` lists a planned `realizes` or `serves` between two built elements as unverifiable when no call links them, and `HANDLES` and `INFRA_MAPS` no longer count as able to link any two types the catalog allows; `model_add` on an element the active plan already stages gives the `model_update` or `changeset_unstage` call to make.
- **`changeset_verify` for a change the code graph can't read (#1965, #2035):** the "Nothing to verify against" refusal offers `against: {code: true}`, which lists each element it can't look up with the files to read and `noSourceFile`; `changeset_adopt_source_references` with `references` sets source references without an as-built changeset. `/dr-plan` and `dr_change_planning` describe the path for Ansible, workflow and other configuration files. A top-level `code`, `base` or `extracted` is refused with the `against` form to use, and `dr changeset verify --base` on a landed changeset warns first that it compares the plan with itself.
- **`changeset_brief` no longer lists an element as unconnected once its connections are accepted gaps (#1933):** an added element whose expected connections are all accepted with `gap_accept` leaves `unconnected`; its accepted gaps stay under `acceptedGaps`, marked `answersUnconnected`. A flagged gap does not answer it.
- **A failed `--json` command always prints an error object on stdout (#2015):** a command that threw without calling `handleError` exited 1 and printed nothing. `dr analyzer status --json` with no analyzer selected answers its state (`{selected: null, installed, found, nextStep}`, exit 0) instead of failing.
- **The analyzer install is one command, with the minimum version (#2014, #2037):** every message that asks for it says `npm install -g codebase-memory-mcp` (0.13.0 or later), from `analyzers/install-guide.ts`. `/dr-plan` and `dr_change_planning` say a plan made with no code index was checked against nothing.
- **`check-setup` names a missing repo-root install (#1987):** `npm run test`, `test:unit` and `test:integration` stop with one line naming `npm ci` at the repo root, not unrelated build-spec test failures.
- **`model_search` reads a folder or a glob in `sourceFile`, and folds separators in the query (#2017, #1988, #2034):** `sourceFile` takes a file, a folder or a glob, as `changeset_show` and `codebase_extract`'s `files` do, and `dr search --source-file` the same. `_`, `-` and spaces match one another, an exact id or name ranks first, and test sketches rank after the elements they test.
- **`model_update` and `model_add` say where a field belongs and what a type requires (#1942, #1935):** `properties` on `model_update` is refused with the top-level arguments and `attributes`/`attributePatch` named; an update of an element whose `model_add` was refused says it was never staged and lists the required attributes; `model_add`'s description says most types require attributes and that `spec_type` lists them.
- **A `null` argument is absent (#1968):** a top-level `null`, and a `null` on a key of an item in a list, is dropped before the call is validated; a `null` inside `attributes` or `attributePatch` is still a value that removes the key.
- **`codebase_verify` offers a ready `model_delete` (#1979), and data-store says why a collection wasn't checked (#2023):** each page of `in_model_only` carries a call with the page's full ids; a collection with no `CREATE TABLE` in the `.sql` files read is listed with that reason and what would make it checkable.
- **The contributor and reference docs match the code (#2117):** `spec/README.md`, `cli/README.md`, `CONTRIBUTING.md` and `RELEASE_PROCESS.md` no longer describe a 0.8.3 spec, commands that fail against the CLI, or files and scripts that are gone.

## [0.19.0] - 2026-12-13

This release is the dogfood-fixes release: a new worktree indexes its code by itself, `codebase_extract` over a long range is resumable and lists the APIs a codebase calls, `codebase_verify` lists the API clients the model leaves unlinked, `project_status` makes a missing index or large drift the next step, `GET /api/model` carries accepted gaps, the c4-dynamic mapping draws calls to external systems, changeset files survive git merges, and the telemetry config test no longer flakes. It bundles viewer 0.24.0, which flags accepted gaps in the Model inspector.

**Specification Support:** v0.21.0
**Bundled viewer:** v0.24.0

### Added

- **A new worktree indexes its code by itself (#1982, #1978):** the first MCP tool call in a checkout that has a DR model but no code index starts the background `codebase_index` job without waiting for it (an index builds in about 11 s), so extraction and verification work in a fresh `git worktree`. One job per checkout however many calls or sessions arrive together; a failure to start (no analyzer installed, no git commit) is logged and recorded as a failed job, which `project_status` shows under `indexing`, and is not retried on every call. `DR_AUTO_INDEX=0` turns it off. A stale index is left to `codebase_index`.
- **`codebase_extract` with `since` over a long range is resumable (#1976):** the analyzer's `detect_changes`, the slowest read of a long range (45-55 s over 455 commits), now runs as a background job. Its result is cached on disk under (merge base, head, index version), so a narrowed re-run, a retry or the next call of the range reads it for free (`scope.changedSymbols.cached`). A call that has waited its share of the budget returns `resumable: true` with the job, nothing staged, and `interpret` saying the next calls: `codebase_extract` with `status: true` and `wait: 30` until `job.state` is done, then the same call again. `status` and `wait` are new arguments; a failed job shows its error and the run reads the changed lines instead, as before. The old behaviour of reading the changed lines when `detect_changes` is slow is gone: the call waits on the job instead.
- **The agent checks the APIs the code calls, and `codebase_verify` lists what the model leaves unlinked (#1946, #1944):** the `dr_extract` skill and `codebase_extract`'s description tell the agent to confirm every `apiClientCandidates` card against the code, link the client to the operations it calls and to an external application component, answer an `ask` from the code or the user (never guess the system's name), and link the flow steps that use them. `codebase_verify` now returns `consumedApis` when the code calls an API the model leaves unlinked: an `unmodelled-client`, an `unlinked-client` (an element sourced to the client with no `api.operation` or external component linked), or an `unreached-operation` of an API description the code holds. They are leads for the agent, not drift; the `dr_verify` skill says how to read them.
- **`codebase_extract` lists the APIs a codebase calls (#1945, #1944):** a run now lists `apiClientCandidates`: a generated client (a file whose head names its generator) linked to the OpenAPI, Swagger or AsyncAPI document its generator's config or a package script names (or the only one in the codebase), with the operations that document lists; an API description with no client; a URL the code calls, grouped by host; and a base URL read from the environment. Each says what it is based on, suggests an external application component, and carries `check` lines. Where the target is a variable, or no description can be chosen, it carries an `ask`: the system behind it can't be named from the code, so the agent answers it. They are evidence for the agent, never staged and never drift. The viewer's generated client now comes back linked to `docs/api-spec.yaml` and its 32 operations.

### Fixed

- **`project_status` makes a missing or stale code index the next step for every task, and large drift gates a plan or a review (#1981, part of #1978):** with `task: "plan"` or `"review"` an absent or stale index and 94-files-changed drift were only said in `nextStep.info`, so sessions read them and carried on, and extraction and verification never ran. Now an absent or stale index is `nextStep` (`codebase_index`) whatever the task, and drift of 10 or more referenced files or 25 or more code commits (`LARGE_DRIFT`, one constant) makes the step the reconcile (`codebase_extract` with `since`), with `gating: true` (new, optional) and a review's own step as `then`. Small drift stays in `info` for a plan or a review. An active changeset stays the step, with an absent index said beside it in `also`, as a stale one already was.
- **`GET /api/model` carries each element's accepted gaps (#1959):** the server left `accepted_gaps` off the nodes it serialized (`serializeModel` and `GraphNodeSchema`), so the viewer's Model inspector had nothing to flag. A node whose element holds well-formed accepted gaps now carries them (direction, predicate, other end's spec node, reason, who and when, changeset and `disposition`, so a `flagged` gap reads as a red flag); an element with none carries no field. `docs/api-spec.yaml` is regenerated.
- **The c4-dynamic mapping draws calls to external systems and keeps unowned services inside the caller (#1943):** a sequence rule's `participants` takes a list of kinds (the shipped mapping reads `container` and `external-system`), so an interaction can end at an external system and the lift stops there; a component an external component composes, and a service it realizes, sit inside that external system. A new sequence-rule option `unowned: "caller"` reads a service that only a stand-in container holds (no component realizes it, so nothing says which container it belongs to) as inside the container that calls it: counted, not drawn, with no Unassigned container in the scenario. A person opening a view no UX application holds still gets the stand-in. The spec-mapping JSON schema and the conformance check accept both. A model no longer needs a wrapper component to keep client hooks from reading as calls to an Unassigned container.
- **The changeset tools' errors name the argument and what it takes (#1928):** `changeset_verify` and `changeset_adopt_source_references` without `against` (or with one of the wrong type) now say `'against' is required` or `is not one of its forms` and list the shapes (the as-built changeset's name, `{changeset}`, `{base}`, `{code}`), where they said `Invalid input` at `against`. A misnamed argument the tools know a better name for says which: `from` for `against`, `purpose` for `changeset_create`'s `intent`, `changes` for `model_update`'s `updates`. The server instructions name `against` for the verify step.
- **A changeset that doesn't exist is refused before the model loads (#1743):** `changeset_brief`, `changeset_impact`, `changeset_show`, `changeset_activate`, `changeset_update`, `changeset_unstage`, `changeset_discard`, `changeset_overlaps`, `changeset_verify`, `changeset_adopt_source_references` and `changeset_commit` look a named changeset up in the changeset folder first, so a wrong name answers in milliseconds, not after the seconds a big model takes to load.
- **Branches that each unstage from one plan changeset merge in git without corrupting it (#1929):** three PRs that unstaged their pages from one plan left duplicate keys (`sequenceNumber`, `timestamp`, `elementId`) in `changes.yaml` and `unstaged.yaml`, and `changeset_show` failed on the plan. `changes.yaml` and `unstaged.yaml` now hold one entry per line (a `- {...}` flow mapping), where an entry was twenty lines of block YAML that git's union merge kept in part beside another branch's removal of a neighbouring entry; files written in block style still load and are rewritten in the new layout on the next write. Union merge still brings back an entry that one branch unstaged, so a load now drops a change whose tombstone in `unstaged.yaml` says it was unstaged, and keeps one of two identical tombstones. A changeset file that is not valid YAML is named in the error (it said `metadata.yaml` for a bad `changes.yaml`), with a hint that duplicate keys come from a git merge, and `changeset_list` lists a changeset it cannot read under `unreadable`, with the error, instead of leaving it out. The `project_status` part of #1929 shipped in #1955.
- **A session whose root holds no model gets a short answer that leads with the fix (#1925, #1929):** the no-model refusal now starts with "Pass rootPath with the checkout you are working in", then names the root, where it came from and at most three checkouts, the ones containing the session's working directory first (it named five, in registry order, and the suggestions listed every one). `project_status` no longer makes `project_init` the next step when checkouts with a model are registered under the root, and its `nextStep` is a few hundred bytes instead of about 20 KB. A client root with no model that contains the checkout the session's working directory is in (a workspace folder above a worktree) now resolves to that checkout instead of failing.

## [0.18.0] - 2026-12-10

This release is the dogfood-fixes release: `dr serve` no longer stalls for about 90 seconds on a layer report, `codebase_extract` follows the agent's decisions more closely (an explicit decision beats a kept `none` rule, `name` is honoured, a `view` indexes first, helpers and tests are grouped under their element), the MCP session picks the checkout the client is working in, `project_upgrade` and `dr validate` say and warn the same things, the Context Studio export carries bundle v3's class and attribute keys, and the cbm analyzer's minimum is 0.13.0, which resolves calls through injected ports. It bundles viewer 0.23.0, which adds the Trace and Coverage views.

**Specification Support:** v0.21.0
**Bundled viewer:** v0.23.0

### Changed

- **The cbm analyzer's minimum version is 0.13.0 (#1618):** codebase-memory-mcp 0.12.1 recorded no `CALLS` edge for a call through a constructor-injected port attribute typed only by a `TYPE_CHECKING` import (`self._scope.atomic()` with `transaction_scope: TransactionScope | None`), so extraction had nothing to suggest a `depends-on` link from. 0.13.0 records it (checked on a fixture, with and without `| None`, and on context-studio's `BundleImportService`). `known_minimum_version` in `spec/analyzers/cbm/analyzer.json`, the README and quick-start install lines, `Dockerfile.agent` and the release workflow's test install move to 0.13.0; the mapping itself is unchanged, and a new test covers the edge's path to the suggestion. An index built by 0.12.1 is stale and is rebuilt.
- **The spec export writes Context Studio bundle v3's class definition and attribute schema keys (#1875):** `spec-to-bundle.ts export` writes a node type's `x-dr-standard`, `x-dr-evidence` and `x-dr-distinguish` as its class's `standard_reference`, `evidence_signals` and `distinguish_from` (`[{class, when}]`), and an attribute's remaining JSON Schema (items, minimum, format and the like) as `schema`, the optional keys context-studio#2030 added without a version bump. `check` compares them in the round trip, and the export no longer lists them as not carried.

### Fixed

- **`codebase_extract` `decide`: an explicit typed decision beats a kept `none` rule (#1896):** a typed item with `where.files` (or `file`), and an item on one `card`, now win over a `none` rule kept in `extraction-rules.yaml` for the cards they name (the agent's decision beats a suggestion kept as a rule), and the item's result lists the cards it took from the rule. A broad `where` with no files, and a `none` item of the same call, still go first.
- **`decide` honours `name` on a card item (#1867):** it is the staged element's name (its id is that name kebab-cased), and it is matched to a planned element of that name; `as: none` with a `name` is refused. On a `where` item `name` stays the rule's name. The view part of #1867 is not in this entry.
- **`decide` by card stages an `ambiguous` card as its own element (#1877):** a card whose name matches an element another symbol took (or a test whose title matches a test sketch) answered `no-match` when decided by its card id while still listed undecided; the card item is now the "separate element" the card offers. A `no-match` for a card that is still listed says why.
- **`as: "suggestion"` takes `attributes` (#1870):** they go with each covered card's suggested type (a `none` suggestion has none). The refusal for `as: none` says a card decided as not an element has no type for them.
- **A `files` reject leaves what the extraction already staged (#1861):** a card decided and staged is not undecided, so `reject: [{files}]` no longer unstages it; the item counts it (`staged`) and says to reject its element id to unstage one. The documented #1589 behaviour (a folder rejected in one step unstages what it staged) is gone.
- **`codebase_extract` with `decide` and no `changeset` uses the active as-built changeset (#1907):** an active changeset that holds an extraction with the call's `since`, or is empty and says as-built in its name or description, takes the decisions instead of a second `extract-<base>..<head>` that left it orphaned; `changesetChosen` says which. `acceptLinks` takes an item, a list or a string (`"all"` or a `source::predicate::target` key), and `changeset_verify`'s and `changeset_adopt_source_references`'s `against` take the as-built changeset's name as a string.
- **The client's roots win over the bridge's working directory, with a one-line statement instead of a warning (#1918, remainder of #1868):** when the roots are in a worktree and the bridge started in the main checkout (or the reverse) and a call passes no `rootPath`, the call uses the roots' checkout and the result carries `note`: which checkout it used and that `rootPath` chooses another. Roots in two different checkouts are a real conflict: the result warns and asks for an explicit `rootPath`. A pinned `DR_MCP_ROOT_PATH` that is not the working directory's checkout still warns.
- **`dr validate` no longer warns "no source reference" on motivation, business and product elements (#1919, remainder of #1880):** it uses the shared warning helper `model_validate`, the viewer's model view and `project_upgrade` use, so every door reports the same count. With `--strict`, those elements are asked for the document that states them instead, as in `model_validate`.
- **`codebase_verify` no longer overruns the tool-output limit with a `limit` (#1895):** `limit` was entries per list, and with four layers of lists a `limit` of 40 still made a result of hundreds of KB. It is now a ceiling: the page is lowered to what fits about 40 KB (`limitReduced` says so, `page.nextOffset` pages the rest). `summary: true` returns only each layer's status, coverage, counts and `page.totals`, so a large model is read summary first, then one layer at a time.
- **The 0.16.0 interface migration keeps an explicit `protocol: HTTP` (#1888):** it read MCP, GraphQL or gRPC from the name or description of an HTTP interface, so an endpoint described as one that "calls the MCP tools" became `protocol: MCP`. The words are read now only where the value is REST or HTTPS, which the migration rewrites anyway.
- **`project_upgrade` says what applying writes besides the manifest (#1881):** a `manifest-only` preview told the agent that nothing changes but `spec_version` while the upgrade also rewrote `relationships.yaml` and deleted the generated README and layer reports. The note it relays and `next` now list those files (`migration.alsoWrites`).
- **`project_upgrade`'s validation no longer warns "no source reference" on motivation, business and product elements (#1880):** it asks them for none, as `model_validate` does (#1215). `dr validate` is unchanged: whether it should exempt those layers too is a decision for the maintainer.
- **A call with no model at the session root names at most five checkouts, and only ones with a model (#1906):** `project_status` and every tool's "No DR model" refusal listed every registered checkout under the root, hundreds when a session starts in a workspace folder. It names the first five that hold `documentation-robotics/model/manifest.yaml` and counts the rest, with the fix: pass `rootPath`.
- **An explicit `rootPath` no longer warns to pass another checkout (#1868):** a call that names its checkout was told the session's working directory (often the main checkout) was the one to use, which pointed away from a worktree passed on purpose. The warning remains for a call that names no `rootPath` and reads a checkout other than the working directory's. A session whose client roots resolve to a worktree while the bridge started in the main checkout still gets it; which of the two wins is not decided.
- **The change-planning skill and `model_search` text name what a first call needs (#1909):** the skill already named `changeset` for `changeset_commit_preview`; it and the tool's description now say `model_search`'s `fields` accepts only `id`, `name`, `description` and `attributes`; elements tied to a file are found with `sourceFile`, and source symbols are not searchable.
- **`codebase_extract` `view` on a stale index indexes first and re-runs (#1867, #1879):** PR #1916 only made the refusal say that a `view` never indexes. Now a `view` (page 1) on a missing or stale index indexes first and re-runs, as a plain run does, then answers with that run's cards (`index.indexedFirst` says so), so cards are never read at an older commit; on a fresh index it reads the last run's record as before. A later `page`, a `list`, a `preview` and a reject-only call stay read-only and are refused on a stale index, now saying that a view or a run indexes first. The refusal message, the `view` and `autoIndex` descriptions and the docs say so. Indexing every stale `view` may be reconsidered if indexing gets more expensive.
- **`codebase_extract` with `since` folds helpers and tests of modelled elements into one card per element (#1910):** extraction since the base branch listed a card for every private helper/method and every test function of an element the model already holds (20+ on one PR), each of which the agent had to read to find nothing new. They are now one card per element, "N helpers/tests of X changed" (`kind: "group"`), whose `members` are the full cards with their evidence. Private members go under the element of their class (or the element whose source symbol encloses them, or the only element sourced to their file) and tests under the only element sourced to the file their test file is named after; a symbol that fits no element, or more than one, keeps its own card. Grouping only collapses reading: every symbol can still be opened, decided or rejected by its own cardId, and nothing is hidden or decided for the agent. The answer says so under `undecided.helperGroups`.
- **`codebase_extract` with `since` asks `detect_changes` for the merge base git resolved in the checkout the call names (#1890):** it passed `origin/main` itself, which the analyzer resolved in its own directory; with `rootPath` at a git worktree that could fail ("base_branch ... or HEAD is not a commit") and fall back to git hunks. It passes the commit id now. The failure could not be reproduced here, so this removes the ref lookup from the analyzer's side rather than a confirmed cause.
- **`changeset_create` no longer warns that two verification records are the same plan (#1869):** verification and upgrade records are skipped when it looks for similar plans in other checkouts, so the shared `extract-<base>..` name prefix no longer matches.
- **The similar-plan warning says how old each plan is and how to clear it (#1908):** it now names when the plan was staged and that a finished build's leftover is cleared with `changeset_discard` in that checkout or by removing its worktree. Checkouts whose worktree is gone were already skipped; skipping those whose branch merged is left out, as it is a choice about which plans count.
- **A layer report no longer takes about 90 seconds and blocks `dr serve` (viewer #715):** the cycle search behind `circularDependencies` backtracked its visited set to list every path, which is exponential in a model with many cross-layer links (about 88s on a 285-element model, the server answering nothing else meanwhile). It is a single depth-first pass now (12 ms on the same model, same six cycles) and reports one cycle per back edge, not every elementary cycle.

## [0.17.0] - 2026-12-09

This release serves a layer's report as structured data for the viewer, reads a UX application's views and components into their `c4` container, fixes the Context Studio mapping import and export, and makes a stale shared `dr` process refuse at the first staging call. It bundles specification 0.21.0, which adds `technology.artifact` `realizes` `ux.uxapplication`; nothing in 0.20.0 models changes, so `dr upgrade` only stamps the version. The bundled viewer moves to 0.22.0.

**Specification Support:** v0.21.0
**Bundled viewer:** v0.22.0

### Added

- **`GET /api/layers/{layerName}/report` serves a layer's report as structured data (#1853):** the layer's statistics and upstream and downstream layers, its relationships classified (category, directionality, ArchiMate alignment, spec compliance), the cycles through it, quality figures (documentation coverage, orphaned elements, spec and ArchiMate compliance) and, for the data-model layer, its entity notes. Counts are true totals; the relationship and entity lists are pages (`limit`/`offset`, `entityLimit`/`entityOffset`) that carry their total and `nextOffset`. It is built from the data the markdown layer reports and `dr report` use, so the viewer's layer page and the export agree. Under a checkout it is `/api/projects/{project}/checkouts/{checkout}/layers/{layerName}/report`. The viewer's page for it is #1843.

### Changed

- **The `c4` mapping reads a UX application's views and components, and a runnable unit's components, into their container (#1800):** it gains the six containment rules `c4-dynamic` has: `ux.uxapplication aggregates ux.uxspec aggregates ux.view` (through a second link), `ux.uxapplication aggregates application.applicationcomponent`, and a runnable unit `composes` a component, `assigned-to` a function or process, `realizes` a service. A view no longer lands in `container:Unassigned` when a UX application's spec aggregates it. Context Studio carries every one but the `through` rule; proposal first, per the mapping README.
- **`dr relationship delete` shows what it staged (#1864):** the success output listed `Relationships: [object Object]`; it now lists each deleted link as `source --[predicate]--> target`, and any other object detail prints as JSON.

### Fixed

- **A stale shared `dr` process refuses at the first staging call (#1849):** a process that started on an older CLI let `changeset_create` and the staging calls go through, then refused at `changeset_commit`, after the plan was staged with the old code. Creating or staging a changeset is refused now, and the refusal also names landing with the installed CLI (`dr changeset apply <name>`), which leaves the shared process running.
- **`to-bundle` puts a fold's technology setter on the container when a mapping has no component kind (#1882):** `c4-deployment` posted it on the deployment environment, which has no `technology` attribute, so Context Studio refused the mapping.
- **`from-bundle` keeps a mapping's `through` containment rules and a rule's own `parent_kind`:** a containment rule with a second link was dropped on the way back from Context Studio, and a rule on a type with several element rules (a runnable unit and a library component are both application components) came back with the first one's kind. Both stay as the file has them.
- **The `codebase-index-job` test no longer races the child's log write (#1889):** a test fix; the release gate failed on it once under load.
- **The Context Studio mapping tool runs on a clean checkout (#1887):** its identifier helper (`spec/tools/src/lib/mapping-identifier.ts`) was never committed, so `mapping-context-studio.ts` and its test failed to load.
- **The Context Studio mapping tool translates `-` to `_` in a mapping's identifier at the boundary:** Context Studio's identifiers have no hyphen, so `c4-deployment` is held there as `c4_deployment`; the tool makes the change both ways and the file's id, the viewer's route and the manifest keep the hyphen.

## [0.16.0] - 2026-12-08

CLI 0.15.0 was never published: its release gate failed on a flaky test, and this release carries everything it held. It bundles specification 0.20.0, which adds `motivation.pattern`, an obligation on requirements and constraints, two deployment node types and a few links between technology, ux and api; nothing in 0.19.0 models changes, so `dr upgrade` only stamps the version. It also makes `changeset_verify` hand what extraction can't settle to the agent, with what to check, makes a landing commit on the first try and keep `relationships.yaml` mergeable, and trims two MCP reads. The bundled viewer stays at 0.21.0.

**Specification Support:** v0.20.0
**Bundled viewer:** v0.21.0

### Added

- **`changeset_verify`: unplanned items carry ready `takeBuilt` calls (#1714):** an unplanned element the build added carries a `model_add` (type, layer, name, description, attributes, source references), a `model_update` for each source location past the first, and a `relationship_add` for each built link whose other end is in the plan or the base model; an unplanned relationship carries a `relationship_add`. They are offered, never applied: the agent sends the ones it agrees belong in the plan, with the plan active.
- **`codebase_extract` lists route registrations static analysis has no card for (#1722):** changed lines that call `<object>.<http verb>("/path", ...)` with no Route card for that verb and path come back as `routeCandidates`, with the receiver and what to check. Nothing is staged, and none counts as missing or as drift.
- **`model_reports` tool and `dr reports regenerate --out <dir>` (#1748):** write the README and layer reports on request, into `out` (default `documentation-robotics/`), and return the files written.
- **`cs-landed.ts mark --commit <sha>` marks a proposal landed by hand (#1786):** the commit is the evidence and the spec version is read at it. The spec tools README lists the proposal kinds `cs-decisions-to-spec.ts` lands.
- **`model_show` with `id` takes `detail: "compact"` and `maxConnections` (#1784):** the card `ids` gives, so reading a busy element doesn't list every connection.

### Changed

- **`changeset_verify` hands "which of these is it?" to the agent (#1757, #1719, #1728, #1760, #1776, #1725, #1722):** these are `unverifiable`, with their `candidates` and what to read, no longer `missing`: a planned update of fields extraction never writes (an api attribute) and the links that depend on it; a staged plan's add whose source symbol the code declares, compared with a base that can't hold the plan; a link whose end is staged by a `dependsOn` plan; a planned module with several per-symbol cards; and an element whose source file holds unplanned or hand-staged as-built elements (a test sketch). A relationship delete the plan's own element delete carries out counts as done. The warning about an as-built side staged mostly by hand no longer advises discarding the changeset; `changeset_adopt_source_references` takes the references once confirmed (`ids`). `/dr-plan` step 6 and the verify skills say how to check each.
- **`relationships.yaml` is written sorted, with no timestamp (#1748):** rows are ordered by source, predicate and target, so two PRs that land relationships merge cleanly. `project_upgrade` (and `dr upgrade`) rewrites an existing file once, as a `relationships` action.
- **The README and layer reports are written on request only (#1748):** landing a changeset, model and relationship writes, `dr init`/`project_init` and `project_upgrade` no longer generate `documentation-robotics/README.md` or `reports/*.md`, and a landing's `filesToCommit` no longer lists them. `dr upgrade` and `project_upgrade` remove copies an earlier dr generated (only files carrying the generator's footer).
- **The `c4-deployment` mapping places a `ux.uxapplication` (#1834):** it is a container, and a node that `serves` it holds an instance of it.
- **Spec landing tools (#1834):** `cs-decisions-to-spec.ts` reads a proposal's `distinguish_from` entries by `class`, as the proposal document names it; it crashed on a new node type that has any.
- **`/health` reports `cliVersion` `unknown` for a source build (#1781):** a released build reports its version, so a recorded fixture can tell a release from a checkout. The `dr add` help examples now pass and say that `dr add` doesn't list required attributes before it runs; `dr schema node <layer>.<type>` does.

### Fixed

- **A landing commits on the first try (#1816):** `changes.yaml` and `unstaged.yaml` no longer end in a blank line the end-of-file-fixer hook trims; entries are separated by a lone `#` comment line. Files written with blank separators still load.
- **An empty plan's next step is to discard it (#1778):** `changeset_commit_preview` and `changeset_commit` on a changeset with no staged changes answer `nothing-to-commit` and say to check the model isn't missing something, then `changeset_discard` it.
- **A session root with no model says which root, where it came from, and to pass `rootPath` (#1723):** it names `DR_MCP_ROOT_PATH`, the client's roots or the launch folder as the source, and any checkouts the registry knows under it.
- **`codebase_extract` `detail: "compact"` shows `outsideLayers` as a total only (#1779).**

## [0.14.0] - 2026-12-08

This release gives every agent client one way to map a codebase and keep the model current: a single `dr_extract` skill (`/dr-extract`, the `extract` MCP prompt, the Copilot install) that extracts a model or reconciles it with the code that changed, a read-only `/dr-verify`, and a `dr claude install` that installs the plugin itself. It also adds the `c4-dynamic` spec mapping, which reads each navigation flow as a C4 Dynamic scenario, with guidance for recording the calls its steps make. The spec is unchanged at 0.19.0 and the bundled viewer stays at 0.21.0.

**Specification Support:** v0.19.0
**Bundled viewer:** v0.21.0

### Added

- **`extract` and `plan` MCP prompts (#1795):** the dr MCP server serves the extract/reconcile and plan workflows as prompts (Claude Code `/mcp__dr__extract`, VS Code and Copilot `/mcp.dr.extract`), so a client with no plugin and no copied files starts them from one named entry point. The text is the skill itself, read from the bundled integrations; the server instructions name them.
- **The `c4-dynamic` spec mapping (#1798, #1799):** each navigation flow read as a C4 Dynamic scenario, beside `c4` and `c4-deployment` (unchanged). The mapped graph gains `sequences`: for each flow, numbered interactions (`sequence`, `sourceId`, `targetId`, `label`, `stepId`, `linkIds`) between a person and containers, ordered by the steps' `sequence`; a person opens the view a step's route renders, then that container calls the service the step, its route or an operation that serves it uses. Element ids are `c4`'s, so a viewer joins them by id. The engine gains the `sequences` rule kind and a `through` second link on `containment` rules (a view inside the UX application whose spec aggregates it).
- **`GET /api/projects/{project}/checkouts/{checkout}/mappings` lists the spec mappings (#1781):** `{ mappings: [{ id, title, target }] }`, so a viewer can enable a mapping option up front rather than learn one is missing from a 404 on `.../mappings/{id}`. The other two points in #1781 (`/health` reporting cli 0.1.0 from a source build, and the `dr add` required-attributes error) stay open.
- **`dr claude install` installs the Claude Code plugin itself (#1791, #1792):** it adds the marketplace bundled with the CLI and installs `dr` from it, so the GitHub marketplace need not be added first. `--plugin-only` does just that, from any folder; `--no-plugin` skips it; `dr claude upgrade` refreshes it and `dr claude remove --plugin` removes it. A `dr` plugin already installed from the GitHub marketplace is left alone, and installing from the GitHub marketplace still works on its own.

### Changed

- **`/dr-map` is now `/dr-extract`, and the plugin carries it (#1794):** one command extracts the model when it has no elements and reconciles it with the code that changed when it does. The workflow is the new `dr_extract` skill, written once in `integrations/shared/skills/` and built (`npm run build:shared-skills`, checked in CI) into the Claude Code and GitHub Copilot integrations. `dr claude upgrade` removes an unedited `dr-map.md`.
- **`/dr-sync` and the `dr-extractor` agent are retired; `/dr-verify` is now read-only (#1797):** `/dr-extract` and the `dr_extract` skill carry extract and reconcile, so `/dr-sync` and `dr-extractor` are removed (`dr claude upgrade` removes the old files from `.claude/`). Checking a model is its own workflow, `/dr-verify` (the `dr_verify` skill and the `verify` MCP prompt): it validates the model, compares it with the code and reports what matches, what the code has that the model lacks and what the model has that the code doesn't, and **writes nothing**; `/dr-extract` is what fixes what it finds. The server instructions, `/dr-extract` and the plugin name it. The `dr-architect` agents (Claude Code and Copilot) now follow the `dr_extract` skill for extraction instead of their own step lists, and the Copilot agent's framework and layer-mapping tables, which read code patterns as rules for how to model, are gone: the agent reads the code and decides.
- **`dr copilot install` points to the dr MCP server and doesn't edit your MCP config (#1796):** the next steps say to add the `dr mcp` server (command `dr`, args `mcp`) yourself to reach the dr tools and the `extract` and `plan` prompts; the `dr_extract` skill the install copies works without it.
- **Guidance for navigation flow steps (#1801):** the navigation and API layer skills and the extraction `interpret` text now ask agents to compose each step into its flow, link it to its route, and record the service it `uses` or the operation that `serves` it, so the `c4-dynamic` mapping has a call for each step. They say runtime call chains belong to APM; DR does not model them.
- **`model_update` names the attributes an `attributes` update drops (#1808):** `attributes` still replaces all of an element's attributes; the result now lists the ones it had that the update left out (`attributesDropped`) with a note to use `attributePatch` to change some and keep the rest, and the parameter says so.
- **Refusing attributes names the kind the item used (#1764):** `codebase_extract` `decide` and project rules refused attributes with `as: "suggestion"` by saying "not with as: none". The message now names the kind actually given and says to give `as: "<layer.type>"` (the suggested type) with the attributes it requires. Attributes are still not accepted with `as: "suggestion"`.
- **A fresh git worktree now says what to run (#1740):** `npm run type-check`, `npm run lint` and `npm run build` in `cli/`, and `npm run build:spec` at the repo root, stop with one line naming `npm ci` (root and `cli/`) and `npm run build` when `node_modules` or `cli/src/generated/` is missing, instead of a bare `Cannot find module` or `Cannot find package 'ajv'`. `bun test` already did this.

### Fixed

- **`codebase_extract` `decide` says when a `none` item took the cards a typed item covers (#1741):** a `none` item has always applied ahead of every typed item, whatever the order sent, so a typed item that a broad `none` item covered came back `no-match` with "covers no undecided card" while the `none` item recorded its cards as not elements. The typed item's result now says how many cards the `none` item took and names it (a warning when it still staged some), and says to narrow the `none` item or decide the card with `card`. The precedence is unchanged.
- **`codebase_extract` says how a run's purpose reaches a changeset when it staged nothing (#1731):** a `since` run that staged nothing made no changeset, and its `purposeNote` ("a verification record") left the agent looking for a `purpose` argument that `changeset_create` does not take. The note now says `changeset_create` with the run's name takes the purpose from the run's record (or call `codebase_extract` again with `changeset` and `intent`). No argument was added.
- **`changeset_adopt_source_references` takes `references` without `against`; the input shapes of `changeset_unstage` and `changeset_create` are stated (#1742):** `against` is optional when `references` is given and `ids` is not (references you confirmed in the code are set on the plan with no comparison); with `ids`, or with neither, it is still required and the error says what to pass. `changeset_unstage`'s description now lists its accepted flat shapes (`{elementId}`, `{source, predicate?, target}`, `{source}`, `{target}`; no nested relationship object) and its error says so, and `changeset_create`'s description names its arguments and that it takes no purpose.
- **The dr MCP server instructions no longer say `changeset_commit_preview` takes `changesets` (#1768):** they now say `changeset_commit_preview` previews one changeset and `changeset_commit` lands several with `changesets: [...]`, as the tools' schemas do.
- **`annotation_update` says when it wrote to the base model while a changeset was active (#1724):** annotations are staged only when made while a changeset is active, so resolving one that is already in the base writes to the base. That is unchanged, but the result now carries a `note` saying so and the tool description states the rule, instead of the write looking staged.
- **`codebase_extract` `acceptLinks` and `acceptDeletes` take `view` and `pageSize` (#1739):** the accept is applied in the run, then the answer is that view's page of the cards left, as with `decide`, so `acceptLinks` with `view: {}` and `pageSize: 1` keeps the answer small. `list`, and `page` without `view`, are still refused (they read the last run), and the refusal says to add `view` or drop `list`.
- **`codebase_extract` says when a `decide` item's attribute value is invalid (#1750):** an item whose `attributes` carry a value the schema refuses (`type: component` for an application component, an array for a string) now comes back `invalid-attributes`, naming the attribute, the value sent and what is allowed (the enum or the expected type), with `requiredAttributes`. `needs-attributes` is kept for attributes that were not sent.
- **`codebase_extract` with `plan` says which changeset is still active (#1761):** a run that names its plan leaves the active changeset alone and answers `previousActive: null` (it replaced nothing), which read as if no changeset were active. The answer now carries `stillActive` (the changeset active after the call, or null) and its first next step names it, so the agent knows what to reactivate. Which changeset ends up active is unchanged.
- **`changeset_commit`'s `filesToCommit` names every file a landing writes (#1754):** it now lists the landing record (`model/landings/<time>-committed-<name>.yaml`) and the folder of each kept as-built (verification) changeset the landing marked `recorded`, so committing the list leaves the model folder clean.

## [0.13.0] - 2026-12-05

This release draws the C4 Deployment diagram: a `c4-deployment` spec mapping and the viewer that reads it. It makes the agent calls that read or change a model answer smaller and more exactly (`codebase_extract`, `changeset_brief`, `changeset_verify`, `changeset_commit`), lets two branches stage into one changeset without a git conflict, and adds flagged accepted gaps.

**Specification Support:** v0.19.0
**Bundled viewer:** v0.21.0

### Added

- **The `c4-deployment` spec mapping (#1756, #1766, #1769):** the model read as a C4 Deployment diagram, beside `c4` (unchanged): deployment and infrastructure nodes nested by `composes`, one root per environment, a container hosted on three nodes as three container instances, one `connects` arrow per pair of nodes a path joins, and arrows between container instances from a new `instance_relationships` rule (`pairs: connected` or `all`). The engine gains the `placements` rule kind and `structure.environments`; the C4 taxonomy bundle gains the matching classes. `GET /api/projects/{project}/checkouts/{checkout}/mappings/c4-deployment` answers it.
- **Flagged gaps (#1713):** an accepted gap can carry `disposition: flagged` (`gap_accept`), a real gap kept visible. It shows as a red flag in `changeset_brief`, `model_validate`, `dr validate` and `project_status` (`flaggedGaps`), and clears when the link appears. It is not a warning, so `--strict` is unaffected.
- **`dr upgrade` rewrites renamed values (spec 0.19.0):** `technology.node` `nodeType: kubernetes-cluster` becomes `cluster` on elements and in staged changesets (`attribute-value-migration.ts`).

### Changed

- **Bundled viewer 0.21.0:** the Deployment diagram (environments, nested nodes, container instances, `connects` arrows, arrow-key navigation); the C4 view read from the CLI's mappings; annotations staged in a changeset, drift and recorded changesets; Apply's final state; dotted ids in `?node=`; Heimdall's sidebar and nested layout in place of ELK.
- **Two branches that stage into the same changeset merge in git without a conflict (#1705):** `stats` is computed on load, the tombstones of unstaged changes moved to `unstaged.yaml`, and `documentation-robotics/changesets/.gitattributes` sets `merge=union` for `changes.yaml` and `unstaged.yaml`. Old changesets read as they are and move to the new layout on their next write; run `project_upgrade` to get the merge rule.
- **`codebase_extract` answers a deciding or accepting call with counts (#1650),** gives `next` one call and a pointer, and pages `list` to fit about 28 KB (#1671); `detail: "full"` restores the whole report.
- **`changeset_brief`'s `unwired` section is grouped by type (#1671);** `unwired: "full"` gives every element's own entries.
- **`changeset_create` lists sibling plans briefly (#1617);** `changeset_commit`'s `filesToCommit` names the README and layer reports it regenerates (#1649).
- **Spec tooling (`spec/tools`):** the spec as a Context Studio bundle with a round-trip check, one mapping exchanged on its own, reflection plans as proposal documents and a model as a dataset bundle (#1604, #1606 to #1609, #1703, #1704).

### Fixed

- **`codebase_extract`:** no link from a write to a member of a class the file never names (#1665) or from a cross-language name collision (#1642); `since` suggests only the links the range's own code makes (#1640, #1674); `acceptLinks` with `reject` (#1641), `except` with `decide` (#1692) and `forAdded` with `acceptLinks` (#1664) work in one call; `view` and `page` survive a later commit (#1697); `reject` by `files` records only the cards a run listed (#1648); a changeset's purpose is fixed and says so (#1685); `detect_changes` is retried once (#1695); a suggested delete of a probably renamed symbol says so (#1712).
- **`changeset_verify`:** says when planned links were never compared with the code (#1759); a description rewritten in the build's own words is a note (#1643); a card a `decide` item staged counts as extraction's (#1639); `changeset_adopt_source_references` says why it skipped a hand-added element (#1647).
- **`changeset_commit`:** refuses a landing that would also lay out other files, naming the call to run first (#1651); a changeset marked landed but missing from the base answers `landed-not-in-base` and offers `reland: true` (#1662).
- **`codebase_verify`:** pairs a route with its operation, and reads an empty-path route (#1644); no longer reports a test sketch the file still names as drift (#1645). `codebase_query` `view: components` answers on a large codebase (#1678).
- **`dr upgrade` and `project_status`:** a verification record is not reported as drifted (#1611); `project_upgrade` `modelOnly` stamps the README's versions (#1655) and its preview names the migration kind `project_status` does (#1646).
- **Smaller:** ids keep `macOS`, `iPhone` and `eBay` whole (#1614); `model_update` with a new type renames the element to its id (#1663); a reached or cancelled milestone is not an orphan (#1615); `dr reports regenerate` leaves a report alone when only its `Generated:` line differs (#1658); the stdio bridge reconnects when the central process rejects its token (#1616); `cli/node_modules`, a symlink committed by mistake, is removed from git.

### Known limitation

- **`codebase_extract` misses a call to an injected port typed under `TYPE_CHECKING` (#1618);** check such a call in the code.

## [0.12.0] - 2026-12-04

This release moves the C4 rules out of the viewer into a spec mapping the CLI applies (maintained through Context Studio), and makes the agent workflow work across branches and checkouts: models merge with `changeset_merge`, an as-built record travels with its changeset, the code graph is reached through the dr MCP server, and `/dr-map` runs the cascade with the agent as interpreter.

**Specification Support:** v0.18.0

### Added

- **`changeset_merge` carries another branch's model changes onto this one (#1421):** git can't merge a model's YAML
  (every file both branches touched conflicts), so the tool works on elements. Given a ref, it reads the model there,
  at the merge base and in this checkout, and finds what the other branch added, changed and removed. What needs no
  guess is staged as an ordinary changeset (`stage: true`); an element both branches changed, a removal against an
  edit, and a link to an element missing here are listed for a decision. Elements only the other branch has are
  paired with this branch's by type and source reference as suggestions: a pairing maps ids and carries links only
  once accepted (`acceptPairings`). Accepted gaps travel with added and paired elements, and two branches' gaps on one
  element are merged. `notChecked` lists what the merge did not compare.

- **A viewer reads a model it holds through a spec mapping (#1401):** `POST /api/projects/{project}/checkouts/{checkout}/mappings/{id}` takes a model (`nodes` and `links`, as `GET .../model` returns them) and answers the mapped graph, as `GET` does for the model the checkout holds. A viewer that has laid a changeset over the model, or a plan beside what was built, reads that model through the mapping without running the engine itself. Nothing is stored. The mapped graph's response is typed in `docs/api-spec.yaml` (it was an untyped object), and the spec lists both mapping routes.
- **`codebase_tests` clusters the model's test case sketches and links them to what they test (#1312, #1448):** a
  codebase's tests reach the model as groups of a reviewable size, and none is dropped. The tool reads the test files the
  sketches' source references name, follows each case's calls through the file's imports to the elements sourced from
  that code, and suggests a coverage target per element (`testing.testcoveragetarget` composing its sketches and covering
  the element) and the `tests` links from each sketch to the elements its case exercises. A case that exercises nothing
  takes the subject its outermost `describe` points at; a suite or file with none is grouped by itself. It works on
  sketches extraction made earlier and on elements added since (`elements:` narrows to them), without running
  extraction again. Clusters and links are suggestions with evidence; `acceptClusters` and `acceptLinks` stage them as
  the agent's own decision, and a sketch another coverage target already composes stays there. Lists are pages with
  true totals, and what it could not read (calls on local variables, files that aren't JavaScript or TypeScript,
  sketches with no source file) is counted for the agent to check.
- **`viewer_link` hands the user a viewer link to anything (#1430):** one tool for the model, a layer, an element (with
  `show: neighbourhood` or `trace`), the C4 diagram focused on an element, a spec type, a relationship, an annotation
  thread or a changeset. Elements are named by dotted id, it needs no active changeset, and it starts the central
  process like `review_open`. The server instructions and the planning skills tell agents to link rather than describe.
  The viewer accepts the element, layer, spec type, changeset and diagram forms today; the `show`, `relationship` and
  `annotation` parameters, and a dotted id as the diagram's `node` and `scope`, are for the viewer to accept next.
- **The viewer server's `/api/annotations` routes take a `changeset` (#1493):** by id or name in the query, defaulting
  to the active changeset. A comment made in the viewer while a changeset is open is staged in it, its replies, updates
  and delete stay there, and `annotation.*` messages for a staged annotation carry the changeset's id. The server also
  watches staged annotations, so ones the agent stages through MCP reach the viewer. With no changeset active the routes
  write the base annotations as before.

- **`codebase_query` asks the code graph through the dr MCP server (#1343):** agents reach the code graph only through DR,
  never through the analyzer's own server, so the analyzer behind it stays replaceable. `cypher` runs a read-only graph
  query on the project's own index (the project name is resolved for you) and returns rows as arrays; `view: schema` lists
  the node labels and edge types the graph holds, with counts; `view: components` and `view: clusters` give the analyzer's
  component candidates and call-graph communities. Answers are pages (`limit`, `offset`) with the true total in `page.total`
  and the next offset, never cut off, and need a fresh index like `codebase_verify`. The server instructions, the
  `dr_codebase_memory` skill, the change-modeling tool table and the assess-eval runbook point agents to it.
- **Suggestion drift for `dr farm sync` and `codebase_verify` (#1601):** a full `dr analyzer classify` records a snapshot of what
  the cascade suggested for each symbol (Tier 0's rule outcome, Tier 1's band and type, a hash of the card) under
  `.dr/analyzers/<analyzer>/snapshots/`, and `dr analyzer classify`, `dr farm sync` and `codebase_verify` compare the two
  newest: the symbols whose suggested type moved, new ones and gone ones, and what differs besides the code (spec version,
  rules, Tier 1 answering in one run only). Probabilities inside a band are not drift. It is a lead for the agent to read, never
  staged or accepted; with fewer than two snapshots it says `not_checked` and why, not "no drift". Tier 1's answer cache,
  keyed by rendered state, already made a rerun ask only about changed cards.
- **File-based caches and their keys are captured in extraction (#1205):** `storeCandidates` also lists directories the
  code writes: where the directory starts (an OS lookup such as Electron's `userData` is named), the code that writes and
  reads it, the lines near a writer that digest values (`keyDerivation`: a hash of a path, size and mtime) and eviction
  lines, with a suggested FILE_STORE `database`, a `collection` per folder and an `accesspattern` whose `keyCondition` the
  agent states from the key lines. Paths built at run time and writes the reader cannot place are listed to check. Evidence
  only, nothing staged; `dr_09_dataset_layer` and `dr_codebase_memory` say how to model a cache and its key.
- **A content-only change shows up in extraction (#1196):** files a `since` range changed that no card reads (fixtures,
  sample projects, data files) come back from `codebase_extract` as `contentChanges`, grouped by folder, with the code and
  tests that name each folder. Folders of checked-in files that code names by path come back as `storeCandidates`: what
  the folder holds, the code that reads, writes or only names it, and a suggested FILE_STORE `database` with a
  `collection` per kind of file. Both are evidence for the agent to check, never drift, and nothing is staged for them.
  `dr_change_planning` says how to plan a content-only change, and `dr_09_dataset_layer` how to model checked-in files.
- **`changeset_show` lists ids, and filters by source file (#1587):** `detail: "ids"` returns only the element id of each
  matching change (500 a page), and `sourceFile` keeps the element changes sourced to a file or folder, so the ids of a
  bulk of adds from one folder are one small call.
- **The remaining CBM edges suggest relationships (#1599):** `OVERRIDE` (function specializes function), `EMITS`
  (function triggers event), `CONTAINS_FOLDER` (component composes component), `CONNECTS_TO` (the Service serves the
  workload, or one compose service depends on another) and production `HTTP_CALLS` (the operation serves its caller) map
  onto existing catalog triples, each with the edge as evidence for the agent to weigh. `Channel` is a hint for an
  application event and now gets cards; `Folder` stays unmapped, so `CONTAINS_FOLDER` links only directories the agent
  modelled as components.
- **`evidence_fields` name only properties CBM sets (#1598):** a test checks the node mapping against a recorded vocabulary
  of CBM 0.12.1's properties.
- **Spec mappings are bundled (#1398):** `npm run build` copies the compiled mappings (`spec/dist/mappings/`, C4 first)
  into `src/schemas/bundled/mappings/`, ready for the mapping engine.
- **`model_update` renames an id with `newId` (#1594):** the element is added under the new id with its attributes, description
  and source reference, its relationships move to it and the old id goes, staged in the active changeset as a delete and an
  add (an element the changeset itself adds is re-staged under the new id). The id must keep the element's layer and type.
  Other elements' attributes that mention the old id are listed in the result, not rewritten. A name change that leaves the
  id behind now warns, with the `newId` that would match.
- **Spec mapping engine (#1399):** `applyMapping(mapping, graph)` in `src/mapping/` reads a typed graph through a spec
  mapping and returns the mapped graph, deterministic to the byte, with what each element was made from, how often each
  rule fired and what no rule placed. Helpers build the graph from a DR model (with the active changeset projected) or a
  Context Studio bundle, and turn a mapping onto the spec into `model_add` / `relationship_add` shaped operations.
  A mapping can run either way round. The viewer API serves the model read through a mapping at
  `GET /api/projects/{project}/checkouts/{checkout}/mappings/{id}` (C4 is `c4`).
- **Mappings exchange with Context Studio (#1400):** `src/mapping/context-studio.ts` translates a mapping file to and from the
  `mappings` section of a Context Studio bundle, resolving names through the DR taxonomy's bundle; the C4 mapping round-trips
  to the same file. `scripts/spec-mapping/context-studio.ts` runs `to-bundle`, `from-bundle` and `check`.
- **Mapping coverage audit (#1400):** `scripts/spec-mapping/audit.ts` lists the node types and predicates no rule names,
  the rules that fire on none of the given models and the element rules an earlier rule shadows.

### Changed

- **Spec maintainers' tooling moved out of the CLI (#1610, #1605):** landing Context Studio proposals into the spec now lives in `spec/tools`, not `cli/scripts`, and takes several decided proposal documents as one unit. The `dr` CLI is for end users only; nothing a model owner runs changed.
- **The C4 view reads a person, a CLI and third-party software as a model holds them (#1385, #1386, #1387, #1402):**
  three C4 mapping changes, each decided in Context Studio and landed through the export. An `identity` rule's source end
  (the whole) now survives and keeps every part among its `sources`, with one survivor however the links are ordered, so
  a persona that references roles is named after the persona and no role disappears. A new `assigned-to` identity rule
  joins a business actor to the roles it fills as one connected Person. An application component of kind `runnable-unit`
  (a CLI, batch job or worker) is a C4 container, ahead of the plain component rule. System software of kind `middleware`
  or `developer-tool` is an external system the code uses; runtimes, databases, brokers and caches stay a technology line.
- **An as-built changeset can be verified from any checkout (#1431):** `codebase_extract` now writes a small summary
  beside the changeset (`documentation-robotics/changesets/<id>/extraction.json`: the elements it staged, the updates
  it staged, what it left for the agent to check, `since` and `gitHead`; no cards), committed with it. When a checkout
  has no extraction record of its own, `changeset_verify` uses the summary and says so in `notes`, instead of counting
  every as-built element as added by hand.
- **Extraction's "not an element" and "not a relationship" decisions are shared by every checkout of a repository
  (#1431):** they live in `<git-common-dir>/dr/extract/decisions.json` instead of each checkout's ignored `.dr/`, so a
  worktree's decisions outlive it. A checkout's own earlier file is merged into the shared one the first time it is
  read or written. A folder outside git keeps the file where it was.
- **Spec mapping round trip through Context Studio (#1400, #1551):** the C4 mapping was imported into Context Studio and a real rule change (a comment on the `serves` rule) went from proposal to `spec/mappings/c4` with no hand edit. `check` now compares content rather than bytes, and `from-bundle --write` keeps the file's key order and formatting, so a landing is a minimal diff.
- **The Tier 1 quality targets judge ranking, not staging (#1602):** `RANKING_TARGETS` asks that a band's precision,
  at the lower bound of its Wilson interval, is at least 10 points above that of the cards Tier 1 is unsure of
  (`rankingMeets` in `bands.ts`), since Tier 1 only suggests and the agent decides. `held-out.ts` prints the ranking
  table first and keeps the stage and hide verdict as a legacy table; `TIER1_TARGETS` stays only to reproduce the
  earlier calibration. On the 2026-12-01 run both bands meet it (accept 21.4 points over, not-element 24.5).

- **`/dr-map` runs the cascade, with the agent as interpreter (#1600):** the command no longer collects analyzer
  pre-briefs and launches a separate extraction agent. It drives `codebase_index` and `codebase_extract` and has the
  calling agent decide every card (suggestions from the rules, the node mapping and Tier 1 accepted in bulk as its own
  decision), name the elements, infer the business, motivation and product layers from the code and the documentation
  evidence, accept or reject the suggested links and deletes, and list what the tools could not confirm for checking.
  There is no escalation band and no "Tier 2" any more in the command, the guides or the mapping notes; the quick start,
  walkthrough and analyzer guides say the same.

- **Compact answers hold to their stated size (#1587):** `changeset_unstage`'s list form lists 25 lines in all, not 25 per
  item (the rest are counted, with the call that lists them); `codebase_verify`'s `layers` entry for the API layer no longer
  repeats the top-level buckets that are its lists; `model_trace` pages 100 ids per list, not 200 (a service's trace was
  112 KB); the `changeset_brief` gaps section lists a peer-pattern gap without the clause every one repeats.
- **The dr server serves the checkout the agent session runs in (#1584).** The `dr mcp` bridge sends its working directory,
  and a session with no `DR_MCP_ROOT_PATH` and no client roots serves that checkout instead of the main one, so a worktree
  session reads and writes its own model and active changeset. Every tool answer carries a `warning` when it read another
  checkout than the working directory (through the client's roots or a `rootPath`), naming that checkout, its branch and the
  `rootPath` to pass.
- **`project_status` says when the dr server is older than the checkout's own code (#1588).** In the dr repository, when the
  server is the installed CLI and the checkout's `cli/` has a newer version or a commit after the server started,
  `server.status` is `behind-checkout` (with the checkout's version and last `cli/` commit, and what to do) instead of
  `current`; the same notes follow `nextStep`. Otherwise `current` carries the checkout's `checkoutCode`.
- **`model_add` takes `relationships` alone inline (#1558),** as it did from a `file`: both forms accept relationships between
  elements the model already has.
- **`relationship_add` refuses a link that takes a slot the spec's cardinality limits (#1563),** such as a second `composes`
  parent, when it is staged: the reason names the element that holds the slot, and the suggestions say how to move it or what
  else to use. Before, only `changeset_commit_preview` caught it.
- **A `model_update` whose `attributes` fails validation says which attributes it dropped (#1589)** and points at
  `attributePatch`, which merges.
- **`codebase_extract` `reject` with `files` also unstages what the run staged in those files (#1589),** so a folder outside
  the model is rejected once, not element by element. Elements staged with `model_add` are left alone.
- **A test sketch named for a `describe` block is listed as a candidate delete (#1589):** a suite title is no longer taken as
  a test the sketch matches, so `candidateDeletes` says no test has that title. Only the test-case cards change here; the
  rest of the test-case work is #1312.
- **Landings no longer rewrite `manifest.yaml` (#1619):** every landing used to change the manifest's changeset
  history and per-type element counts, so open branches conflicted in it on each merge. The history is now one small
  file per landed changeset in `documentation-robotics/model/landings/` (the `reconciled` stamp rides in the landing
  that made it), the element counts are no longer stored (they are worked out when read), and the `updated` timestamp
  is dropped (a model is as modified as its latest landing). `dr upgrade` and `project_upgrade` move an existing
  model's history over without losing any entry; a save does the same. Two branches that each land a changeset now
  merge with no conflict in `manifest.yaml`.

### Fixed

- **Two tests that failed only on Linux (#1717):** `codebase_verify` sizes its default page by measuring the whole result
  at each candidate size, not by an estimate that could run over the 40 KB target; the viewer's checkout watcher can be
  awaited (`watcherReady`) so a write made at startup is not lost in its first scan.

- **Code drift finds an as-built landing's commit again (#1716):** the reconciled stamp moved into the landing files
  (#1619), but `project_status` still looked for it only in `manifest.yaml` at HEAD, so a committed as-built landing never
  reset drift and the baseline fell back to the last model commit. The stamp is now read from the latest landing file
  that carries one, then from an older manifest.

- **Verify and reconcile agree on API descriptions and manifests (#1556, #1557):** `codebase_verify`'s api check compares routes with operations and lists path items, info and document elements under `not_checked` for the agent to check, never as drift. A reconcile `codebase_extract` proposes, with evidence, an operation an API description no longer declares and a dependency a changed manifest no longer lists as candidate deletes, and a `since` run reports `outsideRange` (modelled elements in files the range didn't change) so a quiet reconcile isn't read as in step.
- **`changeset_verify` against the code checks test sketches by test file and title (#1684):** a `testing.testcasesketch`'s
  source symbol is a test's title (`describe > it`), which is not a node in the code graph, so every sketch read `absent`.
  A sketch is now looked up among the test cases read from its JS/TS test file: `found` when a case has that title, and
  otherwise listed in `elementsNotChecked` (the file was read and no case has the title, or it isn't a file the analyzer
  reads for tests) for the agent to check, never as `absent`. A link with a sketch at one end is listed as not checked
  too, since a test case has no graph node to find a call path from. A symbol with whitespace in it (a title, prose) is no
  longer split on `.`, so `hooks.json` isn't searched as `json`.
- **The 0.15.0 to 0.16.0 migration gives every interface an `interfaceType` and says only what it wrote (#1596):** an
  application interface with a protocol now gets `interfaceType` (`api`, or `message-channel` for brokers; an HTTP
  interface gets `api` as a default the result flags, since one that serves pages is `user-interface`). Where the name or
  description of an HTTP, HTTPS or REST interface plainly says MCP, GraphQL or gRPC, the protocol is that one and the
  result lists the interface to look at. The summary counts what was written, and the `project_upgrade` preview lists the
  attribute values each interface would get.
- **`codebase_query` holds an answer under 8 MB (#1676):** a page whose rows would serialize past 8 MB, under the 10 MB
  the transport carries, comes back shorter, with the true total, the next offset and a sentence saying why. A view the
  analyzer itself refuses as too large says it can't be paged and names `clusters` and `cypher` as ways to ask for less.
- **`/dr-plan` and the planning skills say `changeset_commit_preview` needs `changeset` (#1576).** It has no fallback to the active changeset.
- **DrBot can ask the code graph (#1677):** `codebase_query` is on its read-only allowlist and in the `dr-architect` agent's tools.

- **Extraction stops staging what the model already has (#1559, #1561, #1562):** a route whose handler the model already
  names as an `api.operation` (with the same method and path) matches that operation instead of staging a second one. A
  candidate delete for a route the code no longer has names the route that is it with segments added (`replacedByRoute`,
  or `replacementCandidates` when several are as close), so its relationships can be moved before the delete. Adopting
  source references now offers the references of elements the agent staged (a type no extraction rule makes), copying
  them with provenance `manual` once their planned ids are confirmed in `ids`.

## [0.11.0] - 2026-12-02

This release moves extraction and verification onto the agent's own interpretation: verify returns evidence and an `interpret` block instead of a verdict, Tier 0 mappings are suggestions listed for the agent to check, and the planning guidance, server instructions and bundled viewer 0.18.0 say the same.

**Specification Support:** v0.17.0

### Changed (breaking)

- **`changeset_verify` no longer returns a one-word verdict (#1579):** the `verdict` and `verdictText` fields are removed
  from the MCP tool (compact, `sections`, `detail: "full"`, `wholePlan` and the milestone-scoped report), from
  `dr changeset verify --json` and its text, and from the viewer API's `GET /api/changesets/:id/verification` response
  (`docs/api-spec.yaml`), along with `verdictDeprecated`. The report keeps the evidence (`matched`, `missing`,
  `unverifiable`, `unplanned`, `divergent`, `movedCandidates`, the counts in `summary`) and the `interpret` block, and `confidence`
  says how far it goes. What the verdict sentence used to say that the lists don't (a plan applied before its build, a
  symbol found only in a file's text, a match resting on elements extraction didn't stage, files not searched, what a
  description-only plan leaves unchecked, a slice's scope) is now in `notes`. Anything that read `verdict` or
  `verdictText` must read the lists, `confidence` and `notes` instead; the viewer's plan-comparison bar is one such
  reader.
- **`codebase_verify` no longer treats Tier 0 suggestions as decisions (#1579):** for the data-store, technology and testing
  layers, a symbol that a Tier 0 rule or the node mapping suggests is an element, and that the model has none paired with,
  is no longer in `in_graph_only` (a gap that drifted the layer). It is listed under the new `suggested_to_check` bucket with
  its suggestion (`suggested_by`, `suggestion.as`, `.source`, `.confidence`) and does not count against `status`;
  `summary.suggested_to_check_count` counts it. `in_graph_only` holds what the agent decided (a kept project rule). A
  matched element whose type differs from a suggestion still carries `code_type`, now with `suggested_by` and `suggestion`.
  `planElements` loses the `suggestionsAsDecisions` option: it plans only the agent's decisions.

### Changed

- **Bundled viewer 0.18.0 (viewer#672):** the plan-comparison bar reads the report's `confidence` and `notes`, not the removed `verdict` and `verdictText`, so plan vs as built keeps working against this release's verification route.

### Fixed

- **`codebase_verify` no longer reports API path items, info and document elements as drift (#1556):** the api check compares
  routes with operations, so an element of another type is listed under `not_checked` for the agent to check against the
  API description, whatever its source reference says.
- **A reconcile `codebase_extract` proposes the drift verify reports (#1557):** over a range that changed an API description,
  an operation it no longer declares (matched by its `http_method` and `http_path` when its symbol isn't a route), and a
  dependency a changed manifest no longer lists, are candidate deletes with evidence. A `since` run also says how many
  modelled elements sit in files the range didn't change (`outsideRange`, and a next step): it judges none of them, and
  `codebase_verify` is where drift there shows.
- **An id no longer splits a name inside an acronym word (#1518):** `dr add`, `model_add` and extraction derive
  `sqlite-advocate-repository` from "SQLite Advocate Repository" (it was `sq-lite-...`), and `ios-app` from "iOS App"
  (it was `i-os-app`). A word that starts with two capitals and goes on in lowercase ("SQLite", "UIKit") stays whole; an
  acronym of three or more ("HTTPServer") still ends before the next word. Elements made under 0.8.0 to 0.10.x keep their
  ids: adding the same name again is still refused, naming the element (`derive-0.8` in `EARLIER_ID_RULES`).

### Added

- **Planning guidance reads verify as evidence, and the server instructions point at `interpret` (#1580):** the
  `dr_change_planning` skills, `/dr-plan`, `/dr-verify`, the three `dr-architect` copies and the quick-start and
  walkthrough examples no longer say "verified" or "complete" as a result: they say to read the verify evidence against
  the code, decide, and report what was checked and couldn't be settled. The dr server instructions now say every
  `codebase_extract`, `codebase_verify` and `changeset_verify` answer carries `interpret` and to read it first (other
  wording tightened to stay under the 4096-character cap). `codebase_verify` also lists a symbol only its label's default
  type covers (a technology `Resource` or `Process` no rule reaches) under `suggested_to_check`, source `label-default`,
  low confidence, never as a gap.
- **A label's default type is a suggestion on the card, and the layers a run leaves out are listed (#1581):** a card no
  Tier 0 rule covers used to carry `hint` and `hintFrom: label-default:<Label>`, which no `decide` could take, counted as
  `withoutSuggestion`, and in a layer-scoped run decided whether the card was kept. It is now the card's `suggestion`
  (rule `label-default:<Label>`, source `label-default`, confidence `low`: "every Class is X" is the coarsest evidence
  there is, below a Tier 0 rule's `medium` and the node mapping's `high`), counted with the suggestions. A sweep
  (`where` by files, `suggestedBy: "."`, a type) never takes it; a card id does, and so does `suggestedBy` naming
  `label-default` or `confidence: low`, as the agent's own decision. `hint` and `hintFrom` remain only beside a Tier 0
  suggestion of "not an element". In a layer-scoped run, what the layers left out is listed under `outsideLayers` (each
  symbol with its layer and why; `list: "outsideLayers"` reads it whole), so nothing is kept or dropped silently.
- **Every verify output tells the agent how to interpret it (#1565):** `changeset_verify` (compact, sections, full and
  `against: {code: true}`), `codebase_verify` and the JSON, text and markdown of `dr changeset verify` and
  `dr analyzer verify` now carry an `interpret` block, as `codebase_extract` does: what each list is, where each pairing
  or suggestion came from, that the judgement is the agent's, and how to start. `codebase_verify` entries that read a Tier 0
  suggestion as the type to compare with now name the rule (`suggested_by`). `dr changeset verify` prints possible moves
  (`movedCandidates`, #1531) in its text output, as the tool does. A test fails when a verify output has no `interpret`.

- **Agent-facing wording sweep (#1565):** the `dr analyzer endpoints`, `services` and `datastores` commands, `/dr-verify`,
  `/dr-analyzer`, `/dr-map`, `/dr-sync`, the extractor agent, the Copilot architect agent and the quick-start docs no
  longer read as rules for how code is modelled or as a verdict ("high-confidence mappings", "automatically generates",
  "matched (good)", "you're done"); they say what is evidence or a suggestion and how to start reading it.

- **`changeset_verify` offers a moved function as a candidate (#1531):** a planned element still missing, whose source
  symbol a built element of the same layer and type names in another file (`readInstalledCli` moved to
  `utils/running-code.ts`), now carries `movedCandidates` with the evidence (same symbol, same type, moved from X to Y).
  It is evidence for the agent, never a match: nothing is paired, the element and its links still count as missing until
  the agent reads the code and decides, and the missing links name the end that may have moved.

- **The `dr` plugin tells the agent when its tools cannot start (#1552):** a cloud container has no `dr` or
  `codebase-memory-mcp`, so the MCP server never started and the tools were simply absent. A SessionStart hook now
  names the missing program and the install command (`npm install -g @documentation-robotics/cli codebase-memory-mcp`),
  and says nothing when both are on `PATH`. The CLI README and `MCP_SERVER.md` document what a repo needs in a cloud
  environment: the setup script, and the plugin enabled in `.claude/settings.json`.
- **`cs-decisions-to-spec` lands a proposal's layer-description edits (#1542):** an export's `layer_changes` (a scheme
  operation on a layer) set the layer file's description, either as the whole new text or as exact `{old, new}` text
  edits. Each edit must match exactly once, and a stale or ambiguous one is refused with the other changes, so a lander no
  longer hand-writes a script for the Motivation, Product, Application or Technology prose.
- **`stillWriting` on the changeset list (#1515):** each staged entry of `GET /api/changesets` carries the same
  `stillWriting` string as the detail read (absent otherwise), so the viewer's inbox and nav tree can warn before Apply.
  It is a snapshot: the evidence ages out after 30 s.
- **A fresh worktree builds and tests without a manual bun fix (#1517):** `npm run build`, `npm test` and the test
  scripts that call bun first run `scripts/ensure-bun.js`, which runs the `bun` package's postinstall when its binary
  was never fetched (an `--ignore-scripts` install). The README troubleshooting names `npm rebuild bun` for direct
  `bun` calls.
- **A system software card suggests its `softwareType` (#1179):** the needs-attributes card for a launched program or a
  manifest dependency carries `proposed.suggestedAttributes` (`language-runtime` for node or bun, `container-runtime`
  for docker, `library` for a manifest dependency, else `developer-tool`), each with its evidence and confidence. It is
  a suggestion only: the element stays unstaged until the agent supplies the value.
- **Changesets are not a gate in the server instructions or the `/dr-plan` guidance (#1449):** the dr MCP server's
  instructions, the `changeset_create` description, `/dr-plan`, the `dr_change_planning` skills (Claude Code and GitHub
  Copilot) and the `dr-architect` agent say to create a changeset for any change being planned or discussed that none
  describes, without asking, with a name and intent taken from what was asked (a human can rename it); keep it accurate
  as the change moves; and land it with the code that builds it once the build is verified. Confirming the model's name
  and bootstrap-or-grow before `project_init` is unchanged, and so is discarding only when the user asks.
- **C4 taxonomy bundle for Context Studio (#1573):** `spec/mappings/c4/c4.bundle.json` adds the C4 model's terms as a Context Studio bundle, for mapping DR spec types to C4 concepts. No spec change.

## [0.10.0] - 2026-12-01

**Specification Support:** v0.17.0

This release makes step 6 of `/dr-plan` dependable (milestone "A verify step you can trust"), and it
puts DR's founding rule into the code: the coding agent interprets everything, and extraction only
suggests. `codebase_extract` stages nothing on its own. Tier 0 rules, Tier 1, routes, inferred
`tests` links, call-graph links, candidate deletes and updates to modelled elements all come back as
suggestions with their evidence, and the agent accepts them, in bulk where it judges that right.
`changeset_verify` matches by file and symbol, says why an item is missing or can't be checked, lists
what the agent must check instead of calling it drift, and reports confidence beside a deprecated
verdict. Changesets carry a purpose and a `recorded` state, a reconcile that finds nothing can land,
plans can land in parts, reference each other with `dependsOn` and report their overlaps, and
annotations stage with a plan. `changeset_commit` lands when the user asks, with no dialog or token:
git and the pull request are the gate. It carries spec 0.17.0.

Read before upgrading:

- `changeset_commit` no longer takes or needs a `confirmToken`, and `changeset_commit_preview` no
  longer returns one. Clients that passed a token can drop it. It takes `changesets: [...]` to land
  several in order (see Changed, #1419).
- `codebase_extract` no longer stages elements, links, deletes or updates by rule. Accept suggestions
  with `decide` (including `as: "suggestion"`), `acceptLinks`, `acceptDeletes` or `acceptTier1`. Tier
  1's `stage` and `hide` modes are gone (an old `tier1.json` loads as `suggest`), `overrideTier0` is
  ignored, and the CommonJS/Electron rules are removed (see Changed, #1492).
- Upgrading a model to spec 0.17.0 only stamps the version.

### Added

- **A refused link names the predicate it was close to (#1328):** when `relationship_add` is given a predicate the
  catalog doesn't have (`influences`, `delivers-value`, `satisfy`), the refusal adds `Did you mean "influence"?` to
  its suggestions. A unit test now checks every predicate named in the layer descriptions against the catalog, so the
  prose can't point an agent at a link the catalog refuses.
- **Extraction lists markdown files that read like decision records but have no record (#1303):** a file with a
  `Decision` heading beside Status, Context or Consequences, which codebase-memory made no `ADR` node of, is listed
  under `documentation.decisionCandidates` for the agent to read. DR makes nothing from it.
- **A card's default type says where it came from (`hintFrom`):** a card no rule covers carries the analyzer's
  default type for its CBM label as `hint`; it now also carries `hintFrom: label-default:<Label>`, so no card shows
  a type with no source. It is a starting point to check, not a rule's suggestion: bulk acceptance does not take it.
- **Question set `dr-qset-3` also offers `application.applicationfunction` for a class (Context Studio proposal
  6bf85a7b):** a class that wraps one handler entry point is the function, so a class card lists both; the
  decision is the agent's. dr-qset-3 had not been run, so its list changed in place.
- **Question set `dr-qset-3` offers `application.message` for a class (#1148):** `dr-qset-2` with `message` added
  to the Class kind list, so Tier 1 can be shown it as a candidate on the card (`--qset dr-qset-3` in the
  classify-eval harness). It is not the current set: `dr-qset-2` is still asked until a paired run on the labelled
  corpora, and `dr-qset-3` has no thresholds yet, so it runs in suggest mode. `bun kind-reach-report.ts` in the
  harness replays the committed gold offline: 2 of the 21 gold labels the kind lists left out become reachable.

- **`changeset_adopt_source_references` says what it wrote, takes several locations per element, and `changeset_brief` lists unreferenced elements (#1324, #1393, #1353):**
  the result now counts `written` (references copied from the as-built side plus locations set from `references`) apart from `alreadyPresent`, and never says "nothing was copied" when something was.
  `references` may name an element more than once, or give it a `locations` list; every location is appended in one staged change. `changeset_verify` no longer calls an as-built add hand-added when it was staged with `sourceProvenance: "extracted"` and a file that holds the symbol it names; such elements are listed under `extraction.asBuilt.declaredExtracted` for the agent to confirm, and their references can be copied. `changeset_brief` with `sections: ["unreferenced"]` lists the plan's added and updated code elements with no source reference (paged, true total, no as-built changeset).
- **Founding rule written down (#1463, #1492):** DR interprets every input through the configured
  coding agents, and deterministic CBM-to-spec mappings are suggestions, never rules. It is a section
  in `CLAUDE.md`, the opening of `docs/EXTRACTION_STRATEGY.md`, `docs/analyzers/CASCADE_DESIGN.md` and
  `docs/CHANGE_MODELING.md` (Tier 0 and Tier 1 described as suggestions and evidence on cards), and a
  principle in DR's own model (`motivation.principle.agents-interpret-everything`). The docs say where
  the code does not follow it yet; #1492 changes that in 0.10.0. No code changed.

- **Annotations made during a plan are staged in it (#1447):** while a changeset is active,
  `annotation_create` writes the annotation into the changeset's folder (`annotations/`) instead of
  `documentation-robotics/annotations/`, or takes `changeset` to name one. Replies, updates and
  deletes of a staged annotation stay staged; `annotation_list` and `annotation_get` show it marked
  `staged`; `changeset_brief` lists it in `feedback` and the landing summary has an `Annotations:` line.
  It lands with the plan and is discarded with it. With no changeset active nothing changes, and a
  changeset made before reads as having no staged annotations. Format in `docs/CHANGE_MODELING.md`.

- **Adopting source references no longer conflicts across branches (#1382):**
  `changeset_adopt_source_references` amends the plan's existing change entries in place: no new
  change, no renumbering, no `lastSequence` or `modified` bump, no tombstone. Two branches adopting
  different elements into copies of one staged plan merge in git without a conflict (tested with a
  three-way merge); no side file was needed.

- **`changeset_verify` offers the built value for each divergence (#1325):** a divergent element or
  relationship (`sections: ["divergent"]`) carries `takeBuilt`: ready `model_update`,
  `relationship_delete` and `relationship_add` calls that take the built value. They are offered, not
  applied: the agent judges each divergence, activates the plan and makes the call. Description notes
  are never offered.
- **Land part of a plan, and scope calls to a milestone (#1388, #1389):**
  - `changeset_commit` and `changeset_commit_preview` take `ids`, `milestone` and/or `withSourceReference` to
    land only that part of a plan. The part lands as its own committed changeset (`<plan>-landed`) and the plan
    stays staged with the rest, recording each part in its metadata (`landed`); a plan whose base only the
    landing moved is re-baselined. Staged links between the part and an element it does not take cross the
    boundary: the preview lists them, and the landing refuses unless `crossing` is `include` (far ends land too)
    or `leave` (those links stay staged).
  - `milestone` (one or several) on `changeset_brief`, `changeset_verify`, `changeset_adopt_source_references`
    and `model_search`: the elements scheduled for it and what in the plan realizes, serves or composes them,
    followed transitively. Verify's verdict and counts are over that set, labelled, with the whole plan's in
    `wholePlan`; `model_search` lists the set paged, with a true total and why each element is in it.
- **`changeset_overlaps` compares staged changesets with each other; `dependsOn` lets one build on another (#1209, #1292):**
  - `changeset_overlaps` (a tool of its own, since it compares any number of changesets, not one against
    the model) lists each element or link two staged changesets both change, with the drift report's
    reasons read as "the later one landing over the earlier one", including links that end on an element
    another changeset changes and full-element updates that would silently replace each other's text.
    Each has a severity (`conflict`, `ordered`, `agrees`, `info`); for conflicts, `combined` says which
    fields each changed and what one update carrying both would need. It suggests a landing order and
    merges nothing. Counts are whole; `limit` and `offset` page the list.
  - `changeset_commit` with `changesets: [...]` reports how those changesets overlap each other, from
    the same comparison.
  - `dependsOn` on `changeset_create` and `changeset_update` names staged changesets a changeset builds
    on: their staged elements resolve as targets for `model_add` and `relationship_add` and in every
    read. Landing a changeset whose dependency has not landed is refused, unless the dependency lands
    first in the same `changesets: [...]` call (checked before anything lands). Discarding a dependency
    warns about its dependents.

- **`changeset_verify` says what it did not check (#1383, #1307, #1346):** a plan that changes only
  descriptions is no longer a verdict that reads like a pass: it says "Not checked: the plan changes
  only descriptions", and `descriptionOnly` lists what could be checked (each element's source files
  changed in the range, its symbols still in their files). A plan applied before its build (committed,
  or its adds already in the base) is said first in `verdictText`; those elements are not matched with
  themselves (`alreadyInBase`) but against the as-built changeset's new elements and source references,
  and are unverifiable when none names them. `changeset_adopt_source_references` reports planned
  elements with no source reference anywhere as `unreferenced`, with a `next` step, not "nothing to
  copy". With `ids` or `layers` the verdict and counts cover that subset, with the whole plan's in
  `wholePlan`.

- **`codebase_extract` takes `plan`, stages evidenced deletes and pairs plan coverage like verify (#1352, #1375, #1323):**
  - `plan: "<id or name>"` names the staged plan a `since` run is compared with, as `changeset_verify`
    takes `changeset`, so the agent no longer activates the plan and switches back. The active changeset
    is left alone and the as-built changeset is not made active. `since` still decides the purpose (the
    reconciled commit makes a reconcile, any other `since` a verification record that names the plan);
    `purpose` overrides.
  - Candidate deletes with unambiguous evidence in a `since` run (`file-deleted`, `symbol-missing`) are
    staged as deletes into the as-built changeset, with the relationships that name them, marked
    `origin: tier0, rule: candidate-delete:<evidence>` and listed in `staged.deleted`, so
    `changeset_verify` sees a planned deletion as done. Weaker evidence (`reference-never-matched`,
    `file-renamed`, `file-missing`), a candidate other elements still reference, and a bootstrap run's
    candidates stay `candidateDeletes` hints for the agent to check.
  - `planCoverage` pairs planned and as-built elements with `matchPlannedElements`, the matcher
    `changeset_verify` uses (id, name, then source file and symbol), so the two no longer disagree; a
    probable pairing says why.
- **Tier 0 on plain CommonJS and Electron code (#1320):** `codebase_extract` decided none of 338
  symbols on a CommonJS and Electron codebase. Tier-0 rules can now go by a symbol's `visibility`
  (read from the declaration and the file's exports, as project rules do), and a rule
  (`tier0_js_unexported_function`) rejects a function a `.js`, `.cjs`, `.mjs` or `.jsx` module does not
  export; exported functions stay for the agent to place. `module.exports.name = ...` and
  `exports.alias = name` now count as exports. (The `tier0_js_unexported_function` rule and
  the `ipcMain` card collector this entry added are removed again by #1492.) A module file is not made an element (a file is a
  source link, not an element).
- **`changeset_verify` no longer calls an as-built side staged from extraction's own cards "thin":**
  when most as-built elements were staged by hand from cards, a note says the as-built side is as wide
  as the cards and the unanchored relationships are for the agent to check in the code.
- **`changeset_verify` pairs planned and built elements through one matcher (#1318, #1348, #1429, #1253):**
  `matchPlannedElements` (`src/core/changeset-matching.ts`) pairs by id, then by source file **and symbol** as an
  exact match (the plan's name against the built symbol's name is a note, not a divergence), then by name, then by
  shared file (several in one file: the one whose description and name read most alike), then, when the plan names
  no file, by a like description: the last three are probable. A planned element whose source reference names a
  symbol the build's changed file declares (read from its text), but that extraction stages no element of its type for (a plain dict an object
  schema describes), is unverifiable (`declaredSymbol`: file and line), never missing, and its links with it; the verdict is never a clean `match` while one is open. A symbol several planned elements name is offered as probable. A
  missing element or link says when a missing source reference may be why, and to set `sourceFile` with
  `model_update`. `changeset_adopt_source_references` explains each id in `unknownIds` (`unknownIdReasons`) and its
  description says which matches it takes.
- **An empty reconcile lands (#1331):** a reconcile or bootstrap changeset with nothing staged lands as the
  record that the model matches the code it read. `changeset_commit_preview` says "0 changes: records that
  the model matches the code it read, and moves the drift baseline from X to Y", and the landing (MCP, and
  `dr changeset commit`) stamps the manifest. `codebase_extract` with `intent` or a named `changeset` creates a
  reconcile or bootstrap changeset even when it stages nothing; a verification record of nothing is still not
  made. `project_status`'s drift step no longer sends agents to `changeset_create` under the extraction's name.
- **Extraction from uncommitted code is recorded and warned about (#1330):** `codebase_index` lists the source
  files with uncommitted changes the index read (`index.uncommittedInIndex`, with a note; `state` stays `fresh`,
  since re-indexing would not change it). `codebase_extract` records those files, with content hashes, on the
  extraction record; the landing preview and result warn "Commit the code first, then land" while they are
  uncommitted, and a landing after they are committed as read stamps the commit that holds them.

- **`recorded` changeset status (#1171):** landing a plan moves the verification records that name it
  (`verifies`) to `recorded`, with no new tool. A recorded record is kept (committed to git with the
  plan) and no longer shows as staged work: `changeset_list` lists staged changesets by default and
  counts `recorded` ones (`status: "recorded"` lists them), `project_status` counts them apart from
  the staged ones so its `nextStep` never asks about one, and the viewer API reports
  `status: "recorded"` with `actions: ["discard"]`. Discarding a record stays an explicit move
  (`changeset_discard`, the viewer, `dr changeset delete`). Records made before this still read as
  they did. Documented in `docs/CHANGE_MODELING.md`, `/dr-plan` and the `dr_change_planning` skills.
- **`codebase_extract` `purpose` argument (#1370):** with `since`, `purpose: "reconcile"` or
  `"verification"` overrides the rule below.
- **Plans staged in other checkouts are listed and warned about (#1368):** `changeset_create` reads the
  staged plans in the project's other checkouts (worktrees) from the farm before it creates, and its
  result lists them (`siblingPlans`). When one has the same or a similar name, cites the same issue, or
  states a similar intent, the result carries `siblingWarning`; nothing is refused. `project_status`
  lists them under `checkout.siblingPlans` (paged with `list: "siblingPlans"`). When the farm can't
  list them (no project owns the folder, the registry failed), or a checkout or plan couldn't be read
  (`siblingPlansNotRead`), the result says so instead of showing none.

### Changed

- **`changeset_verify` reports `confidence` beside the verdict, and the verdict is deprecated (#1537):** the
  report names how far its evidence goes (`high`, `medium`, `low`, with the reasons: probable matches, items
  extraction can't see, items listed to check, a warning). `verdict` and `verdictText` still come, flagged by
  `verdictDeprecated`, and will be removed; the agent reads the lists and decides. `dr changeset verify` prints
  the confidence and marks the verdict deprecated. Confidence is also medium when extraction's blind spots
  weren't applied, and the change-planning skills read the evidence, not the verdict.
- **`changeset_verify` can read a landed plan against the code as it is now (#1465):** `against: {code: true}`
  reads the plan against the code graph, with no as-built changeset. A plan that has landed had no way to be
  verified, because extraction stages only what differs from the model and the plan's elements are in the model.
  The answer is evidence, not a verdict: for each planned element that names code, whether its symbol is in the
  code (in its file, or by name in other files, which it may have moved to, with the file listed) and its line;
  for each planned link, whether the code calls from one end's symbol to the other's, directly or through other
  symbols, with the path; and what could not be looked up, with why. A link that is not about calls can read "no
  path" and be right, and the answer says so. Needs the code indexed.

- **`changeset_verify` shows the call path between the ends of a link the build has no direct link for
  (#1464):** a planned link whose two ends are matched and name code used to read `missing` when the real
  call ran through an inner closure, a private helper, a dynamic import or a method on an instance, which
  extraction gives to a symbol no element names. Verify now asks the code graph (when an analyzer has indexed
  the code) for a path of up to five calls between the two symbols, reading what is declared inside a symbol
  as part of it. A link with a path leaves `missing` for the new `callPathsToCheck` list, with the path, and is
  not counted as missing or as matched: the agent reads the path and decides if it is the relationship the plan
  means. Without an index or an analyzer, a link stays missing and a note says the paths were not looked for.

- **The extraction guard (#1528, a #1492 follow-up):** `codebase_extract` refuses, at the staging write, any element
  add, relationship add or delete whose origin is not the agent's decision (`origin.by: agent`, or a Tier-1 answer
  the agent accepted with `acceptTier1`); a code path that stages from a rule or a model without the agent now
  fails there. A guard test (`tests/unit/mcp/extraction-guard.test.ts`) runs every shape of extraction with no
  decision and checks that nothing is staged, rejected, hidden or recorded. A `tier1.json` with `"mode": "stage"`
  or `"hide"` (written by an older CLI) now loads as `suggest` with a notice instead of being refused. Every run
  lists every project rule the agent kept under `interpret.keptRules`, including one that decided nothing this
  run (`decidedNothing`), so the agent re-checks it against the code.

- **Everything an agent reads now says the founding rule (#1463, #1492):** extraction is a head start whose
  rules and models only suggest, and the agent reads the code and the diff, decides every suggestion (in bulk
  where it judges that right) and fills what extraction couldn't see. Verify means the as-built record accounts
  for every change in the diff, settled by reading the code, and the report says what was checked, added or
  corrected, and couldn't be settled; what the tools can't see is listed for the agent to check, never counted
  as missing or drift. Updated to say so: the server instructions (still under the 4,096-character cap),
  `/dr-plan`, the `dr_change_planning` skill (Verify rewritten, a Bootstrap and reconcile section added) and its
  Copilot copy, the layer skills (the application layer's "what the code index does not report" notes and the
  per-layer completeness checks), `dr_codebase_memory`, the architect, advisor and extractor agents, the
  deprecated `/dr-map`, `/dr-sync` and `/dr-verify`, the `codebase_extract`, `changeset_verify` and
  `codebase_verify` descriptions, `project_status`'s as-built and unreferenced-file steps, `dr analyzer
classify --help`, and the next steps a `codebase_extract` run gives (cards are only the declarations the index
  reports: read the code for what none shows). The copies `dr upgrade` installs refresh on the next upgrade.

- **The central process logs what a farm listing cost (#1436):** each farm scan logs one line (failed scans too) with its time, how
  many changeset statuses came from the mtime cache and how many `metadata.yaml` files it read
  (`[Farm] listed 9 projects in 4 ms (changeset statuses: 270 cached, 0 read)`), so a slow page load can be
  diagnosed from the log. On a 9-project, 270-changeset fixture (400 KB `changes.yaml` each) one scan takes
  119 ms cold and 4 ms warm, where parsing every changeset took 12.4 s; six concurrent requests take 3 ms
  warm, where six unshared scans took 72.7 s. Response shapes are unchanged.

- **Relationships and deletions are suggestions the agent accepts, not staged by extraction (#1492):** under
  the founding rule (agents interpret everything), `codebase_extract` no longer stages a relationship from a
  CBM edge (a call, a usage, a `tests` link inferred from a test file's name or through a rejected symbol) or
  a delete from evidence (`file-deleted`, `symbol-missing`). Links come back as `suggested.links`, each with
  its evidence (the edge, up to three call sites, the best resolution confidence and how it was resolved),
  totals by edge and predicate, and the page's call for the rest (`list: "suggestedLinks"`); deletions stay
  `candidateDeletes`. The agent accepts them in bulk as its own decision with `acceptLinks` (by `edge`,
  `predicate`, `files`, `source`, `target`, `minConfidence`, `keys` or `all`) and `acceptDeletes` (by
  `evidence`, `files`, `ids` or `all`); what it accepts is staged with origin `{by: agent, suggestedBy:
edge:CALLS}` (or `candidate-delete:file-deleted`). `reject` works on a suggested link as before, and
  `changeset_verify` lists a planned link or deletion extraction suggested and nobody decided under
  `suggestedToCheck`, not as missing or not done.

- **Elements are suggestions until the agent decides (#1492):** DR interprets everything through the
  coding agent, so Tier 0, the node mapping (routes included) and Tier 1 no longer stage, reject or
  hide anything. A Tier-0 `decide`, `reject` or `narrow` is a `suggestion` on the card
  (`{as, rule, confidence, source}`, kind `suggested` or `narrowed`); a bootstrap or `since` run stages
  an element only for the agent's decision: a `decide` item, a project rule, `model_add` or
  `acceptTier1`. Every run starts with `interpret`: counts of suggestions by source and rule, what the
  agent's kept rules decided (to re-check), and how to start.
  - `decide` takes `as: "suggestion"` (with `where` or `card`): the agent's decision to accept each
    covered card's own suggestion, in bulk. `where` gains `suggestedBy` (the suggesting rule, a regular
    expression), `suggestedAs` (`api.operation`, `none`) and `confidence`. It can't be kept.
  - A `none` rule now always decides what Tier 0 suggested; `overrideTier0` is read and ignored, and
    `ruleWarnings` says how many suggested elements a rule overrode. `tier0Kept` is gone from the
    run and from `codebase_verify`'s `rules` block.
  - Tier 1 has no stage or hide mode and no `debug.applyNotElement`: its answers are hints with their
    confidence, the accept band first and the not-element band last. `acceptTier1` is the agent's own
    decision to take the accept band it was shown. `tier1.mode` is always `suggest`; `"mode"` in
    `tier1.json` is still read. `unchanged.tier1NotElement` and `list: "tier1NotElementCards"` are gone.
  - Removed the `tier0_js_unexported_function` rule and the `ipcMain` card collector
    (`cards/ipc.ts`, `IpcHandler` cards, `ipcPartial`): no rule reads CommonJS, and DR does not read
    Electron at all. The agent finds IPC handlers from the code and the graph's evidence.
  - What extraction would refresh on an element the model already has (source references, facts,
    description) is a suggested update too: listed under `suggestedUpdates` (id, symbol, file, fields,
    suggestion) and counted in `interpret.suggestions.updates`, never staged. A `decide` item with
    `as: "suggestion"` over those symbols (`where: {files...}`) is the agent's decision to accept
    them, in bulk.
  - A preview counts what the agent's decisions would stage; the budget has no `decidedByTier0` or
    `hiddenByTier1` parts. `codebase_verify` still compares what the rules suggest with the model, and
    stages nothing. Relationships, `tests` links and candidate deletes are the entry above.

- **`tests` links the code graph can't confirm are for you to check, not drift (#1413):** `codebase_verify`
  lists the testing layer's model `tests` links that extraction can't confirm under
  `relationships.tests_to_check` (replacing `relationships.in_model_only`), each with a reason (target type
  unreachable from code, such as a product feature; a spec that drives a page; an indirect call), and a
  `tests_to_check_note` saying what checking means: is the link accurate or an extraction miss, and once
  it is, is a test missing or was it not needed. They don't count against the layer's `in_step` status, the
  list stays until the model changes, and there is no `gap_accept` for them. `changeset_verify` does the same
  for planned `tests` links the build doesn't show (`testsToCheck`, not `missing`).

- **`changeset_commit` is an ordinary write tool: no dialog, no `confirmToken` (#1419, #1256, #1367).**
  It lands when the user asks in the conversation; git and the pull request are the gate. The
  confirmation dialog, the token (its HMAC, expiry and single use) and the
  `anthropic/requiresUserInteraction` flag are gone: the token's hour ran while the person was still
  reading the prompt that was meant to confirm it. `changesets: [...]` lands several in order and
  stops at the first refusal, with one summary of each changeset's counts and overlaps. The result
  names the files to commit (`filesToCommit`: the model files, `manifest.yaml` and each changeset's
  folder) and the branch it landed on; `project_status` warns (`changesets.untracked`) when a
  committed or recorded changeset's folder is untracked in git. `changeset_commit_preview` stays as a
  read-only dry run with no token. Changeset-only (DrBot) sessions still can't land (the viewer's
  Apply is their route), verification and upgrade records are still refused, and a validation error
  still refuses the landing. Reverses the 2026-11-09 "always elicit" ruling.
- **The branch sits beside the checkout key in every result (#1422):** `main` is the farm's key for a
  project's primary folder, whatever branch that folder is on, so results now carry `branch` beside
  `checkout` (null when detached), read at call time, and under `_meta["dr/checkout"]`. A landing names
  it too: `changeset_commit_preview` returns `landsOn`, the confirmation summary leads with it, and
  `changeset_commit` returns `landedOn` ("Landed on branch X in checkout main"). `review_open` returns
  `branch`. The `checkout` key is unchanged.
- **`codebase_extract` picks the purpose of a `since` run by rule (#1370):** with no plan active, a
  `since` equal to the manifest's `reconciled` code commit makes a reconcile; any other `since`
  makes a verification record (never landed), and the result's `purposeNote` says which plan it
  verifies (the one staged plan) or that it found none. Before, every `since` run with no plan
  active was a reconcile, so a branch's build could be landed as if it reconciled the whole model.
  With a plan active the run is still its verification record. Pass `purpose: "reconcile"` to
  reconcile from another `since`.

- `codebase_extract` picks better subjects for `tests` links (#1412, #1443). A test's calls into its
  own package win over calls elsewhere, and a name match in another package alone (a
  `packages/render/test/render.test.ts` and an `apps/render-gpu/render.py`) is no longer a link. A
  helper that three or more test files call, none named after it, is not their subject (listed in
  `testLinks.sharedHelpers`). When a test's calls reach only symbols a rule rejected, they are
  followed to the element that owns the rejected symbol's file (or, with no owner, the few
  elements the symbol calls), with origin rule `edge:TEST_CALL_VIA_REJECTED`. Each test file still
  unwired lists its `candidates` for the agent to check and wire. A test folder with no source of its
  own package (`service/tests/test_orders.py` for `lib/orders.py`) no longer links by name alone.
- `codebase_extract reject` takes `{files, predicate}` to reject a file's relationships of that
  predicate as a group, such as `{files: "packages/render/test/**", predicate: "tests"}`. It covers
  the links extraction staged, not ones already in the model, and takes no `keep`.

- `changeset_brief`'s unwired count covers only the links an element of its type is expected to
  have: marked required or high-strength in the catalog, or carried by an existing element of the
  type in the model (issue 1293). The other catalog triples are an `optional` count, listed only
  with `unwired: "full"`, so `sections: ["unwired"]` lists the expected links first and stays small
  on a large changeset. An updated element whose type and relationships the change leaves alone has
  its unwired links counted apart as `preexisting`, not in the headline (issue 1442). The server
  instructions, the `dr_change_planning` skill and `/dr-plan` say the same. The layer rules have no
  structured form yet, so rule-backed links are not marked separately.

### Fixed

- **`changeset_verify` sized results stay within their 40 KB target (#1554, #1553):** the page-size search measured a
  page without the `sized` note added afterwards, so a page that just fit came out over. The verify tool tests now run
  in the CI smoke suite.
- **changeset_verify keeps its answer near 40 KB with its `sized` note counted:** the page size was chosen from the report alone, so the note pushed an answer that just fit over the target.
- **`codebase_verify` matches a `tests` link the file-name rule infers once the model has it (#1468), and lists
  one an accepted gap says is absent (#1469):** a test case wired to the element its file is named after (the
  link extraction proposes from the file name) used to turn from "in the code only" into "to check" the moment
  it was added, because extraction skips a case that is already wired and verify had nothing to match it
  against. It is now `matched` (edge `TEST_FILE_NAME`). An inferred link that an `accepted_gaps` entry on the
  test case covers (outgoing, `tests`, the target's type) is listed under the testing layer's
  `relationships.accepted_gaps` with the gap's reason, who decided it and in which changeset, and is no longer
  one of the in-code-only differences. The decision stays the agent's, and it stays visible.

- **The plugin's `dr-architect` can index, extract and verify (#1462):** the subagent `/dr-plan`'s verify step
  starts could not stage an as-built changeset, because `codebase_index`, `codebase_extract` and
  `codebase_verify` were not in its tools. The plugin copy now lists them. The source list is also DrBot's
  allowlist and is unchanged, so DrBot still leaves extraction to the user's own session.

- **The full `npm test` passes again, the 0.10.0 release gate (#1522):** the unverifiable-classification tests
  shared one temp root across `--concurrent` tests; the change-planning tests asserted the pre-founding-rule
  wording of `/dr-plan` and its skills and now check the new guidance (the agent decides every suggestion, reads
  the diff and verifies by reading the code); the shipped-entries table records the integration files #1503
  changed; the conversation, streaming and DrBot launch chat tests no longer start a chokidar file watcher per checkout (it stalled the event loop for
  seconds under `--concurrent`; they pass `watch: false` to the test farm server); the model's workflow step
  "Agent reads the cards and decides" has an id that matches its name. `tests/unit/mcp/server-instructions.test.ts`
  is in the CI smoke suite, so the 4,096-character cap on the server instructions is checked on every PR.

- **A `codebase_extract` re-run on a large changeset can finish, narrow, and say how to go on (#1423):**
  a re-run into an extraction changeset (to get suggested links for the elements you added) read the
  whole range again, hit its 100 s budget and staged nothing, and refused a narrower `layers` because
  the changeset holds its run's. Now `forAdded: true` reads only the source files of the elements added
  since the run (not those the run staged), `files` narrows to files, folders or globs inside the range,
  and `layers` may name fewer layers than the run had. A narrower pass keeps the run's own `since`,
  `layers`, cards, candidate deletes and suggested links as they were (`scope.narrowed` counts the links
  outside the pass), and `forAdded` with nothing added says so without reading anything. A run that
  passes its budget now says how far it got, what scope it was reading (true totals), that nothing was
  staged or recorded, and the exact calls that continue (`forAdded`, one layer, one folder).
  The budget is now checked inside the long stages too (between symbol labels and the edge and file-fact
  reads), `detect_changes` (the slowest step on a large range: 62 s of an 86 s run) gets at most half of
  what is left and otherwise the changed lines stand in for it, said in `scope.changedSymbols.fallback`,
  and a timeout lists the stages it finished and when. With a 30 s budget a run that reported after 86 s
  now reports at about the budget.

- **`codebase_extract` with `since` stages only the tests the range changed; planned test sketches are
  not duplicated (#1364, #1255):** a test case of a touched file that the range's lines did not
  change is left alone (counted as `untouchedTests` in the run's budget), so `changeset_verify` no longer reports every
  test of the file as an unplanned change. A test whose title is suffixed or prefixed by a planned
  `testcasesketch`'s name (or the symbol it names in the file) becomes an `ambiguous` card naming that
  sketch instead of a duplicate add. `changeset_verify` pairs a planned test sketch that names only a
  test file with the per-test sketches built in it, as a group. Rejecting a staged element by its
  id unstages that element only when another element names its symbol, and records nothing.
- **`codebase_extract` no longer stages relationships from name collisions (#1326):** a field write
  or usage the index resolved by name (`WRITES`, `USAGE`, or a `unique_name` / `suffix_match` call)
  onto a member of a class (`Xform.pts`) is staged only when the caller's file imports the class or
  its file, calls or names it, or sits in the class's own file; a call resolved through types or imports
  (`lsp_*`, `import_map`, `same_module`) is still believed. The rest is listed under
  `unchanged.weakCallPairs` (reason `name-matched` or `member-of-unreferenced-class`, paged with
  `list: "weakCalls"`) as hints to check against the code; `unchanged.weakCalls` is their count. A
  call from a component to an application service keeps its direction, service `serves` caller.
- **`changeset_brief` intent and gaps (#1329, #1391, #1392):** an added requirement, feature or capability
  that realizes, satisfies or supports a goal or outcome, added or not, now anchors the intent trace, and
  an added goal or outcome ends it, so a bootstrap that writes its motivation, business and product layers
  in the same changeset reports traced elements. An accepted gap the plan wires anyway is listed under
  `gaps` as `contradicted-accepted`, with the `gap_reopen` call. Peer-pattern gaps skip elements marked
  `external` or `headless` (`type`, `kind` or `role` attribute) and connections that two or more elements
  of the type have accepted as absent. The path shown for a traced element prefers realizes, serves,
  satisfies, supports and composes chains to a route through a shared neighbour.

- **`changeset_verify` says what it can't see instead of calling it missing (#1371, #1374, #1351, #1319):**
  against an extraction, these planned elements are unverifiable with a reason, not missing or
  "deletions not done", and stay out of the verdict: an add whose source file declares its symbol but
  the range didn't change it ("exists, unchanged in the range", checked against the file at the start of the range); a delete of an element with no source
  reference; a data-store collection that is not a table (a file); and an element sourced to a language
  the code index doesn't read (shell scripts), whose files `extraction.unindexedFiles` and a note list,
  with the instruction that the agent extracts, models and verifies them by reading the code.
  The evidence is the file's text, never the code graph.
- `codebase_extract` reads routes a server routes by hand: method and path comparisons inside an
  `http.createServer` handler, and route tables or anchored regexes (`matchRoute` over a ROUTES
  table) where the path is readable. A hand-routed file it could only read in part is listed under
  `handRoutesPartial` for the agent to check, never counted as routes missing (#1321).
- URL strings in test files, `ANY`-method URLs nothing handles, and text that only looks like a path
  (JSX's `/>`) are no longer routes this code serves, in extraction, `codebase_verify` and endpoint
  discovery. They stay as unhandled cards at most (#1321, #1303 C1; the ADR-detection and `rows_refs`
  parts of #1303 stay open).
- Extraction reads `operationId`, `summary` and `tags` from a Hono `createRoute` (or OpenAPI route
  object) definition. Where it can't read one it stages a placeholder to keep the element valid, records
  it as one, and `changeset_verify` reports the plan's value as unverifiable instead of divergent (#1349).
- `codebase_verify` lists an operation sourced to a code file the analyzer reads no route from (a
  hand-written router, a regex) as not checked, whether or not the file still names its path, and
  says what to check by hand. It is no longer drift. Hand-routed routes are read in verify too (#1321).
- `codebase_extract` now gives exported TypeScript consts a card (#1344): `export const projectListHandler = ...`, and `React.forwardRef(...)` and `memo(...)` components, which the graph labels Variable and extraction never read. Primitive constants and module-private consts are still not cards.
- Exported React hooks and components get cards narrowed to UX types (#1381, #1344): `useX` to `ux.dataconfig`, `ux.stateaction` or `ux.statepattern`; a function returning JSX, or a `forwardRef` or `memo` const, to `ux.view`, `ux.subview`, `ux.librarycomponent`, `ux.librarysubview` or `ux.actioncomponent`. The callbacks declared inside one are rejected as `nested-in-react-unit` unless a rule or a `decide` item says otherwise. Tier-0 rules can match a declaration's `shape` (`exported`, `react-hook`, `react-component`).
- `changeset_discard` and the viewer's discard refused a recorded verification record; they take it.

## [0.9.0] - 2026-11-25

**Specification Support:** v0.16.0

This release works through the friction agents met using DR's tools (milestone "Tool ergonomics").
Changeset and model reads are compact by default and page, with true totals. Write results lead
with counts, group failures by cause and report a re-sent item as unchanged. A landing no longer
loses writes staged into it, and a landing that fails rolls back cleanly. The model is checked
against the spec it declares. `codebase_extract` indexes first, and its rules no longer override
what Tier 0 staged unless they say so. The central server and viewer stop stalling, notice a CLI
upgrade, and keep tests away from the user's farm. It carries spec 0.16.0.

Read before upgrading: a kept `none` rule needs `overrideTier0: true` to keep rejecting what Tier 0
stages (see Changed, #1424); writes refuse a type or relationship the model's declared spec lacks,
so run `project_upgrade` first on an older model (#1411); and upgrading a model to spec 0.16.0
rewrites application interfaces' `protocol` REST and HTTPS to HTTP (see Changed).

### Added

- **Application interface protocol advice (spec 0.16.0):** validation warns, never errors, when an
  application interface's `protocol` is outside the recommended vocabulary (HTTP, MCP, GraphQL, gRPC,
  SOAP, JSON-RPC, WebSocket, SSE, AMQP, MQTT, Kafka, NATS). REST and HTTPS are written HTTP, a known
  protocol in another spelling gets its own, and the fix names `dr update --attribute-patch`.
- **`dr changeset show [changeset]` (#1219):** shows one changeset by name or id, whatever its state
  or purpose (a staged plan that isn't active, an upgrade record, a committed changeset; the active
  one when none is named): status, purpose, allowed actions, its description as written and one line
  per change, as `changeset_show` lists them. `--json` returns what `changeset_show` returns with
  `detail: "summary"`, every change on one page: both are built by `changesetShowView`. `dr upgrade`
  points at it for its drop record instead of a `changes.yaml` path.
- **`project_status` `task` (#1301):** `plan`, `review` or `reconcile` says what the session is for.
  While planning or reviewing, code drift and the code index are said in `nextStep.info`, not made
  the step: a review goes to the staged plan (`changeset_brief`, then `review_open`). Without a
  task, a drift step says how to ask for the other.
- **`project_upgrade` `upgradeIntegrations` (#1252):** with `apply`, brings the per-project
  integration files (`.claude/` from `dr claude install`, `.github/` from `dr copilot install`) up to
  this dr when an older dr installed them, as `dr upgrade` does, even when the model is current.
  Files at this dr's version are left alone, edits and all.
- **`dr serve` test mode** (#1376): `--state-dir <dir>` runs an isolated process for a test suite
  on a farm of its own (the user farm is refused): its record, token and log in `<dir>`, no viewer
  sweep, `--port` exact. `--token-file <path>`, taken only with `--state-dir`, gives it the token
  the suite chose, from a file the user owns that no one else can read (mode 600), so every call
  stays authenticated. `--no-sweep` skips the start-up sweep. `--foreground --json` prints one
  ready line on stdout (pid, port, url, farm, and each project with its checkout keys) and sends
  the log to stderr. `--status` and `--stop` take `--state-dir` too. `dr visualize --no-auth` and
  `--token` stay refused, and now say where to go instead.
- **project_status** names the dr server process that answered (`server.pid`, `server.startedAt`),
  so after the dr tools reconnect an agent can tell whether it restarted (#1362). The server
  instructions say to call project_status again after a reconnect.
- **changeset_commit_preview** says which CLI version the landing stamps (`cliVersion`) (#1427).
- **`migration.kind` (#1435).** `project_status` (`spec.migration.kind`) and `project_upgrade`'s
  preview (`migration.kind`) say `manifest-only` when the pending migration changes nothing in the
  model but `spec_version` in `manifest.yaml`, as an additive spec release does, so the agent can
  tell the user that plainly instead of asking them to judge a preview. The preview reads it off
  its rehearsal of this model, `project_status` off the migration steps.
- **Lay out an earlier dr's model files on their own (#1439).** `project_upgrade` with
  `relayout: true` and `dr upgrade --relayout` lay out every element file an earlier dr wrote (long
  strings folded at 80 columns) or prettier laid out, as this dr writes them, data unchanged: a
  previewed step of its own, on a model already on this spec too, to commit apart from any plan.
  Without it, an upgrade only counts those files (`relayout` in the result, a line in
  `dr upgrade`'s output), since it writes no model file whose data does not change.
  `changeset_commit_preview` names the files a landing would lay out anew and says to run the
  relayout first, on its own, and commit it apart from the plan, so the plan's pull request shows
  only its own changes.
  `cli/scripts/relayout-model-files.ts` now runs the same code.
- **Retry a list (#1296):** an element or relationship sent again as it is there comes back
  `unchanged`, counted and never listed, so a list can be sent again after a partial failure. One
  sent with other content is refused, naming what differs. A repeat within one list is a
  `duplicate`. The single form of `model_add` answers `unchanged` too, and so does `model_update`
  when the element already matches (nothing is staged). A delete sent again after the changeset
  removed the element or relationship, or unstaged its own add of it, is `unchanged` too.
- **`relationship_delete` takes a list (#1372):** `relationships: [{source, target, predicate?}]`,
  or a `file`. The removals are staged, and adds this changeset made unstaged, in one write; the
  result is counts with failures grouped by cause.
- **`model_delete` takes a list (#1426):** `ids: [...]`, or a `file`, with the call's `cascade`,
  `force` and `dryRun`. Ids in the list never block one another as dependents.
- **Insert a workflow step (#1396):** `model_add`'s single form takes `after` and/or `before` for a
  `product.workflowstep`. It gets its place's sequence, joins the workflow, takes over the `flows-to`
  hand-offs it splits, and the later steps are renumbered where they collide.
- **One source location at a time (#1260):** `model_update` takes `addSourceLocation` and
  `removeSourceLocation` (`{file, symbol?}`), keeping the element's other locations and provenance.
- **Allowed predicates in a refusal (#1354):** a relationship the catalog refuses names, first, the
  predicates it allows between the two types in both directions.

### Changed

- **Upgrading to spec 0.16.0 rewrites application interface protocols** (Context Studio 43f52ae5):
  `protocol` REST and HTTPS become HTTP, and `interfaceType` is set where the old value says it (api
  for REST, gRPC, GraphQL, SOAP and WebSocket; message-channel for AMQP). HTTP and HTTPS leave
  `interfaceType` unset, since an HTTP controller may serve pages; an `interfaceType` already set is
  kept. This step changes model files, so its migration is not manifest-only.
- **A changeset's intent is markdown, and called `intent` (#1210, #1433):** `changeset_create` and
  `changeset_update` take `intent`, the name the server instructions and skills use; `description`
  still works, and a call giving both with different values is refused. `dr changeset create` takes
  `--intent` (`--description` still works). The tool schemas, the CLI and the viewer API
  (`docs/api-spec.yaml`) say the description is markdown, and the planning skill, `/dr-plan`,
  `/dr-changeset` and `docs/CHANGE_MODELING.md` show the shape to write (intent, **In scope**,
  **Done when**). `dr changeset list` shows its first line.
- **`dr changeset staged`, `diff` and `preview` take a changeset name (#1219):** they read the
  changeset named, in any state, instead of ignoring the argument; unnamed, they read the active
  one as before. An unknown name fails.
- **`project_status` lists 5 changed source files, not 15 (#1251):** `changedSourceSummary` and
  `uncommittedSourceSummary` count every changed file per folder (the first five folders, with
  `folderCount`) and the elements that reference them per layer; `list` still returns every file.
- **`project_upgrade` reports the per-project integration files (#1252):** for each, what its
  upgrade would change, and for `.claude/` which installed files the dr plugin also carries (its
  skills, `/dr-plan`, two agents: they load twice) and which only the project's files carry (the
  other commands, `dr-extractor`), so removing `.claude/` is no longer called safe when it isn't.
  An upgrade is pending only when the installed version is older, as `dr upgrade` decides, and the
  files edited here that it would replace are named. The note no longer says there is no tool for
  the Copilot files. `integrations` in the answer is now an object, one entry per integration and a
  `note`, where it was a string.
- **The old active-changeset marker (#1273):** clearing the active changeset leaves an empty
  `.dr/active-changeset` instead of none, so `documentation-robotics/changesets/.active` restored
  from git never makes its changeset active again. `project_status` reports an old marker still on
  disk or in git (`changesets.legacyMarker`: whether git tracks it, whether it decides the active
  changeset) and says to commit its deletion. `dr upgrade` and `project_upgrade` name the old file
  in their plan and remove it when applied, saying to commit the deletion. When the checkout has no
  marker in `.dr/`, the changeset it names becomes active only if it is still staged; one that
  landed or is gone is reported (`stale`) and nothing is made active. The planning skill and `/dr-plan` say the active
  changeset is per checkout, so a reviewer opens a PR's plan by name.
- **Behaviour change, codebase_extract rules and Tier 0 (#1424):** a project rule that says `none`
  no longer takes a symbol Tier 0 decided as an element. Such symbols stay Tier 0's and are staged,
  unless the rule says `overrideTier0: true`, a new key on `decide` items and on rules in
  `documentation-robotics/extraction-rules.yaml`. A Tier 0 decision that can't be staged (a
  needs-attributes or ambiguous card) is still the rule's. Every run and preview leads with
  `ruleWarnings`: per rule, how many such symbols it matched (left to Tier 0) or took (with the key),
  by type.

  **Migration:** this applies to rules already kept in a project's file. A kept `none` rule that
  relied on removing what Tier 0 decided (a fixture folder's routes, a test folder's test cases)
  now leaves those symbols staged. The first run after upgrading names each such rule in
  `ruleWarnings` ("To keep rejecting these N symbol(s), add overrideTier0: true to rule '<name>' in
  documentation-robotics/extraction-rules.yaml"). Add the key to
  that rule and commit the file, or narrow the rule's `where` if it was never meant to cover them.

- **Bundled spec:** two Context Studio landings (spec 0.16.0). A coverage target may
  cover an application function, and an application interface gains `interfaceType` while its
  `protocol` becomes optional open text.
- **Tier 0:** a Spring `@RestController` typed as an application interface gets
  `interfaceType: api` and `protocol: HTTP`, where it got `protocol: REST`. A plain `@Controller`
  gets `protocol: HTTP` and no `interfaceType`, since it may render pages.
- **Skills:** the application layer skill writes interfaces with `interfaceType` and the new
  protocol guidance, and the testing layer skill lists a coverage target covering an application
  function.
- **Write results, summary first (#1295):** `model_add`, `relationship_add` and `model_update`
  lists answer with `total`, `counts` and `attentionTotal`, then `causes`: every item that needs
  attention grouped by what is wrong, each with its true count. One missing target named by 123
  relationships is one cause of 123, not 123 entries. Items are listed by position up to `limit`
  across the causes (one of every cause first); `limit` caps the causes listed too, and `causesTotal`
  and `notListed` count the rest. This replaces
  `attention` and `attentionNotListed` in these tools; `codebase_extract`'s decide and reject lists
  keep them.
- **Id notes once (#1302, #1415):** a list's id-derivation notes (dots and slashes as word breaks,
  a digit prefix, a shortened id) are no longer attention items. `idNotes` says each rule once with
  a count and five sample ids; `verbose: true` keeps the note on each item.
- **A hand-set source file is manual (#1260):** `model_update` with a `sourceFile` the element
  doesn't reference and no `sourceProvenance` gives it `manual`, where it kept `extracted`. The same
  file keeps the element's provenance. `sourceFile`'s description says it replaces the locations.
- **Compact changeset reads (CLI 0.9.0 milestone):** the reads below are compact by default, narrow
  by layer and type, and page with `limit` and `offset`: `page` gives the true total and `more`
  names the exact call for the next page (`nextPageHint` with the caller's arguments in
  `core/paging.ts`, `elementFilter` in `core/element-filter.ts`). A read never stops short without
  saying so: a layer or type that is not one is named (it keeps nothing), and a part cut outside the
  pages names the call that lists it whole.
- **`changeset_list`** lists the staged changesets by default, newest first, and counts every
  changeset by status; `status: "committed"`, `"discarded"` or `"all"` lists the others. 50 a page.
  (#1250)
- **`changeset_show`** is compact by default: totals per operation and per layer, and one line per
  change (`#12 update api.operation.list (attributes.summary)`, `#13 relationship-add a --serves--> b`,
  with who decided it in brackets). `layers`, `types` and `operations` narrow the changes listed,
  and every form pages (200 lines, 100 summary entries or 25 full changes a page). `detail: "full"`
  is the old default, now paged. (#1257, #1294)
- **`changeset_impact`** lists the reached elements' ids by layer by default, with `reachedByLayer`
  counting everything reached per layer and type; `detail: "full"` gives each with how it was
  reached and its files, 50 a page. `limit` is the page size's name, as on the other reads;
  `maxElements` still works. (#1284)
- **`changeset_unstage`** reports what it removed as counts per operation and one line per change,
  the first 25 of each unstage, the rest counted. Past 25 it names the exact `changeset_brief` call
  (the delta since the revision before the write) that lists every removed change, a page at a time
  (the delta's `unstaged` list now pages with its other lists); `detail: "full"`
  returns each removed change as an object, as before. (#1299)
- **`changeset_brief`:** every top-level block of the compact brief is a section: `summary`,
  `byLayer`, `reach`, `changesByType` and `neighborFiles` join the others (#1281). `types` narrows
  the sections like `layers`, both together when given (#1294). With `ids`, an element lists the
  staged relationships into it from changed elements the answer leaves out (#1258), and ids the
  plan does not change come back in `unchanged`, a card each, as the plan leaves them, paged with
  the other lists (#1395). The drift is named once: the `changeset` section leaves it out when
  `drift` is asked for, and keeps it compact otherwise, saying `sections: ["drift"]` lists what the
  compact form leaves out; the drift section's base-change lists page with the answer's other lists
  (`driftLimit` and `driftOffset` still page them apart) (#1373). `changesByType` names the call that
  lists a type's every id when it shows only the first. `limit` is now the most a page holds: the
  page also stays near `targetBytes`, and says when it holds fewer than the limit, so `limit: 40` on
  a large unwired listing no longer returns 73 KB (#1334).
- **`model_search`:** `excludeLayers` and `excludeTypes` leave layers and types out (#1283);
  `fields` adds descriptions and attribute values to what is searched, staged elements included,
  and `match: "all"` or `"any"` matches the query's words apart (#1390). The closest results come
  first (an exact id or name, more words, then name and id hits before description hits), as
  compact entries 50 a page with the true count and counts by layer and type; `detail: "full"`
  gives the whole description. When the query matches only with a field not searched (its words
  split between name and description, say), the answer says how many and which `fields` finds them.
- **`model_show`** takes `ids: [...]` to read several elements in one call: a compact card each
  (name, first sentence of the description, change status, connections as `predicate → id` lines,
  five per predicate and direction with the rest counted), or with `detail: "full"` each as `id`
  returns it, paged; ids not in the model are listed in `notFound`. (#1395)
- **`model_trace`** already honoured `limit` on every list on main; a test now holds it to that for
  `changedEdges` (#1299).
- **Skills:** the change-planning skill reads the plan with the compact `changeset_show`, and
  orients with `model_search`'s `excludeLayers` and `fields` and `model_show`'s `ids`.
- **`codebase_extract` indexes first (#1347):** when the code is not indexed, the index is stale
  (or holds no code), or an index run is in flight, a run starts or joins the index run and waits
  for it within its own time budget (at most half of it, and never past 48 seconds), then extracts.
  `index.indexedFirst` says why, the job and how many seconds it took. A run that outlasts the wait
  is left running, and the error says how to wait for it (`codebase_index` with `status: true,
wait: 30`) before calling again. A preview never indexes (it changes nothing), nor does a page,
  view, list or reject-only call. The index is judged once per call. The new `autoIndex: false`
  keeps the old refusal.
- **`.cbmignore` stays out of the working tree's git view (#1300):** with no `.cbmignore` at the
  codebase root, `codebase_index` and `dr analyzer index` write DR's own and hide it from git
  through the repository's local exclude (`.git/info/exclude`, in no commit, shared by every
  worktree), so a read-only run leaves the tree as git saw it and a frozen review tag never has to
  move. The exclude entry is written first, so a failure to write it leaves no untracked file.
  `ignoreFile` says nothing needs committing (`excludedBy`). Whose file it is goes by DR's heading
  alone: a `.cbmignore` the developer tracks, or wrote, is never edited, in any worktree, and
  `ignoreFile.missing` lists the lines it lacks for the developer to add and commit (`git add -f
.cbmignore` while untracked, since the shared exclude entry hides it); `dr analyzer index` warns
  with them. An untracked `.cbmignore` an older DR wrote is hidden the same way. `codebase_extract`'s
  folder suggestion and the planning skills ask for lines the developer adds to be committed the
  same way, so every checkout indexes the same files; the server instructions and skills no longer
  say to commit DR's own file.

### Fixed

- **A landing never loses a write (#1437):** landing a changeset holds its lock from the read it
  lands to the save that marks it committed. A write staging into it either lands with it or is
  refused, naming the changeset: at once while it lands, and as landed after. Writes were saved over
  before, and reported success. Taking a base snapshot and re-baselining take the same lock and
  re-check that the changeset is staged, so neither saves `staged` back over a landing.
- **No fall-through after a landing (#1437):** after the active changeset lands (by
  `changeset_commit`, `dr changeset commit` or the viewer's Apply), writes are refused, naming it,
  until a changeset is created (or another staged one activated), or `changeset_deactivate` (`dr changeset deactivate`)
  says writes go to the base model. They used to go to the base model silently. The landing records
  this before it marks the changeset committed, so no write slips through while it finishes, and a
  failure to record it fails the landing. A marker naming a committed changeset in a fresh clone
  still reads as no active changeset (#1218). Activating a landed or discarded changeset is refused:
  it used to mark it staged again, reopening it.
- **A rolled-back landing leaves nothing behind:** when a landing fails and rolls back, the files
  and folders it created where nothing was (a type's first file, a layer's first folder) are
  removed, and nothing else: a base file the save renamed for letter case (`Goal.yaml` to
  `goal.yaml`) gets its name and content back, and a file something else wrote meanwhile stays.
  `relationships.yaml` is put back as it was (it was not backed up), and a changeset the landing had
  already marked committed is staged again. Before, the model kept the created files and the
  landing's relationship rows, and the changeset read as landed though its changes were not.
- **Still writing? (#1437):** the landing summary (`changeset_commit_preview`, with `stillWriting`,
  and `changeset_commit`'s dialog), the `dr changeset commit` prompt and the viewer's changeset read
  say when something writes into the changeset now, or another writer staged into it in the last 30
  seconds: another MCP session (an agent's writes count when the person presses Apply, though one
  process serves both), the viewer, or a `dr` command. The caller's own writes don't count.
- **An already-landed changeset (#1441):** `changeset_commit_preview` (and `changeset_commit`) on a
  committed changeset answers `already-landed`, with when it landed, its files (named as the model
  names them, `application_function.yaml`) and whether git has them, instead of an error that read
  as if the wrong changeset was named.
- **`codebase_extract`'s shortened lists can all be read in full.** `acceptedGaps.contradicted`,
  `unchanged.tier1NotElementCards`, decision records' `retired` and `rules.decided` named a
  `list: "contradictedGaps"`, `"tier1NotElementCards"`, `"retiredDecisions"` or `"rules"` call that
  the tool's schema refused. `list` now takes all four, and a list's hint can only name a list
  `list` accepts.
- **An empty or unreadable index never reads as fresh (#1345):** a codebase-memory-mcp answer
  without node and edge counts used to be recorded as 0 nodes with a warning in the log, and
  `codebase_index` then reported the index `done` and `fresh`, so `codebase_extract` staged
  nothing for changed files. The run now waits for another process's index of the same code
  (`status: indexing`) through `index_status`, then indexes again itself, so the index it records
  is at a HEAD and time it knows (`index_status` records no commit, and its `indexed_at` is when a
  run finished). If another run is still in the way, the index is recorded as `joined` and reads
  stale until a run of its own. A failed answer, counts that stay unreadable, or an index of 0
  nodes fail the run, and the old index metadata is removed, since the analyzer's graph may have
  been replaced. The freshness rule (`project_status`, `codebase_index`, `codebase_verify`,
  `codebase_extract`) and the background run's own check call an index that records 0 nodes stale
  ("it holds no code"), and one recorded as `joined`, so it is re-indexed instead of skipped.
  `codebase_index`'s `next` for a stale index now gives the reason.
- **`codebase_extract` outside a git repository:** indexing first no longer starts a run that
  can't succeed. With no git HEAD (no repository, or no commit yet) it starts nothing, writes
  nothing, and says the code can't be indexed there, why (an index records the commit it was
  taken at) and what to do (commit the code, or point the project at its repository with
  `--codebase-path`). With no analyzer installed, the error names the index-first step and keeps
  the install steps.
- **The central viewer no longer stalls on farm listings** (#1436). Listing projects counted each
  checkout's staged changesets by YAML-parsing every changeset in the farm, `changes.yaml` and
  all, on every `GET /api/projects` and `/api/projects/{project}/checkouts` (and `project_list`).
  It now reads `metadata.yaml`'s status alone, cached by file mtime; concurrent listings share one
  scan; the single-project routes scan that project only; and a checkout's changeset list re-reads
  only the changesets whose files changed (an empty metadata.yaml, as read mid-write, is skipped by
  both). A project folder that is not a git repository costs no git call per listing while it has
  no `.git`. On a farm the size of the report (9 projects, 264
  changeset folders, 108 MB), `GET /api/projects/{project}/checkouts` went from 22–25 s to 0.06 s
  (4 ms warm), `GET /api/projects` from 24 s to 0.4 s, six concurrent requests from 112 s to
  0.03 s, and a repeat `…/changesets` from 2.5 s to 0.02 s.
- **A DR process never lands with code older than the installed CLI** (#1427). Once the CLI
  installed where the central process was loaded from changes after it started, every write to the
  base model refuses with both versions and the restart (`dr serve --stop`; the dr MCP server
  reconnects to the installed CLI's process). changeset_commit, its preview and the viewer's Apply
  refuse before anything is asked or written, and a commit is checked once at its start, so a
  change partway through never half-lands it. Drift already there at start (a checkout bumped
  without a rebuild) is logged, not acted on. A process started detached with the default options
  also restarts itself once no browser tab, DrBot turn, request or directly connected MCP client is
  using it (`dr mcp` bridge sessions reconnect on their own); any other keeps running and says to
  restart it by hand. project_status's server section compares with the same start baseline, so
  it says stale only when a restart would help (a build bumped without a rebuild gets a rebuild
  note instead), and words the restart for an in-process dr MCP server (`DR_MCP_IN_PROCESS`) too.
  project_upgrade's apply is checked once before it writes, as a commit is.
- **Tests can't write the real user farm** (#1438). The test preload points the user farm at a
  scratch folder, drops a `DR_FARM_PATH` from the shell, and names the real farm in
  `DR_PROTECTED_FARM_FILES`, which `FarmManifest.save` refuses to write.
- **A farm project whose repository is gone is flagged** (#1438): `project_list`, `GET
/api/projects` and `dr farm status` mark it `missing` with the `dr farm remove <name>` call that
  drops it. A repository deleted while the central process runs no longer fails the whole listing,
  and one restored (or a folder that becomes a repository later) is seen again without a restart.
- **dr serve's start-up sweep stops only its own farm's viewers** (#1369): a per-project viewer
  whose project is not in the process's farm is kept (`outside-farm`), so a CLI run from source with
  a farm of its own leaves the installed CLI's viewers alone.
- **review_open never says a serving viewer is still starting** (#1282). `ensureCentralServer`
  returns a recorded process once its `/health` answers; one that doesn't is returned with a notice
  naming its log, and a timed-out wait for another start names the log too.
- **A rebuilt `--viewer-path` bundle shows without a restart** (#1308): viewer files carry an ETag
  and `index.html` (and every file without a content hash) is `Cache-Control: no-cache`, so the
  browser revalidates each load; hashed assets are cached for good.
- **Validation follows the spec the model declares (#1411).** dr checked a model only against its
  own catalog, so a model on spec 0.13.0 took relationships that only 0.14.0 defines, and a
  consumer that reads the model against its declared spec could not resolve them. Now
  `relationship_add`, `model_add`, `model_update` (a type change), `dr add`, `dr update --type`
  and `dr relationship add` refuse a type or relationship type the model's spec lacks,
  `codebase_extract` does not stage such a relationship (it lists them under `declaredSpec`), and
  `model_validate`, `dr validate` and `changeset_commit_preview` report it as an error, so a
  landing is refused too. The message names both versions and the fix: "application.applicationservice
  --[accesses]--> data-model.objectschema is not in spec 0.13.0, the model's version; it exists
  from spec 0.14.0. Run project_upgrade first". What each released spec had comes from a table
  generated from the released catalogs in git (`cli/scripts/generate-spec-catalog-history.ts`,
  0.8.0 on); a unit test fails when a spec release leaves it behind, naming the command that
  regenerates it. A model that already holds such a relationship still loads, reads and exports,
  and takes unrelated changes: `model_validate` names the element ids so it can be found and
  removed, and a landing counts it with the errors already in the base. A model on a spec newer
  than dr's is refused nothing extra, and a type or relationship dr doesn't know is reported as
  unknown here, with the update to make, rather than as a mistake in the model. A legacy short
  type id (`business.service`) is checked as the type it names, and a type the catalog doesn't
  have is left to the schema check. A spec release regenerates the table, and release preflight's
  `bun scripts/generate-spec-catalog-history.ts --release-check` fails while `spec/dist` differs
  from the catalog tagged for `spec/VERSION`, so a changed catalog always ships under a new spec
  version.
- **A manifest with no `spec_version` is no longer a dead end.** It is read as 0.6.0, as before,
  but declares nothing: a type or relationship that 0.6.0 lacks is a warning naming
  `project_upgrade`, not a refusal, and a write no longer stamps 0.6.0 into the manifest.
  `project_upgrade` and `dr upgrade` read it as 0.6.0 and preview the migration from there
  (`model.assumed` in the result), where `project_upgrade` refused it.
- **`model_validate` with `layers` no longer reports links into other layers as not found
  (#1259).** A relationship that names its ends by UUID was placed in a layer by its id, which a
  UUID doesn't have, so every such link leaving the scope was an error (33 on the viewer's model).
  An end's layer now comes from the layers the relationship row records. An end that exists
  nowhere is still reported.
- **`spec_type` takes a dotted type id (#1280).** `type: "product.feature"` works without `layer`,
  as every other tool names a type, and so does `element` alone. A `layer` that disagrees with the
  dotted id is refused, and a call with neither says how to name the type. Carries #1288 by
  jiangyuer018.
- **The analyzer client survives an analyzer that has exited.** A write to `codebase-memory-mcp`
  after it exits fails late, with `EPIPE` on its input. Nothing handled that, so the error was
  thrown; it was most likely when closing the client. A request still waiting now fails with the
  error, and one raised during shutdown is ignored.

Extract output and decide (CLI 0.9.0, Tool ergonomics):

- **codebase_verify (#1414):** applies the project's kept rules as codebase_extract does, on every
  layer (routes too). What a rule says is not an element is listed under the layer's `ignored` with
  the rule, and a new `rules` block says how many rules were read and applied (or why none could be).
  A kept `none` rule without `overrideTier0` that leaves symbols Tier 0 can stage in the code only is
  counted in `rules.tier0Kept`, and `rules.warnings` and `hints` say what to add.
- **codebase_extract reject (#1254, #1394):** a `files` item leaves out cards an element now names
  (`modelled`), cards a plan's element names (`planned`) and what `except` lists (`excepted`), each
  counted. An `except` entry that names no card makes the item record nothing, and says which. With
  `decide` in the same call, the decide items apply first and a `files` item covers only the cards
  they left, never one they decided but couldn't stage (`decided`); a `card` item naming a card a
  decide item names is reported as `decided` and records nothing.
- **codebase_extract decide (#1394):** a `card` item is resolved against this run's symbols when the
  last run's record doesn't list it, and `file#symbol` accepts a `./` prefix and backslashes.
- **codebase_extract preview (#1322):** `preview: true` with `reject` or `clearRejected` records,
  clears and unstages nothing, and each item says `would-record` (with `wouldUnstage` for what a real
  call would unstage). A preview with `decide` and `reject` no longer unstages anything, and its
  answer now includes the reject results.
- **codebase_extract kept decisions (#1332):** `reject` items take `keep: true`, which writes a rule
  to `extraction-rules.yaml` instead of the checkout's `.dr/` (a card becomes a rule on its file and
  `symbol`, with `overrideTier0`; the file is matched exactly, through a new `where.file` condition).
  A decision record's card, a card with no file, and a `files` item that left out cards the plan
  names or this call's decide items decided can't be kept as a rule: they are recorded in the
  checkout and the item says why (`notKept`). A reject answer says when
  its decisions are local. A kept `none` decide rule that covers recorded rejections retires them
  (`retired`) instead of matching nothing. A rule the file already holds under another name is not
  written again. `list: "notElements"` works before any run, after a commit and without a fresh index.
- **Project rules:** a `files` pattern is read as a path first, so a path with glob characters
  (`app/users/[id]/page.tsx`) names itself.
- **codebase_extract where.symbol (#1333):** a new `where.symbol` condition matches the card's
  symbol (`Assembly._copy_grooves`, `GET /owners/{ownerId}`); `where.name` is documented as the bare
  name.
- **codebase_extract attributes (#1380):** a typed `decide` item (or kept rule) takes `attributes`
  for what its type requires and the code can't give, such as `{type: "button"}`; the code's own
  facts win. An item whose cards still lack attributes says so with the type's `requiredAttributes`.
- **codebase_extract verify mode (#1394):** a card whose symbol an element of the plan names says
  `planned` with that element's id; `view: {planned: true}` lists them and `next` names the decide
  call that stages them.
- **codebase_extract output (#1298, #1350):** a page of cards states each candidate list two or more
  cards share once (`undecided.candidateLists`, named on the card as `candidateList`). `groupBy` now
  applies to `view` pages (`byFile`, or `byFolder` at `groupDepth`). `decide` with `view` is a run
  that answers with that view's page of the cards left. The `impacted` list comes in full only when
  it changed since the last run; otherwise its count and the `list: "impacted"` call.
- **changeset_verify (#1350):** without `limit`, a page holds fewer entries per list than the default
  when the default would make the answer larger than about 40 KB, and `sized` says so; `page.totals`
  and `nextOffset` still give every list's length and the next page.
- **Skills:** the change-planning skill (all copies) covers `overrideTier0` and `ruleWarnings`,
  `where.symbol`, `attributes`, decide with `view`, `reject` with `keep`, `except` and `preview`,
  and `planned` cards.

## [0.8.0] - 2026-11-24

**Specification Support:** v0.15.0

One DR process per user (issue 1279). `dr serve` runs a central process for the farm that serves
every project and every git checkout (main checkout and worktrees) from one port, behind one token:
the viewer, its API, the websocket feed, DrBot and the MCP interface. `dr mcp` becomes a stdio
bridge to it, `dr visualize`, `review_open` and `project_status` link into it and start nothing
else, and the bundled viewer (0.17.0) shows the checkout a link names. The release also clears the
0.8.0 milestone: required attributes up front, id collisions in a batch, acronym ids, the YAML
layout prettier leaves alone, and the brief's delta.

**Breaking changes, and what to do:**

- Project-data routes are served only under `/api/projects/{project}/checkouts/{checkout}/...`.
  The old unscoped routes answer `410 Gone` with the replacement path for this release, then 404. A
  custom viewer build (`--viewer-path`) must move to the scoped routes; the bundled viewer has.
- `dr visualize` no longer starts a per-project server. `--no-auth`, `--token`, `--idle-exit`,
  `--exit-with-parent`, `--stop <project>` and `--stop --port` are refused. Use `dr visualize
--stop --all` once to end per-project viewers an older CLI left running (the process's start-up
  sweep already stops the unused ones).
- `farm.yaml` is `dr-farm-v2`. A v1 farm is read with a notice; run `dr farm migrate --apply` before
  `dr farm add` or `remove` will write it.
- Element ids for names with an acronym before a capitalised word change (`HTTPServer` →
  `http-server`). Existing elements keep their ids and are still found when their name is added
  again.

### Added

- **Commit progress (issue 1361).** While a changeset commit runs, the server sends
  `changeset.commit.progress` (`changesetId`, `applied`, `total`, `phase`, `layer`, `failed`) to the
  websockets of the checkout it lands in, throttled to one per 200 ms plus the first, each phase
  change and the last; a success ends with `phase: "done"` and `applied == total`, a failure with
  `failed: true`. Sent for the viewer's Apply and for MCP `changeset_commit` (DrBot included) in the
  server process. The commit response, `changesets.updated` and `model.updated` are unchanged. The
  frame is the `ChangesetCommitProgress` schema in `docs/api-spec.yaml`.
- **Project registry (issue 1279, slice 1A).** `cli/src/core/project-registry.ts` is the one code
  that resolves the farm in use (`DR_FARM_PATH`, else a farm found upward, else the user farm at
  `~/.config/dr/farm.yaml`), lists projects with their checkouts, resolves a path, a project
  name or a `{project, checkout}` to a checkout, discovers checkouts from `git worktree list`
  (`main`, or git's worktree name; `present`, `missing` or `prunable`; cached until the worktree
  metadata changes, raising checkout-removed once) and registers a project under a derived or
  explicit name. `dr serve`, `dr mcp`, the MCP tools and the viewer resolve projects through it.
- **`dr serve` (issue 1279, slice 2B)** runs the central DR process for the farm in use: detached
  by default (it prints the link and pid), attached with `--foreground`; `--port` sets where the
  port search starts (8080, else the next free port). It records itself in
  `servers/<farm-hash>.json` with a 0600 token file, refuses a second process for the same farm,
  stops unused per-project viewers that `review_open` started, and exits after
  `DR_VIEWER_IDLE_HOURS` (24) with no tab, MCP session, DrBot turn or request. `--status` shows
  the running process and its health; `--stop` stops it and waits.
- **`dr farm migrate [--apply]`** moves a `dr-farm-v1` farm to `dr-farm-v2`: a preview by
  default, listing each project, the checkout each old entry becomes and the names dropped.
- **`GET /api/projects/{project}/checkouts/{checkout}/changesets/{id}/verification?against=<as-built id>`**: a plan compared
  with an as-built changeset, the same report `changeset_verify` gives (matched, probable, divergent,
  missing, unverifiable and unplanned elements and relationships, by element id), plus the as-built
  changeset's id and name. Read-only. The viewer draws it on its C4 diagrams.
- **MCP on the central process (issue 1279, slice 3A).** The process serves `/mcp` (streamable
  HTTP, the one token), and each MCP session resolves its own checkout: from `DR_MCP_ROOT_PATH`,
  else the client's roots, else the process's default checkout. No session changes another's
  working directory. Every tool result names its `project` and `checkout` (`_meta["dr/checkout"]`).
  `dr mcp` over stdio is now a bridge: it finds the farm's process (starting `dr serve` when none
  runs, or replacing an older idle one) and forwards MCP messages to it, so the plugin's
  configuration doesn't change. `dr mcp --http` prints the process's `/mcp` URL and token file.
  `DR_MCP_IN_PROCESS=1` serves the tools inside `dr mcp` itself, for one session.
- **`project_list` (issue 1279, slice 3B):** every project in the farm with its checkouts (branch,
  head, state, active changeset, staged count), paged. `review_open` returns a link into the central
  process for the session's checkout and starts nothing; `project_status` names the project and
  checkout, lists the project's other checkouts and gives this checkout's link; `changeset_commit`'s
  refusal carries the same link.
- **DrBot per checkout (issue 1279, slice 3C).** Each turn runs in its checkout's directory with
  `DR_MCP_ROOT_PATH` set to it; at most `DR_DRBOT_MAX_TURNS` (3) turns run at once, and a turn over
  the cap is queued with `chat.turn.queued` and `chat.turn.started`. On the central process every
  chat frame carries `project` and `checkout`.

### Changed

- **The per-project viewer's lifetime watch is gone (issue 1279, after slice 4B).** Nothing ran
  `watchViewerLifetime` once the single-model server was removed, so it is deleted with its tests
  and `parseIdleExitHours`; the central process's idle exit (`central-lifetime.ts`) is what ends a
  DR process. `DR_VIEWER_LIFETIME_CHECK_MS` now only sets how often that idle check runs. The docs
  that still described per-project viewers (`GRACEFUL_SHUTDOWN.md`, `review_open` in
  `MCP_SERVER.md` and `CHANGE_MODELING.md`, `dr visualize --no-auth`) now describe the DR process.
- **Bundled viewer 0.17.0** (issue 1279). The viewer runs on the central process's project- and
  checkout-scoped routes. Every page is `/#/p/<project>/c/<checkout>/...`, so the links
  `review_open`, `project_status` and `dr visualize` give open the checkout they name. A bare `/`
  shows a project and checkout picker. The websocket and DrBot chat are per checkout. It also
  adds the C4 diagram export (SVG, PNG, Structurizr DSL, C4-PlantUML), Back and Forward through
  graph moves, a progress bar while Apply commits (from `changeset.commit.progress`, #1361),
  change counts on the C4 changeset overlay, and Open/Closed changeset groups in the nav rail.

- **`dr visualize [path]` opens the shared viewer on the central DR process (issue 1279, slice
  4A).** It ensures the farm's process runs (starting `dr serve` detached when none does) and opens
  the browser at `/#/p/<project>/c/<checkout>/` for the checkout the path (default: the working
  directory) is in, registering a repository with a model that no project owns yet. It no longer
  starts a per-project server (nor its `visualize.server.startup` span), and nothing writes a
  per-project viewer record any more.
  `--no-browser` prints the link. `--port`, `--viewer-path`, `--with-danger`, `--read-only` and
  `--with-changesets` apply only when it starts the process; when the process already runs, a
  notice says which were not applied. `--no-auth` and `--token` are refused: every route requires
  the process's token. `--idle-exit` and `--exit-with-parent` are refused too (the process has its
  own idle exit, and is shared). `--list` shows the process (pid, port, CLI version, tabs, MCP
  sessions, DrBot turns, checkouts loaded) and each per-project viewer older CLIs left running, with
  the reason the start-up sweep kept it. `--stop` stops the process as `dr serve --stop` does;
  `--stop --all` also stops every per-project viewer whose pids are confirmed. `--stop <project>`
  and `--stop --port` are gone: one process serves every project.
- **`dr serve` takes `--viewer-path`, `--with-danger` and `--read-only`** (and `--with-changesets`,
  the default), used when it starts the process. Its chat now stages model changes in a changeset by
  default, as `dr visualize`'s did; it was read-only before.
- `findRunningViewer` returns the farm's central process, from its server record while its
  `/health` answers; it no longer looks up per-project viewers.

- **`farm.yaml` is `dr-farm-v2`**: one project per git repository with `name`, `repository` (the
  main checkout), `model` and `remote`; `source` and `branch` are gone, and checkouts come from
  git. A `dr-farm-v1` farm is read with a notice naming `dr farm migrate`, and `add`/`remove`
  refuse to write it until it is migrated. `dr farm status --format json` reports `repository`
  instead of `source`; `dr farm add --format json` reports `repository`, `created` and `farm`.
- **`dr farm` uses the user farm when no folder farm is found**, instead of failing with "Not in a
  farm directory".
- **`dr farm add [name]`** resolves a worktree path to its repository's project (found, or added
  under the main checkout) and derives the name from the main checkout's folder when none is
  given; a name another repository holds is refused, never suffixed.
- **`dr farm sync` and `dr farm pull` act on the main checkout**, also when a v1 entry names a
  linked worktree.
- **One server mode, and every project-data route names its checkout (issue 1279, slice 4B).**
  The visualization server is the central process only: the per-project single-model mode and its
  entry point (`dist/server-entry.js`) are gone. The model, layer, annotation, changeset
  (verification, review, commit and discard included) and Tier 1 routes are served only under
  `/api/projects/{project}/checkouts/{checkout}/...`. For this one release, each old unscoped path
  (`/api/model`, `/api/changesets`, ...) answers `410 Gone` with
  `{ "error", "replacement" }`, `replacement` being the scoped path template, for a custom viewer
  build (`--viewer-path`) that still calls it; none is in `docs/api-spec.yaml`. The process's
  default checkout serves no route: it is only where an MCP session with no root of its own works.
  A websocket message that names no checkout runs in the socket's one subscription, else gets an
  error: no checkout is assumed. Every call needs the token (there is no unauthenticated server).
  `/health` no longer reports `viewerId`; with the token it reports `serverId`, `farmRoot`,
  `mcpSessions`, `drBotTurns` and `loadedCheckouts`. The viewer's deep-link paths
  (`/p/<project>/c/<checkout>/...`) load its page. `docs/api-spec.yaml` now also lists `/ws`, `/mcp`,
  `/api-docs` and `/api-spec.yaml`.
- **`dr serve` leaves its file watchers to the exit** when it stops to exit (a signal, `--stop`, the
  idle exit), as the per-project viewer did (#1235): closing a watcher while a worktree is being
  deleted could hang the process. A call to a retired unscoped route no longer counts as use of the
  server, and `/health` says `degraded` when the chat service failed to start; what failed is in
  `warnings`, for the token's holder only.
- **A queued DrBot turn is announced once.** `chat.turn.queued` and `chat.turn.started` are no longer
  also streamed as a quoted line of reply text, which a viewer showing the notifications showed twice.

- **Bundled spec** carries eight Context Studio decisions of 2026-11-22 (spec 0.15.0): `ux.designtoken`, thirteen relationship types, new `softwareType` and `paradigm`
  values, optional per-instance APM attributes, and the library-API, UI-component and test-sketch
  rulings.
- **Layer skills:** a React component is a `ux.librarycomponent`, not an application component (the
  application skill pointed at a nonexistent `ux.component`); a library's exports are application
  services behind an application interface, not API operations; frameworks are `softwareType:
library` and runtimes `language-runtime`, not `middleware`; one test case sketch per test function
  is listed as a pitfall.

### Fixed

- **model_add no longer attaches a refused element's relationships to another element (issue
  1297).** When two names in a batch give one id ("galaxyLayout tests" and "galaxy-layout tests"
  both give `testing.testcoveragetarget.galaxy-layout-tests`), the batch keeps the first and refuses
  the second, as before. A relationship in the same batch that names that id, exactly or without its
  hyphens, or names the refused element by its name, is now reported as invalid: the reason names
  both names, the id and the element that holds it, and says to give the refused one a distinct
  name. Before, it was staged on the element kept. A relationship that names the kept element by its
  own name still binds. The same holds when the new name collides with an element already in the
  model or the changeset under another name. Sending an existing element's own name again still
  links by its id. `relationship_add` and `dr add` add no elements beside relationships and are
  unchanged.
- **dr writes model and changeset YAML in a layout prettier leaves alone (issue 1246).** Long
  strings are no longer folded at 80 columns: each stays on its key's line, and a string that has
  to be quoted gets the quote prettier gives it (single when it holds a double quote, else double).
  Prettier at its default settings, and with this repository's `.prettierrc`, now leaves what dr
  writes as it is, so a project that runs prettier on `documentation-robotics/` without a
  `.prettierignore` entry no longer has the two rewriting each other, and a one-word edit is a
  one-line diff. The layout covers the element files, `relationships.yaml`, the manifest, the files
  `dr upgrade`'s migrations rewrite, changesets (`metadata.yaml`, `changes.yaml`, `review.yaml`),
  annotations and `extraction-rules.yaml` (`cli/src/core/dr-yaml.ts`), and
  `scripts/relayout-model-files.ts` lays element files out in it. A file whose data is unchanged is
  still never rewritten; the first data change to an existing file puts its long strings on one
  line, once.

- **An acronym ends before the word after it, in ids (issue 1184).** `deriveElementId` (`dr add`,
  `model_add`, extraction) now splits a run of capitals before its last capital when a lowercase
  letter follows, as it already split camelCase and a digit before a capitalised word:
  `HTTPServer` → `http-server` (was `httpserver`), `OpenAPIExporter` → `open-api-exporter` (was
  `open-apiexporter`), `Vector3DPoint` → `vector3d-point` (was `vector3dpoint`), so a name gives
  the same id with or without a space at that break. A plural acronym stays whole (`URLs` → `urls`,
  `getIDsForUser` → `get-ids-for-user`). A mixed-case word splits as camelCase does: `OAuth` →
  `o-auth`, as `GitHub` → `git-hub`; likewise `IPv4Address` → `i-pv4-address` and `SaaSApp` →
  `saa-s-app`. An acronym before `Is` or `As` and a capital is read as a plural, as before:
  `URLIsValid` → `urlis-valid`. `toKebabCase` also gives extraction's default `operationId` and
  the analyzer's suggested names, so re-extracting a route whose path joins an acronym to a word
  can propose a different `operationId` for an existing operation. Existing ids are never
  rewritten: the 0.7.x rule is in `EARLIER_ID_RULES` as `derive-0.7`, so adding an existing
  element's name again (50 in DR's own model, such as `AIEvaluator` at `aievaluator`) still finds
  that element.

- **Required attributes are shown before a refusal, and a refusal gives their values (issue 1153).**
  A page of `codebase_extract` cards carries `undecided.requiredAttributes`: once per type that its
  cards name (candidates, hint, Tier 1's type), the attributes it requires and the values each
  takes, so the first `model_add` from the cards can be valid. A refused single `model_add` and a
  refused `dr add` now name the type's required attributes and their allowed values, as a refused
  `model_add` batch already did (0.7.0). One helper, `cli/src/utils/required-attributes.ts`, serves
  all three.

- **MCP `model_validate` says when the spec reference is not installed (issue 1168).** In a fresh
  clone or git worktree, where `.dr/` is gitignored and absent, the result carries `specReference`:
  one line saying the reference is missing (or for another spec version), that validation is
  unaffected because it runs against the spec dr carries, and that `project_upgrade` installs it:
  preview first, then, once the user approves, `apply: true, modelOnly: true`, which writes nothing
  else outside the model (a model behind the spec is migrated too). `dr validate` already said this
  in 0.7.0; it is now tested end to end with `.dr/` removed (same report, one line more, no schema
  errors).

- **`npm install -g` no longer pulls an incompatible WebSocket adapter.** `@hono/node-ws` is pinned to
  `1.3.1`. Its 1.3.2 (published 2026-11-21) requires `@hono/node-server` 2.x, while the CLI and the
  MCP SDK use 1.x, so a fresh global install of 0.7.1 warned `ERESOLVE overriding peer dependency`
  and ran the viewer's WebSocket on an unsupported pairing.
- **`changeset_brief` with `since` lists each element once (issue 1291).** The delta's
  `elements.added` and `elements.removed` now go by whether the element exists in the plan, as
  `relationships.added` and `removed` do: `added` holds elements that exist now and did not then (a
  planned add, or a planned delete unstaged), `removed` the reverse (a planned delete, or a planned
  add unstaged). A base element a pass only updates, or whose update is unstaged, is listed under
  `updated` alone; it was also listed under `added` (or `removed`). An element added since and
  edited again stays under `added` only.

## [0.7.1] - 2026-11-21

**Specification Support:** v0.14.0

This release ships viewer 0.14.0 with the CLI. `dr visualize` and `review_open` now open the
Architecture view (the model as C4 diagrams, with any changeset laid over them) and show drift the
way 0.7.0 lands it. The CLI's commands, MCP tools and file formats are unchanged, and the spec is
unchanged.

### Changed

- **Bundled viewer bumped to v0.14.0**: `documentation_robotics_viewer` moves `0.13.0` → `0.14.0`
  (`cli/scripts/download-viewer.sh`). In the viewer:
  - A new Architecture view draws the model as C4 System Context, Container and Component diagrams,
    with drill-down, a breadcrumb and a details drawer whose model elements open in the Model view.
  - Any changeset can be laid over those diagrams (a staged one applied, a committed one reverted):
    boxes and arrows added, removed or changed are marked with a label as well as colour, removed ones
    are drawn back faded, and each mark traces to its changes in the Changesets review.
  - Drift follows this CLI's 0.7.0 contract: a drifted plan is flagged and its overlaps' consequences
    are listed before Apply, instead of the viewer predicting a refusal.

## [0.7.0] - 2026-11-20

**Specification Support:** v0.14.0

This release is about the friction sister projects hit using the dr MCP server and DrBot chat.
Answers that could run to megabytes now fit one response: batch writes return counts and the items
that need attention, and every long list in the read, brief, verify, extract and status tools is a
page with its true total and the exact call for the next one, never a silent cut. Drift no longer
refuses a landing: a person always has a way to confirm one, and the summary they confirm names
every overlap. DrBot stages into a changeset by default and can reach the dr MCP tools, and a call
it is refused says why. `codebase_extract` hands a large run back grouped, takes decisions in bulk by
rule, and keeps those rules in the repo. Verification says "not checked" where it used to say
"no drift" or "missing". `dr upgrade` touches only what it says it touches. Viewers can be listed
and stopped, and ones an agent started exit when idle. Bundles viewer 0.13.0; the spec is unchanged.

**Upgrading from 0.6.0:**

- **Batch writes return counts, not a result per item.** `model_add`, `relationship_add` and
  `model_update` with a list return `total`, `counts` by status and `attention` (only the items not
  written as sent, or written with a warning), up to `limit` (default 50) in full and the rest
  grouped by reason with every position. New element ids are listed only when they are not the
  name's plain kebab case. Pass `verbose: true` for the old per-item `results`. `codebase_extract`'s
  `reject` and `decide` answer the same way, and `changeset_adopt_source_references` returns compact
  `adopted` items without `missing` (`verbose: true` for the earlier shape).
- **Long lists are pages.** `model_validate`, `model_list` (`detail: "compact"` and `"full"`),
  `model_trace`, `changeset_brief` `sections`, `changeset_impact`, `changeset_verify` `sections`,
  `codebase_verify`, `codebase_extract` and `project_status` take `limit` and `offset` and report
  `page` (`total` or `totals`, `returned`, `offset`, and `nextOffset`, absent on the last page),
  with a `more` line naming the next call. A caller that read one of these lists whole must now
  follow `nextOffset` or pass a larger `limit`. Counts and verdicts are always over the whole set.
- **`model_validate` returns a summary by default** (warnings counted by kind, layer and type; a page
  of errors). `detail: "full"` returns the old report. `model_stats` gives `orphans: {count,
byLayer}` in place of `orphanedElements`.
- **`changeset_brief` with `sections` changes shape** for `intent`, `gaps`, `layers`, `codeTouched`
  and `delta`. `detail: "full"` with `sections` now returns only those sections, in full.
- **Trace direction changed for five predicates.** In `model_trace` and `dr trace`, `A serves B`,
  `A realizes B`, `A satisfies B`, `A delivers B` and `A supports B` now make A a dependency of B.
  Trace `up` from code to reach its feature, requirement and goal; `down` from a goal reaches what
  implements it. `model_delete`'s cascade and `changeset_impact` are unchanged.
- **New element ids derive differently; existing ids are never renamed.** A digit before a capital
  ends a word (`tool1Handler` → `tool1-handler`), a name starting with a digit gets `n-`
  (`3D Object Effect` → `n-3d-object-effect`), and `dr add` and `model_add` now share extraction's
  rule: dots, slashes and braces break words (`Node.js` → `node-js`), a root route is
  `<method>-root`, and a name over 100 characters is cut with a hash. Adding a name whose element
  exists under an id an earlier release derived is refused and names that element, so re-adding a
  model's names does not create twins. A relationship end named by a name two elements share is
  refused as ambiguous (0.6.0 picked the call's own element).
- **Drift no longer blocks a landing.** `force` on `changeset_commit` and on the viewer API is
  accepted and ignored, the commit route no longer answers 409 for drift, and `drift.blocksCommit`
  is always false. `dr changeset commit` and `apply` ask at a terminal; unattended, real overlaps
  still need `--force`. A preview token now lasts one hour and no longer binds `force`. A changeset's
  base hash has a new format (`v2:sha256:`); hashes recorded by 0.6.0 keep working.
- **DrBot stages into a changeset by default.** `dr visualize --read-only` limits it to reads;
  `--with-changesets` is still accepted and changes nothing. Landing stays with the person.
- **Viewer API.** Every `/api` route needs the viewer's token (401 without, 403 with a wrong one),
  and whoever holds it can stage, commit and discard; `--no-auth` is the only opt-out. `GET /health`
  gives `status` and `cliVersion` to anyone, and `viewerId`, `pid`, `launcherPid` and `clients` only
  with the token. Viewer registry records are now one per viewer (`<hash>.<pid>.json`); 0.6.0's
  records are still read. A 0.6.0 `dr mcp` still running does not see the new records and may start
  a second viewer until it restarts.
- **`documentation-robotics/extraction-rules.yaml`** is written when `codebase_extract`'s `decide`
  is called with `keep: true`. Commit it: every later run, in every checkout, applies its rules.
- **`.prettierignore` gets the whole `documentation-robotics/` folder.** `dr init` and `dr upgrade`
  replace the changesets line 0.6.0 wrote. `.prettierignore` alone does not keep a prettier
  pre-commit hook away from the folder; `dr init` and `dr upgrade` say so and print the `exclude`
  line to add to the hook. dr does not edit the hook configuration.
- **`dr upgrade` and model writes leave layer files alone when their data is unchanged.** A file
  prettier formatted, or with its keys in another order, keeps its bytes; only files whose data
  changed are written. `dr upgrade` no longer adds a `.dr/` ignore rule over files git tracks there:
  it asks, or takes `--dot-dr untrack|keep-tracked|skip` (`gitignore` on `project_upgrade`).
- **Older changeset argument names are still accepted.** 0.6.0 said `changesetId`, `planned` and
  `against.changesetId` would go in this release; they did not, and are accepted in 0.7.0 with a
  note to pass only `changeset`.

### Added

- **Batch writes from a file** (#1217). `model_add`, `relationship_add` and `model_update` take
  `file`, a JSON file inside the project (`.dr/` is the suggested place) holding the tool's own
  lists, up to 64 MB. `model_update` also takes a list, `updates: [...]`. A refused `model_add`
  batch lists once per refused type what it requires and what each attribute takes (#1153).
- **`relationship_add` reads an element by its name** or its id without hyphens, across calls and in
  its single form, and reports the readings once as `readByName` (#1230).
- **`codebase_extract` triage by rule** (#1154, #1177). A run with more cards than a page answers
  with `undecided.groups` (by folder, counted by label and visibility) and `byKind`; cards are read
  with `view` and `page`, and `preview: true` shows the groups before anything is created. `decide`
  takes decisions in bulk by a stated rule (`where`, `card` or `relationship`, `as`, `reason`), with
  `preview: true` for a count and a sample; `keep: true` records the rule in
  `documentation-robotics/extraction-rules.yaml`. Each run reports what every rule decided. Cards
  carry `visibility`, `nested` and, for a member, `owner`. `reject` and `decide` take a JSON `file`.
- **`codebase_extract` reports more of the run.** `since` runs list the symbols the range changed and
  count the rest; with a plan active, `planCoverage` lists planned elements with no as-built element
  yet (#1162). `sharedHelpers` lists functions that realize more services than `sharedBy` (default
  5); `testLinks` reports test cases linked by their file's name and those still unwired (#1181).
  `intent` creates the changeset with that description even when nothing is staged.
- **Extraction stages more relationships**: `function|component realizes service` from a service's
  calls, `accesses` to used schema definitions, and `composes` for a rendered child component.
- **`spec_type` queries the catalog across a layer** (#1216). Without `type`, `otherLayers`,
  `otherType`, `predicate`, `types`, `direction` or `relationships: true` return the relationships
  allowed between the layer's types and the other ends; the layer listing shows `requiredEnums`.
- **`model_list` and `model_validate` take `orphans: true`**, counted by layer and type and listed by
  id. `model_validate` takes `warnings: ["<kind>"]` to list one kind.
- **`changeset_brief` arguments** (#1183, #1232): `offset`, `limit`, `targetBytes` (the 40 KB page
  target), `traced`, `maxConnections`, `otherLayers`, `idsPerType`, `hubThreshold`, `maxHops`, and
  `driftLimit`/`driftOffset` for the drift section's base-change lists. `intent.walk` names the walk's
  bounds and how many elements the hub rule leaves untraced; `intent.note` says why an intent is
  empty (#1221). `changeset_impact` takes `offset` and returns `page`.
- **`changeset_update` with `rebaseline: true`** takes the current base as the changeset's base and
  returns what moved and which overlaps remain; `rebaseline: "preview"` writes nothing (#1169). A
  re-baseline is recorded and shown in the landing summary, and clears no real overlap.
- **`changeset_adopt_source_references` takes `references`** (`{id, sourceFile, sourceSymbol}`) for
  planned elements extraction can't see; `changeset_verify` lists candidate files for them (#1159).
- **`project_status` drift detail and paging.** Each staged changeset whose base changed carries
  `drift` (state, what landing does, the `changeset_brief` call that lists it) (#1227); `codeDrift`
  gains `rule`, `landedSince`, `countedFrom` and `unreferenced` (#1228); a `server` section says when
  the running dr server predates the installed CLI. `list`, `limit` and `offset` return any
  shortened list in full.
- **`dr upgrade` options** (#1165, #1166, #1185): `--model-only` (`modelOnly`) migrates the model and
  installs the spec reference only; `--dot-dr`; `--remove-stale [paths...]` removes leftovers an
  earlier dr installed (matched by content, never a project's own files); `--full` (`detail:
"full"`) lists everything. Derived values for newly required attributes (`operationId`, `summary`,
  `title`, `label`, `description`) are staged in an `upgrade-fills-<spec version>` plan changeset for
  review, never written to the base model. The dry run rehearses the migration on a copy and names
  the model files it would write and the validation errors it would leave.
- **Viewer lifecycle** (#1237). `dr visualize --list` shows every running viewer (project, port, pid,
  CLI version, start time), including ones the registry lost, and says what it could not see.
  `--stop [project]`, `--stop --port <n>` and `--stop --all` stop viewers, signalling only a process
  confirmed to be one; `--include-unrecorded` adds viewers found only in the process table. `--json`
  works on both. `--idle-exit <hours>` and `--exit-with-parent` bound a viewer's life. `review_open`
  takes `restart: true`. Time limits are `DR_VIEWER_*` settings, printed by `--list --json`.

### Changed

- **`model_add` provenance default is silent over MCP**: `sourceFile` without `sourceProvenance`
  is `manual` with no warning (#1233).
- **One id function** (#1225, #1184). `dr add`, `model_add` and extraction derive ids with
  `deriveElementId`; a new id that differs from an existing one only by hyphens warns; two names in
  one batch that derive one id are refused with both names.
- **`changeset_brief` intent** traces a part through the whole that composes or aggregates it and an
  element through what it realizes, even past a hub, naming the carrier in `through` (#1231).
  Elements whose type the catalog relates to no intent type are listed under `noCatalogRoute`, not
  `untraced`.
- **`changeset_impact` always walks to its depth**; `reached`, `perHop` and `hubs` count everything.
- **Drift warns instead of refusing** (#1200). `changeset_commit` and Apply land a drifted changeset
  and report each overlap with its `consequence` and `resolve`; the commit result names every overlap
  it landed over. The preview and dialog give the true count of overlaps and name the call that
  lists them all. Token comparisons in the viewer are constant-time.
- **`project_status`** counts code drift from the commit the last as-built landing's extraction read
  (`countedFrom`), and reads `unknown`, never `in-step`, when the repository lacks it (#1195).
  `commitsSince` ignores commits that touch only `documentation-robotics/`. Its lists are short by
  default with true counts beside them.
- **`model_validate` stops asking motivation, business and product elements for a source
  reference**; under `strict` it asks for a document reference (#1215).
- **`codebase_verify` leads with a `status` per layer**: `in_step`, `drifted` or `not_checked`, with
  coverage, and lists what it could not compare by reason (#1180). It checks an API described by an
  OpenAPI file, reads JS/TS test cases, compares system software with a dependency manifest, and
  honours recorded rejections for routes. Its hints name `codebase_extract`, not `/dr-map`.
- **Extraction roll-up**: a symbol with no element passes its relationships to the element that owns
  its file (#1162). A test of code a cross-cutting element cites tests the implementing element.
- **DrBot** (#1240, #1238): an installed `dr-architect` that predates the MCP tools is passed with
  the mode's tools added, so the dr MCP server connects; only DrBot's own MCP server loads. Every
  read-only `dr` command is allowed in chat. Writes are held to a changeset by the launch flags, a
  PreToolUse hook and dr's own guard (`DR_CHAT_MODE`).
- **`review_open`** compares the viewer's CLI version with its own: an older viewer it started is
  replaced on the same port and token when no tab is connected; any other older viewer is reused
  with `outdated` and a `notice`. Viewers it starts exit after 24 hours idle
  (`DR_VIEWER_IDLE_HOURS`, `0` for never). Any viewer exits when its project folder is removed.
- **`dr upgrade` lists every file it touches outside the model** (#1165), by group, and
  `project_upgrade` returns them as `outsideModel`. It notes a pre-commit hook that would block
  committing dr's files.
- **Bundled viewer bumped to v0.13.0**: a topbar search over elements and node types (`/` or ⌘K);
  the Model tree grouped by node type, with lanes or a hive view; DrBot as a floating panel with an
  opt-in Dock; descriptions rendered as markdown (#1210); one display name per node type; a first
  visit opens on the light canvas with DrBot closed.
- **The planning skill** says when a verification record is created and what keeping or discarding
  it means (#1197).
- Tests: no machine-wide `sync` in test set-up, and a golden-copy cache that repairs itself
  (#1244, #1220).

### Fixed

- **`model_stats` reported staged relationships as errors** with a changeset active; it, `dr stats`
  and `dr report` now validate the projection, and `model_stats` and `model_validate` agree
  (`view`) (#1214).
- **`model_trace` `changedEdges`** lists only the staged edges the trace walked (#1203), and a trace
  through a cycle no longer lists its start among its own dependents.
- **A landing could always be confirmed** (#1239, #1207): the preview token lands a drifted changeset
  where no dialog can be shown, Apply lands it in the viewer, and `changeset_commit` no longer says
  "the user declined" when no confirmation came back.
- **Overlaps are only what could make a landing wrong**: an edit to a link's end element is not one
  (#1208), and an update restaged on the current base no longer reads `changed-in-base`.
- **A landing replaced a base element** when an add named the same path under another id; it is now
  skipped. Changeset files quote `off`, `on`, `yes` and `no`.
- **A name starting with a digit** derived an id the tool then rejected (#1212). A dangling
  relationship end is offered the id that starts the same.
- **`model_add` relationships could not name elements staged by an earlier call** (#1230).
- **`changeset_verify` reports an element the build registers only by a name string as
  unverifiable**, with the file and the string, not missing (#1226).
- **`codebase_extract` `reject`** records the items that apply instead of refusing the batch
  (#1213); a `layers` filter that hides every symbol no longer reads as "nothing to stage".
- **A model write rewrote every file of every loaded layer** in dr's layout (#1246, part).
- **`dr validate` says when the spec reference is not installed** in the checkout, and that
  validation is unaffected (#1168, part).
- **DrBot could not write, and blocked reads** (#1240, #1238); a refused call said only "This
  command requires approval". It is now told its mode at launch, and a refusal says which rule,
  that nobody was asked and how to allow it; `chat.status` reports `permission_mode` (#1241).
- **A stopped viewer could leave its server running** (#1235). Under Bun, closing the file watcher
  on shutdown could deadlock; the server now leaves it to the process exit, and `dr visualize`
  force-kills a server that has not exited 3 seconds after it was told to stop.
- **A viewer's server outlived a killed launcher**; it now exits when its launcher is gone. A second
  `dr visualize` in a project no longer replaces a live viewer's registry record, and stale records
  are swept whenever the registry is read (#1237). Tests for the custom viewer take allocated ports
  and wait for their servers (#1236).
- **A layer's elements were listed in the filesystem's order**, which differs between machines
  (macOS returns file names sorted, Linux filesystems often don't). Layer files now load in name
  order, so `model_list`, `dr list` and every other listing give the same order everywhere.

## [0.6.0] - 2026-11-19

**Specification Support:** v0.14.0

The changeset lifecycle release. Every changeset now declares what it is for (a plan, DrBot's chat,
a bootstrap, a reconcile, a verification record or an upgrade record), and that decides what may
happen to it: a record never lands. Base drift is reported before a commit is tried and blocks only
when the base overlaps what the changeset stages, so landing one plan no longer blocks the others.
`changeset_commit` lands from clients that can't show its dialog, such as the Claude desktop app,
through a preview and a confirmation token. `dr upgrade` rewrites three links it used to drop and
records what it still drops in a changeset of its own. Which changeset is active is now
per-checkout state in `.dr/`, and a marker that outlived its changeset can no longer lose a write.
Extraction no longer offers a file as a candidate element. Bundles spec 0.14.0 (the generic Message
type, and "a declared shape is a schema") and viewer 0.12.0.

**Upgrading from 0.5.0:**

- **Run `dr upgrade`** to take a model from spec 0.13.0 to 0.14.0. It is additive, except that a
  model still holding `database serves applicationcomponent`, `database serves applicationservice`
  or `ux.view serves applicationservice` has those links rewritten with their ends swapped.
- **The active-changeset marker moved** from `documentation-robotics/changesets/.active` to
  `.dr/active-changeset`. Nothing needs doing in a checkout: the old file is read until the next
  activate or deactivate, which moves it. A project that committed the old file should commit its
  deletion. A dr 0.5.0 on the same checkout (an installed plugin not yet updated) reads only the
  old file, so update the two together.
- **MCP callers:** the changeset argument is now `changeset` on every tool (#1158). The older
  names (`changesetId`, `planned`, `against.changesetId`) are accepted in this release and go in
  the next.
- **`model_list` is compact by default** (#1187), and a summary above 150 elements. Pass
  `detail: "full"` for the previous output.
- **`changeset_discard` deletes the changeset's folder** (#1173), and refuses a committed
  changeset. `dr changeset revert` still accepts one.
- **`changeset_verify` returns a compact report by default** over MCP (#1152). Pass
  `detail: "full"` for the whole report, or `sections: [...]` for some sections in full.
- **Extraction no longer offers a file as a card.** `codebase_extract` and `dr analyzer classify`
  build no card for a source file, and `dr analyzer classify --labels Module` is refused. An
  element modelled from a file card stays in the model; nothing removes it.

### Added

- **`GET /health` reports the CLI's version** as `cliVersion`. The response's `version` is the
  HTTP API's own (`0.1.0`), so the viewer had nothing to show for the CLI: viewer 0.12.0 reads
  `cliVersion` for its status bar and showed `cli —` without it. `docs/api-spec.yaml` is
  regenerated.
- **An upgrade records the relationships it drops** (#1164). A spec migration removes
  relationships whose type the catalog retired with no replacement, and until now the only trace
  was the git diff. `dr upgrade` and `project_upgrade` (with `apply`) now write them to a staged
  changeset, `upgrade-drops-<spec version>`, with a new purpose, `upgrade-record`. Each dropped
  relationship is one staged relationship delete: `before` is the relationship as it was recorded,
  and the change's `origin` (`by: upgrade`) names the retired type and the change record that
  retired it. Staged adds the upgrade removed from other changesets are recorded the same way. The
  description counts the drops by type and lists, per type, the relationship types the catalog
  still has between the same two element types, in either direction, so the user can re-add by
  hand. An upgrade record never lands: `dr changeset commit`, `changeset_commit` (and its preview)
  and the viewer's Apply (409) refuse it, its `actions` are `discard` only, base drift is
  `not-applicable`, and later migrations leave it alone. It cannot be made active either (`dr
changeset activate` and `changeset_activate` refuse it), so no change is staged into a changeset
  that could never land. `dr upgrade --dry-run` names the
  changeset it would write, and `project_upgrade` returns `dropRecord` in the preview and the
  applied result. A run that drops nothing writes no changeset. The REST API's `purpose` gains
  `upgrade-record`, the changeset `origin.kind` gains `upgrade`, and a change's `origin.by` gains
  `upgrade`; `docs/api-spec.yaml` is regenerated. A viewer older than these values shows the
  record by what the API reports for it (`actions`), not by its purpose.
- **`changeset_commit` lands from clients that can't show its confirmation dialog.** The Claude
  desktop app runs Claude Code in print mode, which declines every MCP elicitation at once while
  still advertising it, so `changeset_commit` was always refused there. The new
  `changeset_commit_preview` tool runs the landing checks, writes nothing, and returns the summary
  the dialog would show with a `confirmToken`. From Claude Code (v2.1.199 or later), the agent
  shows the summary and passes the token to `changeset_commit`, and the person approves that call
  in the permission prompt `anthropic/requiresUserInteraction` forces. The token is bound to the
  changeset, `force` and the base model as previewed, expires after 10 minutes, works once, and is
  refused from any other client. Other clients still confirm in the dialog.
- **The viewer API reports base drift before a commit is tried.** `GET /api/changesets` and
  `GET /api/changesets/:id` gain `drift`: a `state` (`none`, `content-free`, `drifted`,
  `not-applicable` or `unknown`), `blocksCommit` and a `message`. Until now the REST side met drift
  only when `POST /api/changesets/:id/commit` refused (409). `blocksCommit` is that same check
  (`StagingAreaManager.detectDrift`), so it is true exactly when a commit would be refused for
  drift. It reads by purpose: content-free drift (#1169) is its own state and never blocks, and a
  verification record (#1171) or a changeset that is no longer staged reads `not-applicable`. The
  changeset's own endpoint adds what changed when the base's hash did (`describeDrift`, as in
  `changeset_brief`): the staged changes the base now overlaps, and the elements and relationships
  added, removed or changed in the base. The drift description, here and in the full brief, also
  lists the `layers` the base changed in. The server now sends `changesets.updated` after a model
  reload too, since a base change moves every staged changeset's drift. `docs/api-spec.yaml` is
  regenerated with it.
- **Every changeset declares what it is for** (#1171, first slice). `metadata.yaml` gains
  `purpose`: `plan`, `chat`, `bootstrap`, `reconcile` or `verification`; a verification record also
  names the plan it `verifies` and its `scope` (`since`, the commit extraction read).
  `changeset_create` declares `plan` (`chat` under DrBot); `codebase_extract` declares
  `verification` when it runs with `since` while a plan is active, `reconcile` with `since` alone,
  and `bootstrap` without it. Changesets made before this infer their purpose. `changeset_list`,
  `changeset_show`, `project_status` and the viewer API report it, with the moves allowed from the
  changeset's state (`actions`), and only a bootstrap or reconcile landing stamps `reconciled`.
  `docs/CHANGE_MODELING.md` names the five purposes and what happens to each.
- **`changeset_verify` returns a compact report by default** (#1152). Over MCP the verdict, the
  counts, one line per missing, divergent and probable match, source references and the warning
  come back, with unplanned changes as counts by type; `detail: "full"`, `sections`, `layers` and
  `ids` give more. This repo's largest plan verifies in 5.9 KB instead of 159 KB. `dr changeset
verify --json` still prints the full report.
- **`changeset_verify` lists planned elements with no source reference to copy**
  (`sourceReferences.unreferenced`, #1159), with how to set one by hand, and **warns when the
  as-built changeset is too thin** to match the plan's relationships (#1162).
- **`project_init`, `dr init`, `project_upgrade` and `dr upgrade` add
  `documentation-robotics/changesets/` to `.prettierignore`** when the project uses prettier (a
  config file, a `package.json` dependency or a pre-commit hook), and say so (#1155). prettier
  reformats the YAML dr writes, so every plan commit failed its hooks once.
- **`dr upgrade` and `project_upgrade` say what the migration drops and leaves empty.** The
  preview counts the relationships it would drop, by predicate and source and target type (#1164);
  after applying, the upgraded model is validated and the required attributes each element leaves
  empty are listed (#1166). Neither fills anything in.
- **`dr validate` and `model_validate` say when the model's spec version isn't the one dr
  validates against** (#1168), so errors from a version gap don't read as model errors.

### Changed

- **The active-changeset marker moved to `.dr/`** (#1218). Which changeset a checkout is working
  in is per-checkout state, so the marker is now `.dr/active-changeset`, with the spec reference
  and the analyzer state that `dr init` and `dr upgrade` already keep out of git. It was
  `documentation-robotics/changesets/.active`, beside the changesets that are committed, where it
  was easy to commit and then outlived its changeset in every clone. The old file is still read
  when `.dr/` has no marker, so a checkout that is mid-change keeps its active changeset, and the
  next activate or deactivate writes `.dr/` and deletes the old file. A project that committed
  the old file should commit its deletion. `dr visualize` watches the new file, so the viewer
  still learns of an activation made from the CLI or an agent. A dr older than this change (an
  installed plugin, say) reads and writes only the old file, so mixing the two on one checkout can
  disagree about which changeset is active until both are updated.
- **Bundled viewer bumped to v0.12.0**: `documentation_robotics_viewer` moves `0.11.0` → `0.12.0`
  (`cli/scripts/download-viewer.sh`). The viewer now follows what this release's changeset API
  reports:
  - It treats a changeset by its `purpose` and offers only the moves in `actions`, so a
    verification record or an upgrade record shows as a record with Discard only.
  - It shows base drift before review and before Apply, from the API's `drift` (state, what
    overlaps and why), instead of only when an Apply is refused.
  - Apply can land changes that have no verdict yet, and the review says "Keep all N" before
    anything is decided.
  - Each change in review and in Impact is easier to read, with origin badges and a filter by who
    decided it.
  - The Tier 1 panel shows spend, warming progress, mode and OpenRouter routing.
  - It shows the real spec and CLI versions.
- **Only a base change that overlaps a changeset blocks its landing.** A commit refused a changeset
  for drift whenever any element in the base had changed or been removed since it was created,
  also one the changeset neither edits nor links to, so one landing that edited an element blocked
  every other staged plan until each was forced (#1169 had excepted only additions to the base).
  With a base index, drift now blocks only when the base overlaps a staged change: an element the
  changeset stages any change for (an update, a delete, or a delete then an add) changed or was
  removed (new overlap reason `removed-in-base`), an element it deletes gained a relationship the
  delete would remove (new reason `linked-in-base`), an element at an end of a relationship it adds
  or deletes changed or was removed, the base already has what it adds, or no longer has what it
  deletes. Any other base change is content-free and lands without `force`. Without a base index a changed hash still
  blocks. `dr changeset commit`, `changeset_commit` and its preview, the viewer's Apply,
  `project_status`'s `baseDrifted` and the viewer API's `drift` all read the one rule
  (`StagingAreaManager.detectDrift`).
- **`model_list` fits one tool result by default** (#1187). When 150 elements or fewer match, each
  comes back on one line with its id, name and the first sentence of its description (160
  characters at most, with `…` where something was left out). When more match, the result is a
  summary, counts by layer and type, and says how to list the elements: narrow with `layer` or
  `type`, or pass `detail: "compact"` for all of them. `detail: "summary"` asks for the counts
  outright. `detail: "full"` returns every element whole, as before: a caller that reads attributes,
  source references or metadata from the listing now passes it. The default no longer grows with
  the model: this repo's own model (119 elements) lists in 25 KB instead of 110 KB, which was
  more than an MCP client shows in one tool result.
- **MCP tools name a changeset with `changeset`** (#1158). `changeset_activate`, `changeset_show`,
  `changeset_discard`, `changeset_update`, `changeset_unstage`, `changeset_brief`,
  `changeset_impact` and `model_trace` took `changesetId`; `changeset_verify` and
  `changeset_adopt_source_references` took `planned` and `against.changesetId`. The older names
  are still accepted until the next release, and a call that gives both with different values is
  refused.
- **`changeset_discard` deletes the changeset's folder** (#1173) rather than leaving a `discarded`
  record nothing owns, and clears the active marker when it named it. A committed changeset can't
  be discarded. `dr changeset revert` still accepts one, as it did before: its record is kept and
  marked `discarded`, and the model keeps the changes it applied, which the command now says.
- **`base-index.json` and the active-changeset marker are written the way prettier and
  end-of-file-fixer leave them** (#1155): indented JSON and a final newline.
- **Bundled spec gains `application.message` and the "a declared shape is a schema" definitions**
  (see `spec/CHANGELOG.md`, 0.14.0): 194 node types and 1,001 relationship types. The
  application and data-model layer skills teach the new boundaries.
- **Bundled spec: code can access a database as a whole, and a service serves the view it backs**
  (see `spec/CHANGELOG.md`, 0.14.0). Three relationship types, which brings the catalog to
  1,004: `applicationcomponent accesses data-store.database`, `applicationservice accesses
data-store.database` and `applicationservice serves ux.view`. The application, data-store and ux
  layer skills list them. Additive for a model already in line with the catalog. A model that
  still holds the links spec 0.11.0 removed (`database serves applicationcomponent`, `database
serves applicationservice`, `ux.view serves applicationservice`) now has them rewritten to these
  types by `dr upgrade` (see Fixed, #1164); links an earlier upgrade already dropped are not
  restored by it.
- **Tier 1 is re-measured on those definitions, and Clef stays in hide mode.** The definitions
  changed the criteria Tier 1 sends, which made the 2026-11-16 held-out verdict stale. The held-out
  runs were repeated (`docs/analyzers/TIER1_CALIBRATION.md` section 12) with Tier 0's interface rule
  rewritten to offer object schema, service, event, message and log record, and the gold revised
  under the maintainer's rulings. A fifth held-out corpus, umami, was labelled only after the
  rules and criteria were fixed (section 13). Clef's not-element band is 227 of 231 on the five
  held-out corpora, so it is hidden without the agent as before. Its accept band is 154 of 180
  (85.6%; 65.4% before the rulings, on four corpora), still short of the target, so it stays a
  suggestion the agent confirms. Thresholds are unchanged (0.6, 0.4, 0.6).
- **Bundled spec: a data object is a domain object, and a store-style interface is an object
  schema** (see `spec/CHANGELOG.md`, 0.14.0; wording only). These definitions are part of the
  criteria Tier 1 sends, so the held-out runs were repeated on them
  (`docs/analyzers/TIER1_CALIBRATION.md` section 14). Clef's not-element band is unchanged at 227
  of 231, so hide mode stands. Its accept band is 153 of 178 (86.0%), still a suggestion. The
  evaluation gold follows the same ruling: ten viewer store cards are relabelled from application
  component to data object (`gold-revise.ts --revision store`), which changes neither band. Two of
  the ten, stores that save their state to localStorage, went back to application component on the
  maintainer's ruling that browser storage is I/O; both are file cards, outside the scored set.
- **The application layer skill models a state container as a DataObject.** A Zustand store, Redux
  slice or similar is a `DataObject` when its actions only manage its own state, and an
  `ApplicationComponent` when they call services or do I/O (saving the state to browser storage
  counts); the interface that types it is a
  `data-model.objectschema` that realizes it. The skill used to say `ApplicationFunction`. Existing
  models that hold stores as functions stay valid.
- **A file is never a candidate element.** `codebase_extract` and `dr analyzer classify` build no
  card for a source file (the code graph's `Module` node, one per file): a file is where an element
  was found, recorded as its source reference. The cbm mapping no longer maps `Module`, no Tier-0
  rule names it, and `dr analyzer classify --labels Module` is refused. An import or test-file edge
  now joins the one element each file declares, and is dropped when a file declares none or
  several. An element an existing model sourced at a whole file stays valid and is not reported as
  drift. What the code graph reports no declaration for (entry points, file-based routes, top-level
  constants, buildable projects) is the calling agent's to model, and the application and planning
  skills say where to look. Tier 1's held-out record is re-scored without file cards: not-element
  203 of 207 (hide mode stands), accept 148 of 165 (89.7%, still a suggestion); about a quarter of
  the cards Tier 1 was asked were files.
- **ArchiMate export** writes an `application.message` as an ArchiMate DataObject, since ArchiMate
  has no message element.
- **Internal: `npm test` fails when any of its test blocks fails.** `test`, `test:unit`, `test:all`
  and the `test:coverage*` scripts joined their `bun test` blocks with `;`, so only the last block's
  exit code counted: in the 0.5.0 release prep, 30 failures in the first (`--concurrent`) block still
  exited 0 and would have passed the release workflow's `npm test` gate (and `npm run test:linux --
test`). The blocks now run through `scripts/run-test-blocks.sh`, which runs every block, lists the
  failed ones and exits 1 if any failed. The blocks, flags, paths and `--test-name-pattern`
  exclusions are unchanged.

### Fixed

- **A leftover `.active` marker no longer loses writes** (#1218). The marker
  (`documentation-robotics/changesets/.active`) could name a changeset that was committed,
  discarded or deleted since: committed to git it outlives its changeset in every clone. The model
  then projected that changeset while the write path staged only into a staged one, so `dr add`,
  `dr update`, `dr delete` and the MCP `model_*` tools edited a projected copy of the layer,
  reported success and saved nothing. The marker now counts only while it names a staged
  changeset, on every surface: `Model.load`, `StagingAreaManager.getActive` / `getActiveId` /
  `isActive`, and so the CLI, the MCP tools and the viewer. `dr changeset status` says when a
  leftover marker is being ignored, and `dr changeset deactivate` removes it. A base write from a
  model that is still projecting a changeset (it stopped being staged after the model was read)
  now fails with "The change was not saved" instead of storing nothing. This repository no longer
  tracks its own `.active` file, and the marker has moved to `.dr/` (see Changed).
- **`dr upgrade` rewrites three links it used to drop** (#1164). Spec 0.11.0 removed `database
serves applicationcomponent`, `database serves applicationservice` and `ux.view serves
applicationservice` with no replacement, so the migration dropped every such relationship.
  Context Studio proposals 93d40a94 and 38fa8fa3 have since added the types that say the same
  thing the other way round, and the migration now rewrites the old links to `applicationcomponent
accesses database`, `applicationservice accesses database` and `applicationservice serves
ux.view`, each with source and target swapped, in `relationships.yaml` and in staged changesets
  alike. The rewrite table's generator (`scripts/generate-relationship-migration.ts`) gains a
  `replace-dropped` action for this: a hand-written change record
  (`applied-routes-for-dropped-relationships.json`) names the catalog type that replaces a triple
  an earlier record dropped. The generator stops when no earlier record dropped the triple, when
  the replacement is not in the catalog, or when it links other element types.
- **A plan's verification record can't be landed** (#1172). `codebase_extract` stages what was
  built into it so `changeset_verify` can compare it with the plan; landing it added extraction's
  raw reading of the branch to the model and stamped `reconciled` as if the whole model matched the
  code. The CLI, `changeset_commit`, `changeset_commit_preview` and the viewer's Apply now refuse
  it, `force` or not, and say to land the plan instead. A `since` catch-up with no plan active still
  reconciles. The viewer's drift refusal no longer names a CLI flag.
- **Landing one changeset no longer drifts every other staged changeset** (#1169). The base hash
  covers the manifest, which every landing rewrites. When the hash differs but nothing the
  changeset was staged against changed (its base index), the drift is content-free and doesn't
  block landing. `project_upgrade`'s drift note names `force: true`, not a CLI flag, and `dr
upgrade` lists drifted changesets in its final summary.
- **`dr upgrade` migrates the model in one run** (#1163). With a stale or missing spec reference it
  upgraded the reference and reported success, leaving the model for a second run; it now targets
  the spec dr carries, as `project_upgrade` does, stamps `cli_version` whenever it writes the
  model, and says which spec version the model ends at.
- **`dr upgrade --dry-run | head` no longer crashes with an EPIPE stack trace** (#1167): dr exits
  quietly when the reader closes the pipe.
- **A `.dr/` holding only analyzer state is no longer reported as a broken spec reference**
  (#1168); the upgrade installs the reference instead of "reinstalling" it.
- **`changeset_verify` counts the test cases extraction staged as extraction's** (#1151), so a
  verification of a TypeScript project no longer warns falsely that the as-built changeset says
  little about the code.
- **A missing required attribute's error says what it takes** (#1153): its allowed values and
  default, read from the type's schema.
- **`dr analyzer services` prints one duplicate-ID warning per shared ID, naming each
  `file:symbol`** (#1157), and **`dr analyzer status` names the project root and index file it
  read** (#1156), so the two commands can't silently disagree about which index they see.
- **Integration and smoke test runs rebuild a stale `cli/dist`** (#1161) instead of testing old
  code, and the analyzer subcommand tests run in their own workdir (#1160).
- **`cs-decisions-to-spec` says what changed a file since the export** (#1147) when it refuses a
  stale export, instead of advising a re-export that returns the same revision.
- **`changeset_commit` no longer reports a dialog the client declined at once as the person
  declining.** A decline or cancel within a second is reported as a dialog that could not be
  shown, and the refusal points Claude Code at `changeset_commit_preview`.
- **MCP write tools no longer save over each other's changes** (#1127). Each base-model write
  tool reads the model, edits it and rewrites whole layer files, and a tool working on its own
  `Model` instance (`changeset_commit`'s fresh read, `project_upgrade`'s migration) could save
  stale layers over another call's change, or have its landing reverted, while both reported
  success. The server now holds one lock per project from a write tool's read through its last
  save: `model_add`, `model_update`, `model_delete`, `relationship_add`, `relationship_delete`,
  `gap_accept`, `gap_reopen`, `changeset_commit` (after the confirmation dialog, not during it),
  `project_upgrade` with `apply: true`, and `codebase_extract` from its last check of the model
  through staging. Read-only tools don't wait for it.

## [0.5.0] - 2026-11-17

**Specification Support:** v0.13.0

The extraction release. `codebase_extract` decides far more of the code on its own: infrastructure,
tables, JavaScript and TypeScript test cases and OpenTelemetry exporters from codebase-memory-mcp
0.12 are decided by rule, decision records and docs come back as cards and evidence, cross-repository
edges (opt-in) become cross-model references, and calls CBM matched by name alone no longer become
relationships. Tier 1, a decision model (Clef on
Cloudflare Workers AI or OpenRouter) that classifies the cards no rule decides, is built in and off
by default: a project opts in with `dr analyzer tier1 enable`, under a monthly spend cap, and every
staged change records whether a rule, the model or the agent decided it. Clef's not-element band is
verified on four held-out codebases and hides cards without the agent; its accept band is a
suggestion the agent confirms. Planning gains accepted gaps (connections deliberately left out) and
the changeset review API the viewer's change-by-change review uses.

Bundles spec 0.13.0 (testing catalog cleanup, accepted gaps, new test and `serves` links) and viewer
0.11.0. `dr upgrade` takes models from 0.12.0 to 0.13.0; it removes the two testing attributes the
spec retired (`testcasesketch.inputSelections`, `inputspacepartition.fieldRef`) from elements and
staged changesets, and changes nothing else.

**Upgrading:** run `dr upgrade` (or `project_upgrade`) on each model; a model that carries either
retired attribute fails validation until it does. Install codebase-memory-mcp 0.12.1 or later
(0.12.0's installs were broken), and re-index (`codebase_index`): an index built by another CBM
version now reports as stale. Tier 1 needs nothing unless you opt in.

### Added

- **Tier 1 hide mode: held-out status per band; Clef hides its not-element band**
  (`docs/analyzers/TIER1_CALIBRATION.md` sections 8 and 9). A held-out verdict is now decided band by
  band (`verdictOf`) and reads several held-out corpora pooled with a per-corpus floor
  (`HELD_OUT_POOLING`); the `heldOut` record lists its corpora. A default whose not-element band alone
  is verified (`heldOutBands: ["not-element"]`) puts the model in **hide mode** (`modeOf` = `hide`):
  `codebase_extract` hides that band without the agent on every run, `acceptTier1` calls included,
  counted in `unchanged.tier1NotElement` and named in `unchanged.tier1NotElementCards`, while the
  accept band stays a suggestion staged by `acceptTier1`. Stage mode's serving and criteria checks
  and opt-outs apply (`dr analyzer tier1 set mode suggest` turns the hiding off). `tier1.mode`,
  `tier1_status` and `GET /api/tier1` can report `hide`; the thresholds block carries `heldOutBands`.
  **Clef's `dr-qset-2` defaults are verified for the not-element band** on four held-out corpora (the
  viewer, jaeger-ui, miniflux, eshop: 229 of 233 hidden cards right, lower bound 95.7%), so a checkout
  using Clef on Workers AI moves from suggest to hide mode; its accept band (83 of 127 right) stays a
  suggestion.
- **Tier 1 stage mode, the held-out test, and Clef refitted on the bundled spec** (rollout PR 8 of
  `docs/analyzers/TIER1_DESIGN.md`; results in `docs/analyzers/TIER1_CALIBRATION.md` sections 6
  and 7). No shipped model is in stage mode: Clef's accept band did not pass the held-out test, so
  no model stages elements without the agent (Clef's not-element band is in hide mode, above).
  - Stage mode in `codebase_extract`: for a question set and model whose default thresholds are
    `held-out` (verified on B5, the viewer corpus, for the same serving and criteria), the accept
    band is staged without the agent, through the Tier-0 planner path (within `layers`, validated,
    never `retyped`), with `origin.confirmed: "auto"` on the adds and their relationships; the
    not-element band is hidden and counted (`unchanged.tier1NotElement`, `tier1.hidden`), its names
    listed (`unchanged.tier1NotElementCards`), not recorded as a decision, and `next` says how to see
    them (`tier1: false`, or `set mode suggest`); escalate cards stay cards; `acceptTier1` runs as a
    normal run there, with a note. `preview` asks Tier 1 nothing, so it doesn't count what stage mode
    would stage or hide. Every other model keeps suggest mode exactly as before.
  - `tier1.json` `mode`: `"suggest"` opts out of stage mode (`dr analyzer tier1 set mode suggest`;
    `set mode auto` undoes it); `"stage"` can't be set. Overridden thresholds always suggest. The
    run's `tier1` block (`mode`, `modeReason`), `tier1_status`, `GET /api/tier1` (schema and
    `docs/api-spec.yaml`), `dr analyzer tier1 status` and `project_status` show the mode.
  - The held-out test in `bands.ts`: `TIER1_TARGETS` (provisional: type precision 0.88,
    not-element precision 0.90), `HELD_OUT_MIN_CARDS` (30 per band), `HELD_OUT_RULE` (`lower-bound`:
    the band's Wilson 95% lower bound on the held-out corpus clears the target; `within-interval` as
    a documented alternative), `heldOutVerdict`, `verdictOf`, `wilson`, and a `heldOut` record on a
    default (counts, serving, criteria digest). `tier1ModeFor` / `resolveTier1Mode` give suggest mode,
    with a `modeReason`, for another serving or other criteria than the held-out run's.
  - The classify-eval harness: the B5 corpus `data/viewer` (300 cards from the viewer at 607ca095,
    gold labels, Clef's predictions), `held-out.ts`, `fit-stability.ts` (margins, ties,
    leave-one-corpus-out and bootstrap of a fit), `label.ts --estimate` (cost before labelling) and
    `--sync --max-usd`, `report.ts --bands --corpora` writing its own file, `compare.ts --corpus
a,b,c` (pooled paired test), `fit-thresholds.ts` printing grid ties, and decision-model
    predictions recording `criteria_digest`.
- **Tier 1's cache fill in the `codebase_index` job, `warming`, and ledger pruning** (rollout PR 7
  of `docs/analyzers/TIER1_DESIGN.md`, section 4.4).
  - When the checkout opted in to Tier 1 (`tier1.json`) and it is ready, the index job goes on
    after the index with a `classifying` phase: `dr analyzer classify`'s Tier-1 pass, the same code
    (`classifyReportWithTier1`), over every Tier-0-undecided card, filling the answer cache within
    the monthly cap, with ledger source `index`. It never stages, writes a changeset or writes the
    model. Not opted in, there is no phase, no network and the job record is unchanged. The record
    is `done` as soon as the index is, so codebase tools run meanwhile; `progress.phase` is
    `classifying` and a new `tier1` field has the fill's state (`running`, `done`, `stopped` at the
    cap or with the provider unavailable, `cancelled`, `skipped` when opted in but not ready,
    `failed`), cards done of total, counts, cost so far, the estimate made before the first request
    (cards without a cached answer, cost, time) and seconds left, then the month's spend and the
    run's output folder. None of its outcomes fails the index. A forced or newer run stops a running
    fill (SIGTERM: nothing more is asked, the cache isn't compacted nor the ledger pruned, what was
    asked stays cached and recorded) and fills from there, so two fills never run at once; a fill
    whose process died reads as `failed`. The fill is marked running in the same write that marks
    the index done, the record's read-check-writes (the child's updates, a new run replacing the
    last) take a lock of the record's own, and a fill whose record now belongs to another run stops
    at once, so no fill runs untracked. `codebase_index` gains `tier1: false` (no fill for that run)
    and `cancelFill: true` (stop a running fill without re-indexing), its status poll with `wait`
    waits on a running fill, and `next` says the fill is running and that `codebase_extract` can
    run. The
    job log names the provider and model only, never a key or account id. `dr analyzer index` on
    the command line never fills.
  - `warming`: while a fill runs, `codebase_extract`'s `tier1` block, `project_status.tier1`,
    `tier1_status` and `GET /api/tier1` say `state: "warming"` with the fill's progress
    (`warming`: `jobId`, `startedAt`, `cards`, `costUsd`, `etaSeconds`); `project_status.indexing`
    gains `tier1`. A `codebase_extract` run whose uncached cards fit what its time lets Tier 1 ask
    (counting on half the median rate, since it shares the provider with the fill) asks them
    itself; one with more sends nothing to Tier 1, stages nothing and returns `warming: true`
    with what a run would stage, and says to wait for the fill or pass `tier1: false` (after the
    fill the same call answers every card from the cache at no cost). `acceptTier1` is never held.
  - The run loop re-reads the month's spend every 20 cards, at least every second, and after every
    card once this run's allowance or the month's remainder at its last read is within 20 (allowance)
    or 40 (month) cards' cost. Processes asking at once (the fill and `codebase_extract`) then pass
    the cap by at most the cards they have in flight, provided no process spends more than 40 cards'
    worth between another's re-reads (about a second plus one card): at the default concurrency of
    4 that holds; several processes at concurrency 16 could pass it by what they spend beyond that
    in one such interval. Before, each re-read only every 20 cards, and two runs from the same
    remainder could each spend all of it (tests: an even pair spent 2x the cap, an uneven pair ten
    cards past it; both now stay within the cap plus their in-flight cards).
  - The spend ledger is pruned at the end of a full run (the fill, `dr analyzer classify` over
    every card, not a cancelled one): lines dated before last month (UTC) and lines that aren't JSON
    are dropped, under the append lock, keeping the file's mode; every other line is kept, a newer
    CLI's (an unknown source) included, so the month's spend and the cap read the same. A ledger
    that is a symbolic link isn't pruned (a warning says so). Temporary files a dead prune or cache
    compaction left are removed by the next one.
  - A ledger write that fails stops Tier 1 with `unavailable (ledger)`, no longer `provider`.
  - `GET /api/tier1`: `state` may be `warming` and the body has an optional `warming` object
    (additive; `docs/api-spec.yaml` regenerated, with a `warming` example).

- **`GET /api/tier1` and `origin` on changeset changes in the visualization server's REST API**
  (rollout PR 5 of `docs/analyzers/TIER1_DESIGN.md`, the REST half; the viewer reads them next).
  - `GET /api/tier1` returns Tier 1's state for the served project (`on`, `capped`, `off`,
    `misconfigured`, `no-credentials`; every state but `on` has a `reason`, `capped` saying when the
    cap resets and how to raise it), provider, model, cap, this month's spend against the cap
    (`month`, with `percentUsed`: 0 to 100, null for a cap of 0), `nearCap` (80% of the cap or
    more, before it is reached), spend by source, the cache, where each credential comes from (never
    its value) and two sentences for a person (`summary`, `note`). It is the `tier1_status` MCP
    tool's body from the same code, without the probe: the endpoint sends nothing to a provider,
    writes, locks and deletes nothing (a project that hasn't opted in gets `state: "off"` and no
    `.dr/`), and holds no key or account id. Same bearer auth as the other `/api/` routes (header or
    `?token=`); `?analyzer=` picks another analyzer than the active one.
  - The status views (`GET /api/tier1`, `tier1_status`, `dr analyzer tier1 status`) read the cache
    with a new read-only `Tier1Cache.peek()`: file sizes and streamed line counts, remembered per
    file by size and modification time, never parsing, so they no longer discard a cache file of
    another format version or take its lock (an older `dr` serving the viewer could delete a cache
    a newer CLI filled). `cache.entries` there counts lines; `dr analyzer tier1 cache status` keeps
    the exact count. They read the ledger once, skip the ledger and cache when `.dr`,
    `.dr/analyzers` or the analyzer's folder is a symbolic link (with a warning), and give each git
    call 3 s. `dotDrIgnored` is `null`, with no warning, when git can't say (outside a work tree).
  - A `tier1.json` validation message no longer quotes a credential's name that isn't one the
    providers use: a key pasted as a name is described by its length, like other settings.
  - `origin` (who decided a change: `tier0` with its rule, `tier1` with model and probabilities, or
    `agent`) is documented on each change of `GET /api/changesets/:changesetId` and on each unstage
    tombstone's change (`ChangeOriginSchema`, a `ChangeOrigin` component in `docs/api-spec.yaml`).
    The server already returned it; changesets without it validate as before. No WebSocket message
    carries changes (`changesets.updated` sends ids), so none changes.
  - `tier1_status` gains `nearCap` and `month.percentUsed`, `reason` when capped, and its `summary`
    adds the 80% warning when it applies.
  - `origin` in one line (`tier1 clef p=0.82/0.71 confirmed=agent`, `tier0 node-mapping:Route`; the
    stored provider id `@cf/cloudflare/clef` is shown by its short name through the model registry)
    in `changeset_show`'s summary entries, `changeset_brief`'s compact changes and build view (a
    large plan's `changesByType` counts each type's changes per decider in `byOrigin`), and an
    Origin column in `dr changeset staged`, whose `--json` carries the full `origin` object and
    `originLabel`. Only changes that carry an origin show one.
  - `docs/api-spec.yaml` is written with YAML 1.1 quoting (so `"on"`, `"off"` and ISO times stay
    strings for YAML 1.1 readers) and without anchors.

- **Tier 1 in `codebase_extract`, in suggest mode, with provenance** (rollout PR 4 of
  `docs/analyzers/TIER1_DESIGN.md`). A checkout that hasn't opted in makes no network call, and
  sees two changes: the result's `tier1` field is now a block (`state: "off"` and how to enable
  it) instead of a sentence, and `origin` (below) appears on the adds and relationship-adds
  `codebase_extract` stages and in its extraction record, as `{by: "tier0", rule}`.
  - Opted in, a first planning pass finds the cards Tier 0 narrowed or left open, and Tier 1
    answers them (cache first, then the model within the month's cap and the run's time: it stops
    asking 20 s, or a quarter of the budget, before `codebase_extract`'s 100 s end, and the rest
    escalate). Each asked card carries a `tier1` hint (band, layer, type, probabilities, runners-up,
    significance, concerns, or why it has none); cards sort the accept band first and the
    not-element band last. The `tier1` block reports state, provider, model, mode, thresholds,
    counts, cost, the month's spend against the cap and the notice naming who received code. A
    provider failure leaves the run as Tier 0. Tier 1 is never asked about a symbol that has an
    element, and its answer never produces `retyped`.
  - Suggest mode only: Tier 1 alone stages and hides nothing. `acceptTier1: true` stages the accept
    band from cached answers only (nothing sent), through a second planning pass, so accepted
    elements get naming, attributes, validation and their mapped relationships as Tier-0 decisions
    do. It accepts only a card the extraction record showed in the accept band with the same layer
    and type, so answers another process cached, a threshold change or a changed answer are never
    staged unseen: those stay escalate cards with a reason, and `next` says to run without
    `acceptTier1` first. With `layers`, an accept answer outside them shows as escalate with why,
    so nothing drops out of both the adds and the cards. It is refused while Tier 1 isn't on, for a
    model without thresholds, and with `page`, `reject`, `clearRejected`, `preview` or
    `tier1: false`.
  - Tier 1's time never fails the run: it stops asking before the budget's end by a reserve sized
    from the measured first planning pass (at least 20 s), and its time isn't counted when the run
    is checked before staging. A run whose model or changeset moved while Tier 1 was answering
    stages nothing and says to rerun (the rerun is answered from the cache). A cancelled request
    stops Tier 1 at once.
  - Messages about `tier1.json` quote a provider, model, setting name or credential name only when
    it looks like an id; anything key-like is described by its length.
    `tier1: false` skips Tier 1 for a run. `debug.applyNotElement` in `tier1.json` (not in the
    tool's schema) makes `acceptTier1` also record the not-element band as not-an-element decisions.
  - `origin` on staged changes (`Change.origin`, optional): every add and relationship-add
    `codebase_extract` stages says who decided it (`tier0` with its rule, or `tier1` with question
    set, provider, model, upstream, probabilities and `confirmed: "agent"`); a relationship inherits
    the origin of the decision that created its end. It sits beside `after` in `changes.yaml`, is
    never written into an element on landing, and is kept in unstage tombstones (`compactChange`)
    and through every load and save of the changeset. The extraction record's `staged` entries
    carry it too (`agent` for a card the agent staged).
  - New MCP tool `tier1_status`: state and why, provider and model, where each key comes from
    (never its value), this month's spend against the cap and by source, and the cache; `probe:
true` sends the probe (one synthetic card, no project code) and records its cost. It writes no
    configuration. `project_status` gains a `tier1` section (state, provider, model, the month's
    spend). `dr analyzer tier1 status` shares the same code and gains `bySource`.

- **Tier 1 (decision-model classification): the opt-in, the monthly spend cap, the cache's upkeep
  and `dr analyzer classify` with Tier 1** (rollout PR 3 of `docs/analyzers/TIER1_DESIGN.md`). Off
  until a person enables it per checkout; `codebase_extract` doesn't use it yet (PR 4).
  - `dr analyzer tier1 enable --provider cloudflare-workers-ai --model clef` writes
    `.dr/analyzers/<analyzer>/tier1.json` with mode 600, after adding `/.dr/` to `.gitignore` when
    nothing ignores it (refusing to keep keys in the file when a `!` rule un-ignores `.dr/`). Before
    any prompt or write it refuses outright when git tracks a file under `.dr/analyzers/<analyzer>/`
    (an ignore rule doesn't untrack it) or when the way to `tier1.json` goes through a symbolic
    link. Keys are prompted for without echo, or come from `CLOUDFLARE_ACCOUNT_ID` and
    `CLOUDFLARE_API_TOKEN` (`--use-env`; the CLI reads no `.env` file). It then sends the probe, a
    synthetic card with no project code, when the month has more left than the probe costs.
    `--monthly-cap <usd>` and `--concurrency <n>` set those.
  - Every time the file is read, Tier 1 refuses it when git tracks it, when it is reached through a
    symbolic link, or when it holds keys and is readable by group or others; a looser mode without
    keys is a warning (skipped on Windows, and said). Keys never appear in output, errors, JSON or
    the run's files, and the account id only by its last four characters (provider errors echoing
    it are shortened); `status` says where each key comes from.
  - `dr analyzer tier1 disable` deletes the file (`--clear-cache` also the cache; the spend ledger
    stays), `set <monthly-cap|concurrency|model|upstreams> <value>` changes one setting and keeps keys
    and mode, `status` shows the state, the model, the key sources and this month's spend, `test`
    sends the probe, and `cache status` / `cache clear` (`--qset`, `--model`) show and delete the
    answer cache, `clear` saying what a refill costs.
  - Spend: a per-checkout ledger (`.dr/analyzers/<analyzer>/tier1-spend.jsonl`, one line per card
    as it finishes, so an interrupted run loses at most its in-flight cards), the calendar month in
    UTC, and a cap of **$20 a month by default** (`monthlyCapUsd`). A run asks only what the
    month's remainder covers (in-flight cards commit the most a card has cost so far, and the month
    is re-read every 20 cards so another process's spend counts), at the cap sends nothing more and
    still serves cached answers (state `capped`, with the message saying how to raise it), warns at
    80%, and with a cap of 0 sends nothing. Failed cards' billed usage (a first stage that answered,
    a 200 that couldn't be read) is recorded too. Probes count. A ledger that can't be read makes
    Tier 1 `misconfigured` for the run.
  - The run loop (`classifyTier1`): cache first, then a pool of `concurrency` (default 4) with a
    deadline; a 429 halves the pool and the card is asked again; 401/403 stops at the first; five
    cards failing in a row, or every asked card failing, stops the run as `unavailable`, and every
    unanswered card escalates. Each run over every card compacts the cache (`compaction.json`
    records it).
  - `dr analyzer classify` without `--tier0-only` runs Tier 1 on the Tier-0-undecided and narrowed
    symbols when the checkout opted in, printing who receives card text before the first request
    and the bands, cost and month's spend after; otherwise it runs Tier 0 and says why Tier 1 is
    off. `--json` / `--output` gain a `tier1` block and each asked result's decision and band. Run
    output goes to `.dr/analyzers/<analyzer>/classify/<run-id>/` (`decisions.jsonl`,
    `summary.json`; the last 20 runs are kept). It never writes a changeset. `--tier0-only` never
    touches the network.
  - `askCard` renders the card's state with the query's own question set (`card` in the query), so
    a state can't be sent or cached under another question set's id; a pre-rendered `state` is for
    harness variants.

- **Changeset review API** for the viewer's change-by-change review (all additive; old changesets
  load unchanged):
  - `PUT /api/changesets/:id/review` records the reviewer's verdict per change (`keep`, `drop`,
    `ask` with an optional note, or `null` to clear), keyed by sequence number and stamped with the
    revision and time. Stored in `review.yaml` in the changeset's directory under its file lock;
    staged changesets only (409), unknown sequence numbers 422. Broadcasts `changesets.updated`.
    Recording a decision takes that revision number (as an unstage does), so a rewrite in place or
    an unstage after it always has `removedAt > atRevision` and reads as revised or withdrawn.
  - `GET /api/changesets/:id` adds `revision` (the changeset's `nextSequenceNumber`), `origin`,
    `unstaged` (the tombstones), `review`, and on each staged `delete` its `blockers`: relationships
    in the projected model that still name the element and that the changeset does not delete.
    `GET /api/changesets` entries add `description`, `origin`, `revision` and
    `review: { decided, total, asked }`.
  - `POST /api/changesets/:id/commit` takes an optional `{ drop, deleteBlockedLinks }`. Dropped
    changes, and the relationship-adds and updates that depend on an element a dropped add creates,
    are unstaged (tombstoned) and left out; a delete with blockers is refused (422 with `blockers`)
    unless named in `deleteBlockedLinks`, whose relationships are then deleted with it. The response
    adds `dropped` and `linksDeleted`. A failed commit puts the dropped changes back. Without either
    field the commit is exactly as before.
  - Changesets record their `origin` in metadata.yaml: `plan` (`changeset_create`), `extract`
    (`codebase_extract`), `cli` (`dr changeset create`), or `chat` when DrBot creates one in
    `dr visualize` (it now runs with `DR_CHANGESET_ORIGIN=chat`).
  - `changeset_show` and `changeset_brief` return the reviewer's verdicts (`review.decisions`, with
    notes and whether each still applies), so DrBot sees what was asked and dropped.

- **`dr init` and `dr upgrade` keep `.dr/` out of git** (and the `project_init` and
  `project_upgrade` MCP tools). `.dr/` holds the per-checkout spec reference and analyzer state,
  which the CLI recreates, but nothing ignored it in a new project. They now append `/.dr/` to the
  project's `.gitignore` when git (or, outside git, that file) doesn't already ignore the folder,
  and say so; a `.gitignore` that un-ignores it (`!/.dr/`) is left alone with a warning, and files
  git already tracks under `.dr/` are reported with the command that untracks them
  (`cli/src/core/dot-dr-ignore.ts`). The `.cbmignore` comment and `docs/CHANGE_MODELING.md` no
  longer say DR's folders are all committed: only `documentation-robotics/` is.

- **`dr changeset verify --adopt-source-references`**, the CLI form of the
  `changeset_adopt_source_references` MCP tool, through the same code
  (`adoptVerifiedSourceReferences` in `cli/src/core/source-reference-adoption.ts`): it copies onto
  the plan the source references its as-built matches have and it lacks. Exact matches by default;
  `--ids <a,b>` confirms probable ones; never from as-built elements extraction didn't stage;
  refused when the plan and `--against` are the same changeset. Plain `dr changeset verify` stays
  read-only, and its text report now lists those references under "Source references the plan
  lacks".

- **Accepted gaps** (#1026, spec: the base node's optional `accepted_gaps`). An element can record
  that a connection the catalog allows for its type is deliberately absent, with the reason, so a
  plan stops asking the same question on every pass:
  - `gap_accept` and `gap_reopen` (MCP) stage the decision into the active changeset, refused with
    none active: the human approves it when the changeset lands. `gap_accept` refuses a triple the
    catalog doesn't define or marks `required`, and a connection the element already has.
  - `changeset_brief` lists an unwired connection or peer-pattern gap that matches an accepted gap
    as accepted, with its reason, not as open: under `accepted` on the element's `unwired` entry and
    in a new `acceptedGaps` section (also `sections: ["acceptedGaps"]`), marked when staged in this
    changeset or contradicted by a relationship the plan wires anyway. The delta lists gaps accepted
    and reopened since, and doesn't count them as wired or new.
  - `model_show` lists an element's accepted gaps next to its relationships; `spec_type` takes
    `element` and marks the relationships it accepted as gaps.
  - `codebase_extract` doesn't stage a relationship an accepted gap says is absent; it reports it
    under `acceptedGaps.contradicted`. `changeset_verify` reports an accepted gap in the plan that
    the build contradicts (`acceptedGaps.contradicted`; a match becomes `diverges`) when the plan
    staged the gap or the build added the contradicting relationship; a gap inherited from the base
    that an older relationship contradicts is a note (`acceptedGaps.preexisting`).
    `codebase_verify` reports one on a matched operation whose route handler the model holds as an
    application function, for the gap `--realizes--> application.applicationfunction`.
  - Validation is informational only: `model_validate` returns `acceptedGaps` (count and notices:
    entries the spec's `accepted_gaps` item schema rejects, triples the catalog doesn't define or
    marks required, duplicates, gaps the model's relationships contradict) beside the result, and
    `dr validate` prints them; neither counts them as errors or warnings. A malformed hand-edited
    entry is kept on save.

- **`changeset_verify` lists the source references a plan is missing; `changeset_adopt_source_references` copies them.** A plan's
  code-level elements are drawn before the code exists, so they have no `sourceFile` or
  `sourceSymbol`; landed that way, the model can't tie them to the code, and the next
  `codebase_extract` offers their symbols again (adding one fails, since its id exists). The report's
  `sourceReferences.missing` lists each matched plan element whose as-built match has a source file
  and symbol the plan lacks, with the reference it would carry, and `next` says how to copy them.
  `changeset_verify` stays read-only; the new `changeset_adopt_source_references` tool (same
  `planned` and `against`) stages them into the plan in one write: an add is rewritten in place, an
  update gets one more update. It copies exact matches only; a probable match is skipped until its
  planned id is passed in `ids`. A match against an element extraction didn't stage (`builtByAgent`,
  other than one only edited elsewhere after extraction) is listed but never copied. DrBot gets the
  tool in changeset mode, not read-safe mode. The `dr_change_planning` skill and the server
  instructions add the step (#1096).

- **`codebase_extract` rejects whole files and folders** (#1097). A `reject` item can be
  `{files: "docs/**", reason}` (a file, a folder or a glob relative to the codebase root): every
  undecided card of the last run in matching files is recorded, instead of one item per card. A
  pattern that matches no card is refused and nothing is recorded.
- **`codebase_extract` suggests `.cbmignore` for noise folders** (#1097). When at least 20 cards are
  undecided and up to three folders that no model element names hold more than half of them, the
  result lists them in `ignoreCandidates` and `next` suggests adding them to `.cbmignore` (and
  re-indexing), or rejecting them by `files`.
- **`codebase_extract` says how far a `since` range reaches** (#1097). A run whose range is longer
  than 50 commits, or leaves more than 200 cards, returns `range` (its commits, changed files and
  cards, and narrower `since` refs 10, 25, 50 and 100 first-parent commits back, each with an
  estimate of its cards), and `next` asks to check the range with the user. `preview: true` returns
  the same counts and what a run would stage without staging or recording anything, so a long range
  can be checked before it runs. The run itself is never held back.

- **`codebase_extract` finds JavaScript and TypeScript test cases.** A Jest, Vitest, Bun, Mocha or
  Playwright test case is an anonymous `it()` / `test()` callback with no codebase-memory-mcp
  node, so TS and JS projects got no testing elements. Extraction now reads each JS/TS test file
  (CBM's `is_test` modules, or DR's test-path pattern) with the TypeScript parser and makes one
  card per call: an `it` / `test` (with `.skip`, `.only`, `.each`, template-literal titles) is
  staged as a `testing.testcasesketch` named by its title path (`ModelLoader > loads every
layer`); a `describe` is rejected as an element and gives its title to the cases in it. The
  test module's `CALLS` and `HTTP_CALLS` are attributed to the cases whose callback calls the
  callee as CBM spells it (`writeFile`, `Model.load`; `fs.writeFile` is not `writeFile`), or
  quotes the route's whole URL path (not a longer path that starts with it, and with the same
  method when the code says it), and to the case CBM's line is in, and become `tests`
  relationships: only into production code (not test helpers, mocks or fixtures) the test file
  imports or CBM resolved through its imports, never into a symbol CBM bound under another name,
  and with the rule that a member call counts only when the file uses or imports the class.
  Calls made only in hooks or at module scope link nothing; a call with no line that no case
  names is attributed to every case in its file, an HTTP call only when the file has one case.
  A case's id is cut at about 100 characters with a short hash of its title path; its name and
  source symbol keep the whole path. An extracted test case whose title the file no longer has
  is listed as a candidate delete. `typescript` is now a runtime dependency (loaded only when
  extraction reads a test file). #1083

- **`codebase_extract` reads decision records and docs from the index (CBM 0.12+).** Each active
  architecture decision record (an `ADR` node: a Markdown or reStructuredText record CBM indexes)
  with no element yet comes back as a `decision-record` card, with its decision, context,
  consequences, the records it supersedes and the code it names, for the agent to propose a
  `motivation.principle`, `constraint` or `assessment` sourced to the record. A superseded,
  deprecated or rejected record gets no card; it is listed under `documentation.decisionRecords`,
  and an element sourced only from retired records is a candidate delete (`decision-superseded`).
  With `since`, a record the range changed is in scope even when no element names its file, and a
  retired record also when a record that supersedes it changed. Cards also
  carry up to two `docs` entries, the doc sections that mention their symbol or name their file
  (`MENTIONS`, `REFERENCES_FILE`), with a short excerpt, as evidence for the description the agent
  writes; staged elements with no description that the docs describe are listed under
  `documentation.describe`. Changelogs are left out. (#1085)

- **`codebase_extract` models infrastructure and tables from what codebase-memory-mcp already
  extracts.** CBM `Table` nodes become `data-store.collection` elements (collectionType `TABLE`),
  `Image` and `Chart` nodes `technology.artifact`, and `Process` nodes (programs the code launches)
  `technology.systemsoftware`. `Resource` nodes map by kind: a compose service, Deployment,
  StatefulSet or DaemonSet is a `technology.node`, a Kubernetes Service a
  `technology.technologyservice`, a Secret a `technology.artifact` of artifactType `configuration`;
  other kinds go to the agent.
  A name declared in several files (a table in each SQL dialect's schema, a compose service in each
  compose file) is one element with every file as a source location. `INFRA_MAPS` becomes
  node `realizes` technology service and compose `depends_on` becomes node `depends-on` node. A
  `since` extraction keeps SQL, Dockerfile, compose, Kubernetes and Helm changes in scope, not
  every YAML file (lockfiles and CI workflows stay out). A compose service and a Kubernetes Service
  of one name stay two elements. On spring-petclinic and the
  FastAPI template every hand-labelled infrastructure element is found (precision 94% and 69%; the
  misses are dev and test tooling). Adds whose required attribute the graph doesn't give (a
  technology service's serviceType, a program's softwareType) come back as
  needs-attributes cards. Measured with `cli/scripts/classify-eval/infra-report.ts` against new
  gold (`data/<corpus>/infra-gold.json`).
- **`codebase_verify` checks the data-store, technology and testing layers, not just the API
  layer.** SQL tables are checked against data-store collections; compose services, Kubernetes
  objects (a Secret as a configuration artifact), images and launched programs against technology
  elements; and test cases, with the `tests` relationships of the ones that match, against
  the testing layer. The code side is extraction itself, so verify and `codebase_extract` agree on
  what counts as the same element. Each layer is reported under `layers` with the matched /
  in-code-only / in-model-only buckets. The default is every layer with a check; `layers` picks
  some, and the top-level buckets stay the API layer's. A model element sourced to a file the
  analyzer didn't index, or parsed only in part, lands in a new `not_indexed` bucket (from
  codebase-memory-mcp's `check_index_coverage`), not in drift, unless the file no longer names it.
  The API layer gets the same bucket. Elements the check can't see are counted, not reported as
  drift: no source file, a location of another kind (a collection is checked only against `.sql`
  files, a node or service only against a compose or Kubernetes manifest and its `Kind/name`
  symbol), a type with no file (system software, an image), or a TypeScript test case. Recorded
  not-an-element and not-a-relationship decisions and `.dr-verify-ignore.yaml` apply to these layers
  too (an `ignored` bucket). A layer whose check fails is listed under `layers_not_verified` with
  the reason, and the other layers' results stand. `dr analyzer verify --layer <layer>` takes the
  new layers too, and its text and markdown reports list them (without an empty API summary when
  the API layer wasn't asked for).

- **`codebase_extract` with `since` asks codebase-memory-mcp which symbols changed.** CBM's
  `detect_changes` seeds decide which cards say `changedInRange`, in place of DR mapping git's
  changed lines to the cards; module and route cards, which CBM doesn't seed, keep the file and
  line rule, as do the test case and test suite cards DR makes itself, and the cards of a file CBM
  seeds whole (it does for a pure insertion) unless git says the whole file is new in the range.
  `preview: true` reports `scope.changedSymbols` and the impacted count too. DR still maps the lines itself when the analyzer has no `detect_changes`, the call
  fails, the index hasn't seen an uncommitted edit, CBM diffed from another merge base, or CBM
  missed a file git says changed. `scope.changedSymbols` says which was used and why. The
  git-HEAD freshness gate is unchanged.
- **`impacted` in the `codebase_extract` result**: existing model elements whose code calls what
  the range changed (CBM's impacted callers, with the `via` symbol and edge and the hop), credited
  to the class or module when the caller has no element of its own. Elements whose own code
  changed are left out. They are review hints, never staged, and `next` names them. The CBM tool
  contract lists `detect_changes` as optional.

- **`codebase_extract` decides OpenTelemetry exporter endpoints.** An `OTEL_EXPORTER_OTLP_ENDPOINT`
  (or its traces, metrics or logs variant, or the Jaeger or Zipkin endpoint) that a compose file,
  Kubernetes manifest or Dockerfile declares is staged as an `apm.exporterconfig` named
  after its container, with `type` from the key and `endpoint` from the declaring line, and
  `protocol` and `compression` from the same container's `OTEL_EXPORTER_OTLP_PROTOCOL` and
  `_COMPRESSION` keys (the signal's own keys first; a Jaeger or Zipkin exporter's protocol from
  its own `OTEL_EXPORTER_JAEGER_PROTOCOL` or `OTEL_EXPORTER_ZIPKIN_PROTOCOL`, and no compression).
  Other environment variables are not elements, and a variable the code only reads makes no card.

- **`codebase_extract` can attach codebase-memory-mcp's architecture clusters as evidence
  (`clusters: true`, off by default).** It asks `get_architecture` for `system_structure` (polled
  through CBM's `pending` answer while the cards are built, for at most 20 s more and never past
  the run's budget) and the Louvain `clusters` (at most 10 s, skipped when under 2 s of the
  budget is left; `clusters.communitiesMissing` says why they are missing). Each call is raced
  against its limit, so a slow answer can't push the run past its budget; a `preview` doesn't ask.
  A card in a component candidate that spans several files carries it as `cluster`, the largest such
  clusters come back as `clusters.proposals` for the agent to name as application components or
  dismiss (at most 10, each with 5 files and 5 symbols), and the Louvain communities as
  `clusters.communities` (at most 8). Nothing is decided or staged from them, and a run whose
  clusters are still pending or unavailable carries on without them and says so. Off by default
  because, on the eval corpora, the evidence did not improve component assignment
  (docs/EXTRACTION_STRATEGY.md, "Architecture clusters"). `get_architecture` joins the analyzer's
  optional tool contract.

- **Cross-model references from codebase-memory-mcp's cross-repository edges (opt-in).** For code
  that calls services in other repositories, `codebase_index` takes `crossRepo: [{codebase, model?,
modelPath?}]`: each repository is tied to a model the manifest declares under `models:` (by name,
  or by its origin remote matching the declared `url`) and recorded in
  `.dr/analyzers/cbm/cross-repo.json`. Each index run then ends with CBM's
  `cross-repo-intelligence` pass against them, and `codebase_extract` stages a reference
  (`@model/layer.type.name` in the calling element's `references`, never a relationship) to the
  other model's operation for each `CROSS_HTTP_CALLS` call, or to its handler's element, with the
  first predicate the catalog allows. A reference is verified against the other model on disk;
  with no model there it is staged unverified, to the id extraction gives that route, and says so;
  a later run that can verify it replaces the guess. A target whose model the manifest no longer
  declares is left out (`crossModel.undeclared`, with a warning), an unreadable `cross-repo.json`
  is a warning rather than silence, and layer files of the other model that can't be parsed are
  listed (`crossModel.unreadableModelFiles`). References staged on existing elements are recorded
  as extraction's updates, so `changeset_verify` doesn't credit them to the agent.
  `CROSS_CHANNEL` and the unobserved kinds are counted, not mapped. Projects without `crossRepo`
  see no change. See `docs/analyzers/CBM_MAPPING_INVENTORY.md`, "Cross-repository edges".

- **`dr analyzer classify --tier0-only` includes the JavaScript and TypeScript test cards.** With
  the codebase root, it reads the test files as `codebase_extract` does and reports a `TestCase`
  card per `it` / `test` (decided `testing.testcasesketch`) and a `TestSuite` card per `describe`
  (rejected), after the graph's cards, so its counts and extraction's can be compared (fastapi: 61
  cases and 10 suites in both). `--label TestCase,TestSuite` selects them alone; `--file`,
  `--exclude` and `--limit` apply to them too.
- **Extraction stages `technology.node composes technology.artifact` for a workload or compose
  service and an artifact it references:** its container image, or configuration it reads, such as
  a Secret through `secretKeyRef`. CBM records the reference as a `USAGE` edge; the `USAGE` mapping
  had only data-object targets. On the infrastructure eval, 12 of the 20 gold relationships are now
  produced (4 before): petclinic 6 of 11, fastapi 6 of 9.
- **Edge mappings: a predicate preference that names both `from_types` and `to_types` is a scoped
  pair** (`cli/src/analyzers/edge-relationships.ts`). The mapping-level `from_types` / `to_types`
  don't restrict it, so one CBM edge can map a second, unrelated pair of types without widening its
  other targets.
- **`npm run test:linux`** (#1093) runs a CLI test suite in a Linux container set up like the
  release workflow's test gate: the workflow's Node and codebase-memory-mcp versions, the latest
  Bun, `npm run build:ci`, `CI=true` and `GITHUB_ACTIONS=true`, a non-root user. It tests the
  committed HEAD, copied in with `git archive`, and mounts nothing, so the host's `node_modules` is
  left alone. The default suite, `test:integration`, is the quick check for development;
  `npm run test:linux -- test` runs the gate's full `npm test`. `/dr-release-prep` and the
  `dr-release-preflight` agent run the full gate before tagging, and a failure blocks the release.
  In 0.4.0 the macOS preflight cleared and the tag's Linux run failed, in one integration test and
  one unit test.

### Changed

- **Tier 1's layer criteria leave out each layer's "Modelling rules:" paragraph** (rollout PR 8;
  `layerScopeCriterion` in `src/analyzers/classifier/criteria.ts`). Since spec 0.11.0 those
  paragraphs (which predicates a layer's elements use) tripled the layer criteria and cost Clef 11
  points of layer accuracy; without them it is back to 88.9% pooled (spec 0.10.0: 90.1%). The spec is
  unchanged, and so are the type criteria and the classify-eval labelling prompt. **The criteria
  digest changes, so every card misses Tier 1's answer cache once** after the upgrade: the first
  opted-in run (or the index job's fill) asks again, within the monthly cap.
- **Clef's `dr-qset-2` default thresholds are (0.6, 0.4, 0.6)**, fitted on the bundled spec 0.12.0
  with the layer criteria rule at the provisional targets (rollout PR 8), `in-sample`. Same values
  as the spec-0.10.0 defaults, with a new fit record and B5 result.
- **Symbol cards list callers, callees and file imports in sorted order** (card version 2). The card
  builder sorts them before keeping the first 12 callers and callees and 15 imports (and a test
  case's first 12 callees), so the order codebase-memory-mcp returns its rows in no longer changes
  which ones a card names, and an index rebuilt from the same code gives the same card. Visible in
  `dr analyzer classify --cards` JSON output, which now reports `card_version: 2` and shows the
  lists in sorted order (a route's handler still comes first among its callers).

- **Internal: Tier-1 default thresholds, the band measurement and question set `dr-qset-2`**
  (rollout PR 2 of `docs/analyzers/TIER1_DESIGN.md`; the CLI first calls Tier 1 in rollout PR 3,
  `dr analyzer classify` with the opt-in, under Added). Results in
  `docs/analyzers/TIER1_CALIBRATION.md`.
  - `bands.ts` ships Clef's in-sample defaults, T_layer 0.6, T_type 0.4, T_none 0.6, for `dr-qset-1`
    and `dr-qset-2`, keyed by canonical model and each with its fit record (run, corpora, card counts,
    spec version, date, targets). Every default is `in-sample`, so `modeOf` still returns `suggest`.
  - Question set `dr-qset-2` is current: `dr-qset-1`'s questions with a line-free state (the `File:`
    line without the line range) and callers, callees and imports sorted before the first 12 (15)
    are taken, so a symbol that moves down its file keeps its cache key. Measured live against
    `dr-qset-1` on the three corpora: no significant loss (smallest exact McNemar p 0.36), pooled
    accept-band type precision at the defaults 93.3% against 90.9%. A query can name its question set
    (`askCard`, `qsetOf`, `cardCacheKey` take `qset`).
  - Harness: `report.ts --bands` (precision and coverage curves per band with Wilson intervals and
    per-1,000-card consequences, pooled and per corpus), `fit-thresholds.ts` (proposed defaults with
    their fit record; refuses a harness-variant run unless `--force`), `classify.ts --qset` (decision
    models only), and predictions record `spec_version`. Unit tests for the band statistics in
    `tests/unit/scripts/classify-eval-bands.test.ts`.

- **Internal: the classify-eval harness measures the CLI's Tier-1 code** (rollout PR 1 of
  `docs/analyzers/TIER1_DESIGN.md`; no user-visible change; the CLI calls it from rollout PR 3). The
  decision-model layer lives in `cli/src/analyzers/classifier/`: the provider-agnostic
  `DecisionModel` interface and registry with the `cloudflare-workers-ai` adapter (Clef,
  Clef-flash), question set `dr-qset-1`, criteria from the bundled spec, the card state, the
  accept / not-element / escalate bands (no default thresholds yet, so suggest-only) and the
  decision cache. The harness's `backends/clef.ts`, `lib/spec.ts` and `lib/state.ts` now use it;
  `classify.ts --backend` takes `cloudflare:clef` / `cloudflare:clef-flash` (`clef` / `clef-flash`
  stay as aliases), predictions record `provider` and `qset`, and `--spec-dist` reruns a
  configuration on the spec it was measured with. Request bodies are byte-identical to the
  harness's before the port, and a dr-cli rerun of `clef@cbm012-kind-tier0` reproduced every answer.

- **Spec tooling writes relationship schemas under the layer-qualified file name** (#1090). The spec
  names a relationship file `{sourceType}.{predicate}.{destinationLayer}.{destinationType}` when the
  destination's type name is in more than one layer (`view`, `validationrule`, `retentionpolicy`);
  see `spec/README.md`. `cs-decisions-to-spec.ts`, `catalog-additions.ts`, `apply-reflect-plan.ts`
  and `apply-walk.ts` use the shared rule in `spec/scripts/lib/relationship-file-name.ts`, so a
  decided Context Studio triple to such a type lands in its own file instead of being refused as a
  collision. When a landed export's node changes make a type name ambiguous (or no longer
  ambiguous), `cs-decisions-to-spec.ts` moves the affected files, content unchanged. The CLI itself
  is unaffected: it reads relationship schemas by their ids from the bundled spec, which already
  carry both layers, and the bundled spec's values are unchanged.

- **Only an as-built landing reconciles code drift.** `project_status` counted `codeDrift` from the
  last non-migration commit to the model, so landing a plan reset drift to "in step" however much
  code had changed before it. Now landing an as-built changeset from `codebase_extract` (a bootstrap
  or a keep-as-built catch-up; the CLI, `changeset_commit` and the viewer's Apply share the rule)
  stamps the model's `manifest.yaml` with a `reconciled` block (changeset name and id, when it landed,
  the code commit extraction read), and drift counts from the commit that brought the current stamp in
  (`basis: "last-reconciling-commit"`, with `reconciledBy`). A landed plan, a hand edit or a spec
  migration keeps the stamp and doesn't reset drift; an as-built landing not yet committed is reported
  as `uncommittedReconciliation`. A model with no stamp keeps the earlier rule. `changeset_commit`
  returns the stamp and says whether the landing reconciled the model (#1094).

- **`codebase_extract` stages no relationship from a call codebase-memory-mcp matched by name
  alone.** CBM records how it resolved each call (strategy and confidence). Below confidence 0.5 a
  call becomes a relationship only when the callee is called on a receiver and its name is unique
  in the project, is `this.m()` (or `self.m()`) in the caller's file, or is a name the caller's file imports from
  the callee's file or a directory index above it; never when the target is a field or a variable.
  On a hand-checked sample this removed every wrong low-confidence call and kept 26 of 38 real ones.
  It removes the false `depends-on` from heimdall's `packClusters` to its galaxy layout (#1095). The
  response counts what it left out in `unchanged.weakCalls` (in the layers asked for; a pair the
  model already has is not left out, and `codebase_verify` counts it as matched, not drift). The rule is the `call_edge_evidence`
  heuristic in the cbm mapping; it reads the evidence in extraction's existing edge query, plus one
  query for the project's imports.

### Fixed

- **The stale-lock notice goes to stderr.** `FileLock` printed "Cleaned up stale lock ..." on
  stdout, which is the protocol channel inside the `dr mcp` stdio server; it now writes to stderr.

- **The MCP server sees model changes made outside it** (#1122). Its cached model was read once
  per `rootPath` and kept until the server's own writes or `model_reload`, so after a changeset
  landed in the viewer or with `dr changeset commit`, an activation in a terminal, a pull or a hand
  edit, every tool answered from the old model. `codebase_extract` then missed a relationship that
  was unstaged and landed with no run in between (its ends weren't in the stale model) and dropped
  it from the extraction record, so a later run staged it again. `loadModel` now keeps a
  fingerprint of the files a model is read from (everything under `documentation-robotics/model/`,
  the `changesets/.active` marker and the active changeset's metadata and changes, by path, inode,
  mtime, ctime and size), taken before the read, and rereads the model when it changed or when the
  fingerprint couldn't be taken. Writes made in the server process are tracked
  (`core/model-write-tracker.ts`: model saves, changeset files, the active marker, landings and
  `project_upgrade`): while one is in flight, `loadModel` answers from the cached model instead of
  reading files that are half written (a layer save removes and rewrites them one by one),
  `reloadModel` waits for it, and a read that a write began during reads again once the writes
  settle. When they settle, a model that made them itself, over the files it had read, stays
  cached. After any other write, a failed write, or an own write over files that had changed in
  the meantime it is reread, and only that reread clears the mark. `project_status`'s own file-signature check is gone, and
  `codebase_extract` prunes decisions against `loadModel`'s model instead of a separate fresh load.
- **`dr upgrade` removes attributes the spec retired.** Spec 0.13.0 (#1091) drops
  `testcasesketch.inputSelections` and the required `inputspacepartition.fieldRef`; node attribute
  schemas allow no extra keys, so a model that still carried either failed validation. The catalog
  migration now strips them from model elements and from the `before` and `after` payloads of
  staged changesets' element changes, keeping every other attribute. They are listed in a table
  (`RETIRED_ATTRIBUTES` in `cli/src/core/attribute-migration.ts`), so a later removal adds a row.
  It runs on a model already at the current spec version: `dr upgrade` and the `project_upgrade`
  preview report the catalog step with the elements and staged changes affected
  (`retiredAttributes`, `stagedRetiredAttributes`), and a second run changes nothing.
- **`changeset_history` in `manifest.yaml` no longer loses entries.** `Model.load` never read it, so
  the first manifest save after a reload (every commit) rewrote it with only that commit's entry.
  Load now reads it (legacy `applied_at` / `applied` entries included), and `saveManifest` keeps
  every entry already on disk, in order, and appends the model's new ones, so a save from a model
  loaded before another process committed doesn't drop that commit either. Entries the CLI can't
  read are kept as written. `dr changeset apply` no longer records the changeset a second time.
- **`dr validate --output` files carry the accepted gaps.** The JSON and Markdown reports include
  the same informational `acceptedGaps` block (count and notices) the console output and
  `model_validate` show; `model_validate` now takes it from the same formatter.
- **Cross-repo federation reports stale targets, skipped passes and how to re-run a failed one.**
  - The pass's `lastRun` now records, for each target, the commit CBM's index of it was taken at
    (`indexedCommit`: the HEAD the pass indexed, or the one DR's index metadata in that repository
    records) or, failing that, its index time (`indexedAt`, from CBM's `index_status`).
    `codebase_index` status and `codebase_extract`'s `crossModel` section list a target whose code
    changed since under `stale`, with a warning such as "svc-orders was indexed at abc1234; its
    code was last changed in def5678; run codebase_index there". They compare the last commit that
    touched the target's directory, so in a monorepo a commit elsewhere doesn't count. When only
    the index time is known, they check the commit HEAD was at then (from the reflog), so a pulled
    commit dated before the index still counts. They fall back to the commit time when the reflog
    doesn't reach back that far. Other repositories are still never re-indexed once CBM has an
    index of them.
  - When every target's model is undeclared, or the manifest can't be read, the pass is recorded
    as skipped (`lastRun.skipped`, with the reason, and zero edges). Before, `lastRun` kept the
    previous run's edge counts although the re-index had dropped those edges.
  - A failed or skipped pass's warning now says it runs again on the next `codebase_index` with
    `force: true`, or when the `crossRepo` list changes.
  - A caller the catalog reaches only from the operation's side now resolves. When no caller-side
    triple (`tests`, `triggers`, `references`) fits, `codebase_extract` accepts a catalog triple
    `api.operation serves <caller type>`. One example is an application component calling another
    service's operation, which was left unresolved before. The reference still lives in the
    caller's `references` field, never as a relationship. Its `type` is the predicate's inverse from
    the predicate catalog (`served-by`), so it reads from the caller to the operation like every
    reference. The catalog is checked at run time, so an application function caller moves from
    `flows-to` on the handler to `served-by` once the catalog adds
    `api.operation serves application.applicationfunction`.

- **`codebase_extract` remembers an element unstaged from a landed changeset.** An element
  extraction staged and the agent unstaged now stays decided once its changeset lands without it,
  as an unstaged relationship already did (#1104): the next run leaves its symbol out instead of
  offering its card again on every run. The first run after the landing records it even when no
  run happened between the unstage and the landing. Discarding the changeset still drops the
  decision, so the verify flow's discarded as-built changesets are unaffected.

- **`codebase_extract` drops orphaned unstaged-relationship decisions.** Each run drops an
  `unstaged` not-a-relationship decision whose changeset has landed once an end is gone from the
  model (read fresh from disk, so a landing made in the viewer or the CLI isn't missed) and from
  every staged changeset: the element was deleted, or renamed to a new id. Rejected relationships
  are never dropped (they last until `clearRejected`), nor is a decision whose changeset is still
  staged. Element decisions are keyed by file and symbol and are unaffected by renames.

- **A bootstrap staged from waiting cards still stamps the manifest when it lands.** When a
  `codebase_extract` run stages nothing, the changeset the agent creates for its cards was tied to
  extraction only by `pending.json`; a later run that removed those cards as stale, or replaced them
  with its own, left the changeset looking like a plan, so landing it (through `changeset_commit`,
  `dr changeset commit` or the viewer) wrote no `reconciled` stamp. The changeset now gets a
  record of its own first, and stays an as-built landing.

- **`project_status` notes extracted elements no landing explains.** When code drift falls back
  to the last model commit and the model has elements with `extracted` provenance that no landed
  plan explains (an extraction changeset landed before landings were stamped, or nothing has landed
  at all), `codeDrift.note` says no as-built landing is recorded, informationally. A model grown
  plan by plan, whose plans carry adopted extracted references, gets no note.

- **Landing a changeset deactivates it, whoever lands it.** `StagingAreaManager.commit` now clears
  the active changeset when the landed changeset is the active one, on disk and in the model in
  hand; a different active changeset stays active. Before, only `dr changeset commit`, the
  `changeset_commit` MCP tool and the viewer's Apply cleared it themselves: `dr changeset apply`
  and other callers of the core API left it active, so reads kept projecting the landed changeset
  and later writes staged into a committed changeset. If the marker can't be cleared, the commit
  still lands and reports it: `CommitResult.deactivated` is false with a `deactivationError`, the
  `changeset_commit` tool adds a warning, and `dr changeset commit` and `apply` print one.

- **`codebase_extract` no longer re-stages a wrong relationship on every run** (#1095). A `reject`
  item can be `{relationship: {source, predicate, target}, reason}`: it is recorded for the
  project (`notRelationships` in `.dr/analyzers/extract/decisions.json`) and unstaged from the
  extraction changeset when staged there. A relationship extraction staged that the agent unstages
  is recorded on the next run too, and it stays recorded once its changeset lands without it (only
  discarding the changeset forgets it). Later runs don't stage either, so a rerun on unchanged code
  after the decision creates no changeset. `clearRejected` forgets one by
  `source::predicate::target`.

- **An index built by another codebase-memory-mcp version is stale.** `dr analyzer index` records
  the CBM version that built the index (`analyzer_version` in `.dr/analyzers/cbm/index-meta.json`,
  read from the server's `initialize` reply or `--version`), and `dr analyzer status`,
  `codebase_index`, `codebase_verify`, `codebase_extract` and `project_status` call an index stale
  when the installed version differs, at the same git HEAD. CBM 0.11, 0.12.0 and 0.12.1 each
  changed the graph's format or qualified names, and DR kept reading the old graph until HEAD
  moved. An index written before this release has no recorded version and is judged by its commit
  alone until it is rebuilt.
- **`codebase_verify` and `dr analyzer endpoints` count only routes this code serves.** A Route node
  needs a file of its own or a handler (the rule extraction already used), and is dropped when CBM
  marks it `external` (another host's URL the code calls) or `source: "openapi"`: since CBM 0.12.0
  every route an OpenAPI file declares is a Route node, so a spec-only route looked implemented.
- **`codebase_index` no longer reports a finished run as failed.** The index child writes its
  outcome and then exits. A status read or `wait` poll that read the record just before the write
  then found the process gone, and returned `failed` ("exited without finishing") for a run that
  had succeeded; the next call showed it done. The read now re-checks the record before calling a
  run dead.
- `dr analyzer status` shows the CBM version it found, and detection requires `get_code_snippet`, which
  extraction reads source through.
- The release workflow and `Dockerfile.agent` install codebase-memory-mcp 0.12.1 instead of the
  latest release.
- **`model_add` resolves a relationship to an element it adds without the element's exact id**
  (#1098). An element id splits the name at camelCase (`GraphLayoutSnapshot` becomes
  `graph-layout-snapshot`), and agents naming it `...graphlayoutsnapshot` in the same call had most
  of a batch's links refused. A same-call reference now also matches a new element by its id with
  hyphens (and case) ignored, or by the name it was sent with; the result notes how it was read. A
  reference that matches more than one element, new or existing, is reported, not guessed, and
  existing elements are still matched by exact id only, with the "did you mean" hint. An element
  the same call refused counts as a match too, so a reference cannot link to an accepted look-alike
  and skip the refusal; the report names the refused id and why it was refused. The type segment is
  compared without hyphens as well (`schema-definition` matches `schemadefinition`). The
  `model_add` and `relationship_add` descriptions now state the camelCase split.
- **The unit suite no longer rewrites `docs/api-spec.yaml`** (#1092). `generate-openapi.test.ts`
  ran `npm run generate:openapi` eight times under `bun test --concurrent`, each writing the tracked
  spec, and overlapping runs could leave it truncated. The script now takes an output path
  (`--out <path>`, or the `DR_OPENAPI_OUT` environment variable); each test writes to its own
  temporary directory, and the file checks afterwards that the tracked spec is unchanged. A
  relative path is read against the directory `npm run` was typed in, not `cli/`. With
  neither set, `npm run generate:openapi` writes `docs/api-spec.yaml` as before. The test that set
  `HOME=/nonexistent` to break model loading (the model loads from `cli/` whatever `HOME` is) now
  checks the failure when the spec cannot be written.
- **A slow codebase-memory-mcp start no longer aborts indexing and extraction.** The stdio
  `initialize` handshake waited a hard-coded 5 s, which a cold start on a busy machine exceeded.
  It now waits 30 s by default, and `DR_CBM_INIT_TIMEOUT_MS` (milliseconds, 1 to 2147483647)
  overrides it.
- **An analyzer that is installed but fails to start is no longer reported as "not installed".**
  When a codebase-memory-mcp binary is found but its handshake fails, detection now records why
  (`error` on the detection result and in `dr analyzer discover --json`). `codebase_index`, the
  `dr analyzer` commands and `dr analyzer status` report "could not be started" with that reason,
  naming `DR_CBM_INIT_TIMEOUT_MS` when the handshake timed out, instead of advising a reinstall.
  An invalid `DR_CBM_INIT_TIMEOUT_MS` fails with an error naming the variable before anything
  is spawned.
- **No more install advice for a codebase-memory-mcp that is installed but could not be started.**
  The errors from extraction (including `codebase_extract` with `since`, whose `detect_changes`
  fallback reason said "not installed"), verify, indexing and the graph-reading `dr analyzer`
  commands, and from `dr analyzer index`, now suggest raising `DR_CBM_INIT_TIMEOUT_MS` and checking
  `codebase-memory-mcp --version`, as `codebase_index` does. They no longer suggest installing it
  or running `dr analyzer discover` for installation instructions, and these start failures are
  user errors (exit 1), not not-found (exit 2). Text-mode `dr analyzer discover` no longer says
  "No analyzers installed" when a binary was found but failed to start. It names each failed
  analyzer with its reason and keeps the install hint only for analyzers that are missing.
- **The discover integration test "should not create session.json when no analyzer installed"
  passes where codebase-memory-mcp sits next to `node`.** With nvm, `npm install -g` puts the
  binary in the same `bin` directory as `node`. Removing that directory from `PATH` left the test
  unable to spawn the CLI, which it reported as exit 1. The test now puts a `node` symlink on its
  controlled `PATH`. The CLI's behaviour was not at fault.

## [0.4.0] - 2026-11-11

**Specification Support:** v0.12.0

The MCP gateway release. A developer's agent now does each step of DR's use cases through `dr mcp`,
and the developer types no `dr` command: set up and upgrade the model, plan a change in a changeset,
review it in the viewer with comments both ways, build from the brief, extract what was built and
verify it against the plan, keep the model in step with the code, and land the change once the
human confirms it. Install the `dr` Claude Code plugin once per machine, and the server serves
whichever project the session has open. Three validation rounds of real Claude Code sessions shaped
the tools; the last found no release blocker.

Bundles spec 0.12.0 (twelve new test links in the testing layer) and viewer 0.9.0 (live comments).
`dr upgrade` takes models from 0.11.0 to 0.12.0 with no changes to the model.

**For MCP clients:** a tool now refuses an argument it doesn't take, at the top level and inside its
items, where it used to be dropped silently (see Changed). Over stdio, `dr mcp` no longer needs an
API key.

### Added

- **The `dr` Claude Code plugin** (#1037). `.claude-plugin/marketplace.json` lists a `dr` plugin
  rooted at `integrations/claude_code`: the MCP server, `/dr-plan`, the skills and (#1044) the
  agents. Install it once per machine with `claude plugin marketplace add
tinkermonkey/documentation_robotics`, then `claude plugin install dr@documentation-robotics`. The
  plugin runs the `dr` on `PATH`, so it needs this release or later.
- **`dr mcp` serves the open project** (#1037). Over stdio the server asks the client for its MCP
  roots and moves to the first one inside a DR project (or the first root, when none has a model
  yet), and again on `roots/list_changed`. Tool calls wait until the roots are resolved. Precedence:
  `rootPath` on the call, then `DR_MCP_ROOT_PATH`, then the client's roots, then the working
  directory.
- **Server instructions** (#1037). The initialize result carries a map of the tools for the agent:
  reading the model, the plan → brief → build → verify loop, and that landing a change is the
  human's step. It is held under Claude Code's 4096-character cap.
- **`codebase_extract` MCP tool.** Runs the extraction cascade on the indexed code and stages what
  differs from the model into an as-built changeset, never the base model, and never commits. The
  Tier-0 rules decide what they can (a route no rule covers is an `api.operation`), and those
  elements are staged with the relationships the edge mapping gives them. The symbols Tier 0
  narrows or leaves open come back as cards, 25 a page, for the agent to stage with `model_add`;
  `page: 2` and on read the run's cards without extracting again. Existing elements are matched by
  source file and symbol: an unchanged match is left out, a changed one is an update, no match is an
  add, so an empty model gets the bootstrap and a re-run on unchanged code stages nothing. Elements
  whose code is gone are listed as candidate deletes, with the evidence, not staged. `since` (a git
  ref) limits the run to files changed since its merge base with HEAD, which is how the verify step
  extracts a branch's build for `changeset_verify`. The changeset (default `extract-<short sha>`)
  is created when absent and left active, and `previousActive` names the one it replaced. It needs
  a fresh index, as `codebase_verify` does, and no API key: Tier 1 is not wired. Inline, a few
  seconds per run, one run per project at a time, within a 100 s budget, staged in one write and
  activated last. A run with nothing to stage creates and activates nothing. Matching keeps an
  operation's named path parameters, matches each element to one symbol (a second comes back as an
  ambiguous card), and never overwrites a description someone wrote. DrBot doesn't get it. `/dr-map` and the `dr-extractor` agent are deprecated in
  its favour, and the `dr_change_planning` skill and `/dr-plan` verify with it.
- **`project_status` MCP tool.** Where the repo stands with DR, from one call: the project root
  and how it was found, whether a model exists, its spec version against the CLI's (with the
  migration path), the active and staged changesets with change counts and base drift, whether the
  code index exists and is fresh, and code drift from git (the commit the model last changed in,
  the commits since, and the referenced source files changed since). It ends with a suggested next
  step and the tool to call. It reads local files and git only. DrBot gets it as a read tool.
- **`project_init` and `project_upgrade` MCP tools.** `project_init` creates an empty model at the
  current spec version in the folder the client has open (or `rootPath`), without prompting: the
  name, description and author are arguments. It fails if the folder already has a model and
  installs no integration files. `project_upgrade` previews the move to the spec version this dr
  carries: the version path, element type renames, relationship rewrites from the migration
  table, and anything it can't migrate. `apply: true` runs it, then reloads and validates the
  base model and reports a validation summary; if a step fails after the migration is written,
  the result still lists what was applied. `force: true` (only with `apply: true`) does what
  `dr upgrade --force` does, so an additive spec change with no migration path can be stamped.
  A model whose catalog check fails is reported as `check-failed`, never up to date. It leaves
  installed integrations alone. Changeset-only mode refuses both, and DrBot gets neither.
- **`codebase_index` and `codebase_verify` over MCP.** `codebase_index` starts `dr analyzer index`
  in a detached process and returns at once with the job; it never waits for the index, so it
  works in every client and under `claude -p`. Poll it with `status: true` until the job is
  `done` or `failed`. A call during a run returns that run (`force` stops it and starts over),
  a fresh index is skipped unless `force`, the run gets the server's codebase root and waits
  hours rather than 30 seconds for the analyzer, an installed analyzer is selected if none is, and a missing codebase-memory-mcp is
  reported with how to install it. The job record is `.dr/analyzers/index-job.json`, with the
  run's output in `index-job.log`; `readIndexJob()` (`analyzers/index-job.ts`) reads it, and
  reports a run whose process died, or whose pid now runs something else, as `failed`. `codebase_verify` returns the analyzer's routes
  against the model's API operations as structured data, and points at `codebase_index` when
  the index is missing, stale or still running. Both serve the project from the client's MCP
  roots. Neither writes the model, and DrBot doesn't get them.
- **`review_open` MCP tool.** Returns a link that opens a changeset (by id or name; default the
  active one) on the graph in the viewer, so the agent can hand the plan to the human without
  leaving the conversation. It reuses the `dr visualize` already serving the project, or starts a
  detached `dr visualize --with-changesets --no-browser` that keeps running after the session. It
  resolves the project through MCP roots. DrBot doesn't get it. `/dr-plan` and the
  `dr_change_planning` skill now offer its link at the Review step.
- **Viewer registry.** `dr visualize` records its pid, port and auth token per project in the
  user's state directory (`$XDG_STATE_HOME/dr/viewers/`, else `~/.local/state/dr/viewers/`;
  `DR_STATE_DIR` overrides), mode `0600`, never in the repository, and removes the record on exit.
  `findRunningViewer` (`cli/src/server/viewer-registry.ts`) returns a viewer only while its pid is
  alive and it answers `/health`. It removes records whose pid is dead and keeps those of a live
  viewer that doesn't answer, which `review_open` reports instead of starting a second viewer. A
  viewer still loading its model after 60s is left running, and `review_open` says to call again.
- **`changeset_commit` over MCP.** Lands a staged changeset (named by id or name, active or not)
  from the conversation, only after a person confirms it. The tool is listed with
  `_meta: {"anthropic/requiresUserInteraction": true}`, and the server always asks through an MCP
  elicitation dialog showing the changeset's name, intent, counts by operation, layers, drift and
  validation. It commits only on accept with `confirm: true`; it refuses, writing nothing, on
  decline or cancel, when the client doesn't support elicitation, and in changeset-only mode
  (DrBot, which never gets the tool). Drift and validation follow `dr changeset commit`: a drifted
  changeset needs `force: true`, and errors the changeset introduces block. It runs the same commit
  code as the CLI and the viewer. After the person accepts, it re-reads the changeset and the base
  and refuses if either changed while the dialog was open.
- **Agents in the Claude Code plugin.** The `dr` plugin now ships `dr:dr-architect` and
  `dr:dr-advisor` (#1044). `npm run build:plugin-agents` writes their copies to
  `integrations/claude_code/plugin-agents/` from the sources in `integrations/claude_code/agents/`,
  with the dr tools renamed to the plugin's `mcp__plugin_dr_dr__*` and the frontmatter plugin
  agents ignore dropped. `npm run check:plugin-agents` fails when a copy drifts; CI runs it.
  `dr-extractor` stays out of the plugin.
- **DrBot remembers the conversation (#988).** `chat.send` takes an optional `conversation_id`.
  On Claude Code the server starts a session for a new id (`--session-id`) and resumes it on later
  sends (`--resume`); a new id starts a new conversation. A send without an id runs fresh, as
  before. `chat.cancel` also takes `conversation_id`. Copilot can't resume (documented).
  A conversation runs one reply at a time: a send is refused until the previous reply's agent
  process has exited, also after a cancel, and a cancelled reply sends nothing more. If Claude Code
  already has the session (an earlier send died before the server saw it start), the server resumes
  it rather than failing on "already in use".
- **`changesets.updated` broadcast (#990).** `dr visualize` watches
  `documentation-robotics/changesets/`, including the `.active` marker, and on a change sends every
  client `changesets.updated { ids, active }` (debounced). The commit and discard routes send it
  too. A changeset created or staged from the terminal or by DrBot now reaches an open viewer.
- **WebSocket protocol doc.** `cli/docs/VISUALIZATION_SERVER_PROTOCOL.md` lists the broadcasts and
  the chat JSON-RPC messages.

### Changed

- **No API key over stdio** (#1037). The client spawns `dr mcp` as the same user, so the key added
  setup without protection. `dr mcp` over stdio no longer asks for one, and DrBot no longer
  creates or writes it. A config that still sets `DR_MCP_API_KEY` keeps working: the key is
  ignored. HTTP keeps its bearer key.
- **Bundled viewer bumped to v0.9.0**: `documentation_robotics_viewer` moves `0.8.0` → `0.9.0`
  (`cli/scripts/download-viewer.sh`). Comments now update live: the viewer refetches on the
  `annotation.added`, `annotation.updated`, `annotation.reply.added` and `annotation.deleted`
  broadcasts, so a comment or reply an agent writes through the MCP tools appears without a reload.
  The viewer also refetches changesets on `changesets.updated`, and sends a `conversation_id` with
  `chat.send` so DrBot keeps one Claude Code session per conversation.

- **MCP tools refuse arguments they don't take.** The SDK dropped unknown arguments, so
  `changeset_brief {changeset: "x"}` (the field is `changesetId`) quietly briefed the active
  changeset instead. Tools are now registered strict: `tools/list` says no other argument is
  accepted (`additionalProperties: false`), and a call with one is refused, naming it and the
  arguments the tool takes, with a suggestion where the name is close (`changeset` and
  `changesetId`). A client that sent extra arguments now gets an error where the call used to
  succeed. Every tool takes the optional `rootPath`, including `spec_type` and `chat_status`.
  The objects inside a tool's arguments are strict too: an `elements[]` item of `model_add`, a
  `relationships[]` item, a `changeset_unstage` `changes[]` item, a `codebase_extract` `reject[]`
  item and `changeset_verify`'s `against`. Round 3 of the validation found `model_add` staging an
  element with a misspelled `sourceSymbl` silently dropped. The suggestion also catches a name a
  letter or two off, or cut short (`sourceSymbl` → `sourceSymbol`, `section` → `sections`).
- **A refused `changeset_commit` no longer points at the CLI.** The result, the server
  instructions, the change-planning skill and `/dr-plan` offer the viewer's Apply or an
  interactive session; the developer types no `dr` command, and agents had been passing on
  `dr changeset commit` (once with `--force`).
- **`changeset_unstage` takes a list.** `changes: [{elementId} | {source, predicate?, target} |
{source} | {target}]` unstages several in one call and one write, with a result per item
  (`unstaged`, `already-unstaged`, `not-staged`, `invalid`), like the batch `model_add`. The single
  form is unchanged. Removing a demo took seven calls before.
- **`changeset_commit` warns before an as-built changeset lands ahead of the plan.** When the
  changeset came from `codebase_extract` and a plan changeset is staged, the confirmation dialog
  (and the result's `warnings`) says to land the plan instead and discard the as-built changeset or
  keep it as a record: landing it first drifts the plan's base, so the plan then needs `force`.
- **Verify is its own step, after the build is committed.** The server instructions, the
  `dr_change_planning` skill (both copies) and `/dr-plan` say not to extract or verify during the
  build, never to hand-write the as-built side or copy plan elements into it, to land the plan and
  discard or keep the as-built changeset, and to ask the developer, in one short list, about
  extraction cards the agent can't place. They also say that an extract which stages nothing makes
  no changeset, so the agent calls `changeset_create` with the name it gives before `model_add`;
  that the agent follows `nextStep.also` alongside `nextStep`; and that when `codebase_index`
  reports `ignoreFile`, the developer should commit that file. The build reads
  `changeset_brief` with `sections: ["changes"]` (one layer at a time with `layers` for a large
  plan), and unwired connections are listed with `sections: ["unwired"]` and an `unwiredLayers`
  filter, never unfiltered.

- **`relationship_add` and `model_add` take lists.** `relationship_add` takes
  `relationships: [{source, predicate, target}, ...]`, and `model_add` takes `elements: [...]` with
  optional `relationships` that may name the new elements. A list is checked item by item against
  the catalog, the spec schemas and the changeset's projection, and the valid items are staged in
  one write, one sequence number each. Invalid items are skipped, not fatal. The result has counts
  and a result per item: staged (added, when no changeset is active and the model is written),
  restored, duplicate (in the model, the changeset or earlier in the list), or invalid with the
  reason and suggestions. Single-form fields sent beside a list are refused, not dropped. The single forms are unchanged. Planning and
  bootstrap turns made 32–137 single calls; 30 relationships now take one call (about 25 ms against
  800–1,100 ms for 30 calls, before the round trips).
- **`dr changeset commit [changeset]` takes a changeset id or name.** A named changeset that isn't
  active is activated for the commit, with the same drift, `--force` and validation handling, and
  the changeset active before is active again afterwards, also when the commit fails. A name that
  matches no changeset commits nothing. Before, the command took no name, while the commit tool's
  fallback told people to run `dr changeset commit <name>`.
- **Source fields given alone are settled, not refused** (`model_add`, `model_update`, `dr add`,
  `dr update`). A `sourceFile` without `sourceProvenance` gets `manual` (on update, the element's
  current provenance). An `extracted` or `manual` provenance without a file is ignored with a
  warning saying what to send, since the source-references schema documents a location as required
  for those two; `inferred` and `generated` need none. On update, a provenance sent alone keeps the
  element's file. An update whose only field was ignored stages nothing and returns a no-op with
  the warning. The spec schema has no `planned` provenance, so a planned element with no code
  should send no source fields.

- **Per-tool status in the chat stream (#989).** `chat.tool.invoke` now has `tool_use_id` and
  `status: "executing"`. When the tool's result arrives it is sent again with the same id,
  `status` `completed` or `failed`, `is_error`, `result` and, for a failure, `error`. A call denied
  at the permission prompt is `failed`, and a call with no result when the reply ends is reported
  `failed` (not for a cancelled reply).
- **`chat.tool.result` is now `chat.response.complete` (#989).** It is sent once per turn, for
  Claude Code's end-of-turn `result` event, with `result` and `is_error`. No client read the old
  name.
- **DrBot runs one `dr` command per Bash call (#991).** The `dr-architect` prompt (Claude Code and
  Copilot) tells the agent to use `--json` output and not to chain, pipe or redirect: in the chat
  each `dr` command is allowed by name, so anything extra is denied. `dr visualize --help` and
  `docs/CHANGE_MODELING.md` describe the limit.
- **DrBot with the plugin installed.** `claude --agent dr-architect` picks the nearest
  `.claude/agents` copy (the session's folder up to the git root), then the user's, then the
  plugin's `dr:dr-architect`, whose tools name the plugin's server rather than DrBot's `dr` server.
  With no project or user copy, `dr visualize` now passes the CLI's bundled dr-architect with
  `--agents`, so the chat keeps its `mcp__dr__*` tools. DrBot finds installed copies the way
  Claude Code does: by frontmatter `name:`, in subfolders, up to the git root, and in
  `$CLAUDE_CONFIG_DIR/agents` when that is set. It resolves the agent once, and the tool check
  looks at the copy that will actually run. If the bundled copy can't be passed, the chat runs
  without the dr MCP tools rather than assume it can see them.
- **`changeset_brief` is compact by default (gateway validation D2).** It returned 55–420 KB, more
  than the client takes in one result. It now returns the changeset's description in full, counts by
  layer, reach, gaps one line each, intent as ids, drift, unwired connections counted per layer, the
  changed files and the neighbour files, and each changed element with a short description, its
  files and its connections as `predicate → id` lines: 12–15 KB for a 10–12 element plan, 58 KB for
  a 139-element bootstrap. `detail: "full"` returns the full brief unchanged, and `sections: [...]`
  returns some of it in full. With `since`, the compact delta replaces the element list.
- **`changeset_verify` knows what extraction can't see (gateway validation D1).** Against an
  as-built changeset from `codebase_extract`, planned changes extraction can't produce (intent,
  re-exports from a barrel file, JS/TS test cases, relationships no mapped code edge makes, fields it
  never writes) are reported as `unverifiable`, not missing, and left out of the verdict. What
  extraction can produce is derived from the analyzer's node mapping, Tier-0 rules and edge mapping.
  `against: {"base": true, "extracted": true}` applies the same rule after an extraction landed. A
  description that differs is a note on the match, not a divergence. `http_path` matches whatever its
  parameters are named, and `http_method` ignores case. `extraction.asBuilt` counts what the as-built
  changeset staged by `sourceProvenance`, and flags plan elements copied into it by hand. The tool no
  longer suggests writing the as-built side by hand.
- **`codebase_index` takes `wait`.** With `wait` (seconds, at most 50) a call blocks until the
  index run ends or the wait does, then returns the job; `status: true` takes it too. Without it,
  the tool returns at once as before. The server instructions, `project_status`'s next steps and
  the planning skill now say: start with `wait: 30`, then `status: true, wait: 30` until done.
- **The agent confirms before it creates.** The server instructions, the `dr_change_planning`
  skill (Claude Code and Copilot), `/dr-plan`, the `dr-architect` prompt and `project_init`'s
  description tell the agent to confirm the model's name, the choice between bootstrapping from
  the code and growing the model with each change, and a changeset's name and intent with the
  developer first. They also mention the batch forms of `model_add` and `relationship_add`, how to
  ask the compact `changeset_brief` for `unwired`, `layers` or `detail: "full"`, that the as-built
  changeset comes from `codebase_extract` and never by hand, that `changeset_verify`'s
  `unverifiable` items and `notes` need no plan edit, and that viewer comments are read with
  `annotation_list` and answered with `annotation_reply`. `review_open`'s description no longer
  names `dr visualize`.
- **Tool wording no longer sends people to the CLI for things a tool does.** The
  `changeset_commit` refusal points at the viewer's Apply (through `review_open`) first, then an
  interactive session, then `dr changeset commit <name>` in a terminal. The instructions and
  skills say to stage extracted cards with `sourceProvenance: "extracted"`, to use the batch lists
  when wiring several changes, and to send no source fields for a planned element with no code
  yet. `project_upgrade` no longer says to run `dr upgrade` for integrations; it mentions
  per-project integration files only when the project still has them. `codebase_verify` says it
  checks only the API layer, and that on a library or code with no routes its findings are
  expected, not drift.
- `dr init` and `dr upgrade` share their core with the new MCP tools (`core/project-init.ts`,
  `core/upgrade-plan.ts`). Their output is unchanged.
- MCP tool definitions can carry `_meta` for `tools/list`, and handlers receive the session's server
  and request (`McpToolContext`) so a tool can ask the client.
- **`dr visualize` listens on loopback only.** The server used to listen on every interface, which
  put the viewer (and DrBot, with `--no-auth` or `--with-danger`) on the local network. It now
  listens on `127.0.0.1` and `::1`, with no option to widen it. To open the viewer from another
  machine, a VM or a container, forward the port: `ssh -L <port>:localhost:<port> <host>`.
- **`codebase_extract` cards in `since` mode mark the developer's changes.** Cards whose lines are
  new or changed in the range carry `changedInRange: true` and come first, so new code stands apart
  from untouched helpers in the same files.

### Fixed

- **`codebase_extract` no longer links a test to a class it only names by coincidence.** The
  index resolves a call by the member's name, so MockMvc's `view().name("welcome")` and
  `Path.toString()` landed on PetClinic's `NamedEntity`, and jakarta's `Validator.validate` on
  `PetValidator`: with the new test links, about 40 of 192 `tests` relationships on PetClinic were
  false. A test's call to a member with no element of its own now counts as testing that member's
  class only when the test's file refers to the class (a USAGE or IMPORTS edge). Calls to a
  module's functions are unchanged.
- **`dr validate --layers` takes comma-separated layers and refuses unknown ones.** `--layers
api,application` validated no layer and reported success. Commas now separate layers as spaces
  do, a name that isn't a layer is an error, and an active changeset's staged changes no longer add
  layers that weren't asked for.
- **The extraction record keeps the plan the as-built side verifies.** A later `codebase_extract`
  run into the same as-built changeset, made while another changeset was active, replaced the
  record's `previousActive`, so `project_status` pointed verify at the wrong plan. The record keeps
  the first run's plan while it is staged; the run's result still reports what it replaced.
- **`project_status` mentions a running index alongside the as-built step.** With an as-built
  changeset active, `nextStep.also` reactivates the plan, and the index note was dropped; it is now
  in the summary.
- **Verify's warning says whether extraction's blind spots were applied.** With no extraction
  record it said they "were still applied" when they were not.

- **`project_status` no longer calls an active as-built changeset the plan.** After
  `codebase_extract` left its changeset active, `nextStep` said to read its brief "to pick up the
  plan", and a new session built from or edited it. The changesets section now marks it
  `asBuilt` (with the extraction record's `previousActive`), and `nextStep` makes it the as-built
  side of a `changeset_verify` against the plan, with `also` reactivating the plan; with no plan
  staged, it is a keep-as-built catch-up to review and land as itself.
- **`changeset_verify` trusts extraction's own record of the as-built side, not the elements'
  declared provenance (round 2, bug 3).** An add counts as extracted only when `codebase_extract`
  staged it or it was staged from one of its cards (current or earlier), with a type the card
  allows and, where it could pass for a planned element, named after its symbol (a route by method
  and path). An update counts only when the record's `updated` lists it, a delete only when it was a
  candidate delete. Anything else is `agentAdded`, with the reason, whatever `sourceProvenance` it
  declares, so a plan-named element or a hand-made test target marked `extracted` no longer passes
  as extraction output. Extracted elements edited afterwards (an add's name or attributes against
  what extraction staged; an update's fields against the ones extraction listed and the values it
  wrote) are listed in `editedAfterExtraction`, and like agent-added ones their matches are
  `builtByAgent`, count toward the warning, and turn `match` into `probable-match`.
  `extraction.asBuilt` adds `fromExtraction`, `agentAdded` and `record` (the changeset's own, or `pending.json` for a run that staged nothing); a `warning` says
  when more than half the as-built side is agent-added. The extraction rule needs the record: the
  changeset's description or declared provenance no longer turn it on.
- **A planned `api.operation` with no method, path or source reference is `unverifiable`, not
  `missing` (round 2, bug 4).** Planned elements get no source fields, so a re-export planned that
  way was reported missing. The reason says how to make it verifiable. When the build has unplanned
  operations, one may be it, so it stays `missing` with the same advice. Handler-symbol operations
  stay observable.
- **`changeset_brief` stays small on a bootstrap, and `sections` narrows it (round 2).** With
  `sections`, only those sections come back, with a small header. A plan of more than 60 elements
  gets `changesByType` (counts and the first ids per type) instead of every element; long intent
  and delta lists are cut with their counts, and identical gaps share a line. The 144-element
  petclinic bootstrap brief went from 57 KB to 11 KB (16 KB with a delta from the start, was 62 KB).
  `sections: ["changes"]` is the build view (attributes, changed fields with both values, files,
  connections as `predicate → id` lines): 17 KB for a 12-element plan where `layers` is 38 KB.
  `layers` and `ids` narrow the element sections (with a `note` when given without `sections`).
- **Drift lists plan links into changed base elements (round 2).** A relationship the plan adds or
  deletes with an end on a base element that changed or was removed since is listed under
  `overlapping` as `endpoint-changed-in-base` or `endpoint-removed-in-base`, with the `endpoints`.
- **`codebase_extract` `reject` takes what Tier 0 decided, and unstages it.** It refused a symbol
  the extraction had staged (a crash demo's `CrashController` and `GET /oups`) and a card whose
  element the agent had modelled and then unstaged, saying they were "not among the cards". It now
  takes any card of the extraction, earlier runs' included, any symbol it staged, and the id of an
  element staged from one. An element still staged for a rejected symbol is unstaged with its
  relationships, and the result says so under `unstaged`, so the decision holds before the
  changeset lands. Only extraction changesets and extracted elements are touched: a hand-written
  element is never unstaged, and one that also names other code stays staged (`kept`). With no
  `changeset`, a reject finds the extraction run at this commit even when the plan is active, and
  refuses, naming them, when there are several.
- **`codebase_extract` says `fresh-with-uncommitted-edits` when it warns about them.** Its
  `index.state` said `fresh` next to the uncommitted-edits warning; it now uses the same judgement
  as `project_status`.
- **An extract that stages nothing creates no changeset.** A `since` run over uncommitted edits
  that only left cards created and activated an empty `extract-X..X` changeset, which then took
  over `project_status`'s next step. A run now makes a changeset only when it stages something; the
  cards still page and reject, and `next` names the changeset to create before staging any; they
  are dropped once HEAD moves. A range of uncommitted edits only is named `extract-<sha>+worktree`.
- **Card names keep path separators as word breaks.** A module card had no `name`, so its symbol
  `src.utils.graphDegree` became `…srcutils-graph-degree` through `model_add`. Module cards are named
  from their path (`src utils graphDegree`, giving `src-utils-graph-degree`), and route cards and a
  route's `needs-attributes` `proposed.name` get a name that gives the id extraction would.
- **Large card pages no longer spill to a file.** `pageSize` is capped at 50, and a page that would
  make the response larger than about 28 KB has its cards shortened, then made compact, and as a
  last resort cut short; `next` then gives the paging call that continues after the cut. Long
  candidate-delete, update and retyped lists are shortened first when they alone would pass the
  budget (`listsShortened`), and a response that still can't fit says `overBudget`.
- **Extraction's record covers the cards the agent staged.** A card staged with `model_add` dropped
  out of the stored cards on the re-run and was never added to `staged`, so `changeset_verify` had
  no evidence it came from extraction (0 of 5 on the heimdall build). A re-run now records it in
  `staged` with the element's id. `isExtractionChangeset` is exported for the changeset tools. The
  record also gives each staged element's `name` and `attributes`, the updates extraction staged
  (`updated`, with the value it wrote per field), the candidate deletes it listed (`candidateDeletes`), and earlier cards whole, so
  verify can classify updates, deletes and edited adds from it.
- **A verify run's next steps keep the as-built side apart from the plan.** They say to name staged
  cards after their symbols, never copy plan elements, ask about cards that can't be placed, and
  land the plan after verify rather than the as-built changeset (landing that first would make the
  plan need `force`). A verify run that stages nothing says so: with cards left it gives the same
  steps (and to reactivate the plan after `changeset_create`); with nothing to decide it says the
  plan is still active and to verify with `against: {base: true, extracted: true}`, instead of
  returning no next steps.
- **`changedInRange` flags fewer cards.** A module card is flagged only when the range added its
  file or renamed a file to it, and a class whose only changed lines are inside a changed member
  card is left to that card. Code deleted inside a class counts for the class, not the member it
  follows.
- **`model_validate` with `layers` no longer reports relationships that leave the scope.** It
  kept every relationship but only the chosen layers' elements, so each relationship to another
  layer came back as "Relationship source element … not found" (107 false errors on one model).
  It now marks the scope as `dr validate --layers` does, and the validators skip ends outside it;
  an end outside the layers that exists nowhere in the model is still an error.
- **A spec upgrade no longer resets code drift.** `project_status` measured drift from the last
  commit to `documentation-robotics/model/`, so committing a spec upgrade reset it, and a model 125
  commits behind the code read as in step. `codeDrift.modelCommit` is now the last model commit
  that isn't a spec migration (one whose `manifest.yaml` diff changes `spec_version`); `basis`
  says which rule chose it, and `lastModelCommit` with a `note` names a newer migration commit
  that was passed over (other edits in that commit don't reset drift either). A merge that brings
  in an upgrade counts as a migration, since its manifest is diffed against its first parent. An
  upgrade committed in two parts (model files first, manifest after) can under-report. If git
  can't tell migrations apart, drift falls back to the last model commit with a note rather than
  going unknown.
- **`project_status.nextStep` shows an index run alongside an active changeset.** With a
  changeset active it pointed only at `changeset_brief`, even while `codebase_index` was running or
  the index hadn't seen uncommitted edits. The changeset step stays, and `nextStep.also` carries
  the `codebase_index` call to wait for the run (`status: true, wait: 30`) or to refresh the index.
- **The cbm index leaves out DR's own folders.** codebase-memory-mcp indexed
  `documentation-robotics/` and `.dr/`, so an uncommitted changeset grew the index (5,375 to 5,525
  nodes). It takes no exclude argument, so each cbm index run adds `/documentation-robotics/` and
  `/.dr/` to a `.cbmignore` at the codebase root, keeping the developer's lines and leaving alone a
  folder they negate; `codebase_index` reports `ignoreFile` when it changed the file for a run
  that started, and `dr analyzer index --help` says so.
- **The `project_upgrade` preview predicts orphaned elements.** It listed the relationships a
  migration drops but not the elements left with nothing connected, which validation reported only
  after apply. The preview's `wouldOrphan` lists them, by their new ids, with the relationships
  they lose, whether a relationship was dropped or rewritten to other elements, read from the
  relationships the migration's dry run produces
  (`CatalogMigrationResult.details.committedRelationshipsAfter`).
- **`sourceSymbol` alone sets the symbol on the element's file.** `model_update` and `dr update`
  refused it ("sourceSymbol requires sourceFile") even when the element had a source file. It now
  goes on that file, keeping the provenance and repository: on its one location when that has no
  symbol, else added beside the symbols the file already holds (never twice). An element with no source file, or
  several, still needs `sourceFile`, and `model_add` / `dr add` say a symbol needs the file that
  contains it.
- **`dr changeset commit` no longer rewrites reports the change doesn't touch.** A commit
  regenerated the report of every layer related to a changed layer, and the README, though only
  their timestamps changed. It now regenerates the changed elements' layers, the layers at the other
  end of their relationships (read before and after the changes apply, so a relationship a delete
  purges still refreshes its other end) and both ends of each changed relationship, and no report or README is
  rewritten when only its generation time or "Last Updated" row would change. The viewer's Apply and
  `changeset_commit` share the path.

- **An element named after a code symbol keeps the word break at the dot.** `model_add` and
  `dr add` turned `PetTypeRepository.findPetTypes` into `pet-type-repositoryfind-pet-types`. A dot
  next to a camelCase part is now a word break (`pet-type-repository-find-pet-types`); other dots
  are still dropped, so `Node.js` stays `nodejs` and `3.12` stays `312`. Only new ids change:
  existing ids are stored, and no path regenerates them from the name.
- **A discarded changeset no longer leaves its base index behind.** `changeset_discard` (and
  `dr changeset discard`, and the viewer's discard) left the changeset's folder with a 32 KB
  `base-index.json`. Only the record stays now: `metadata.yaml` (name, description, status
  `discarded`) and an empty `changes.yaml`.
- **`review_open` and `dr visualize` no longer fail when another viewer holds port 8080.** The
  free-port check probed `127.0.0.1` only; on macOS that bind succeeds while another server holds
  `*:8080`, so the check said "free" and the server then failed to bind. The check now probes the
  loopback and wildcard addresses on both families. If the port is taken between the check and the
  bind, `review_open` starts the viewer again from the next port, and when every try fails it says
  what holds the port instead of telling the user to run `dr visualize`.
- **The viewer and the MCP annotation tools share one annotation store.** The viewer kept
  annotations in memory, so comments made there never reached `annotation_list`, the agent's
  annotations and replies never showed in the viewer, and everything was lost on restart. The
  viewer's `/api/annotations` routes now read and write `documentation-robotics/annotations/`
  through `AnnotationStore`, with the same request and response shapes, and the server broadcasts
  annotation changes other processes make (`annotation.added`, `annotation.updated`,
  `annotation.reply.added`, `annotation.deleted`).
- **The viewer accepts comments on elements a changeset adds.** It looked only in the base model and
  answered "Element not found"; it now also checks staged changesets' adds.

- **Index freshness follows one rule.** `project_status`, `codebase_index`, `codebase_verify` and
  `codebase_extract` share it (`judgeIndex` in `cli/src/mcp/tools/codebase-shared.ts`). The index is
  stale only when commits since it changed source files, so a commit that touches only
  `documentation-robotics/` or `.dr/` no longer makes it stale. Uncommitted source edits newer than
  the index make it `fresh-with-uncommitted-edits`, which `project_status` used to report as
  `fresh`; `codebase_index` re-indexes them without `force`. Uncommitted deletes and renames
  count whatever their mtimes, and `codebase_index` records the uncommitted source files as each
  run starts, so a later revert (`git stash`, `git checkout -- file`) shows too. The cbm analyzer
  stamps the index with the time the run started, not when it ended, so an edit made during a run
  isn't hidden. The check runs git asynchronously, and covers C/C++, Lua, Dart, Groovy and the
  `.mts`/`.cts`/`.kts` variants while leaving out vendored and built code.
- **`project_upgrade` reports what `dr validate` reports.** After apply, its validation adds the
  orphan and missing-source-reference warnings `dr validate` adds, and lists them, so an element
  the migration leaves with no relationships shows up. `filesModified` counts every model file the
  migration wrote, added or removed, and `files` lists them; it used to miss renamed layer files
  and the manifest.
- **Committing a changeset while another one is active no longer lands the active one's staged
  relationships.** `Model.load` merges the active changeset's staged relationship adds and removals
  into the model for reads, and commit saved that merged set, so committing an inactive changeset
  (the viewer's Apply, or `changeset_commit`) also wrote the active changeset's relationships into
  `relationships.yaml`, or dropped the ones it removes. Commit now starts from the committed
  relationships.
- A last stream-json line with no trailing newline is now parsed as an event instead of being
  shown as raw text in the chat.
- `changeset_verify` and `dr changeset verify --json` show both sides of a divergent field, with
  `null` where the build has no value; the `built` key used to be dropped.
- **`codebase_extract` remembers "not an element" decisions.** A re-run used to stage again the
  elements the agent had unstaged, and return the cards it had skipped. Now `reject` records cards
  that are not elements (with a reason), until `clearRejected`; a call with only those records and
  runs nothing. An element extraction staged that the agent unstages is left out too, while that
  changeset stays staged. The decisions are kept per project by file and symbol
  (`.dr/analyzers/extract/decisions.json`), under the run lock; later runs leave those symbols out
  and report the count in `notElements.skipped`. A run into an extraction changeset keeps its
  run's `since` and `layers`.
- **`codebase_extract` no longer turns URLs in test code into operations.** A route with no file and
  no `HANDLES` edge (`/owners/1` from a test client, a frontend's `ANY /users/{}`) is never
  decided as an `api.operation`; it comes back as a last, `unhandled-route` card.
- **`codebase_extract` stages relationships for elements the agent added from cards.** A member
  with no element of its own (a method of a class modelled as a component) counts as its class or
  module. `INHERITS` now maps to `specializes`, and a test case's calls to `tests`, where the
  catalog has the triple; a test that calls a served route by URL (`get("/owners/{ownerId}")`)
  `tests` the operation. On spring-petclinic, 47 of 81 tests now get a relationship (none did);
  33 of the rest wait on catalog triples (tests of object schemas, access patterns and components).
- **`codebase_extract` with `since` counts only code.** DR's own folders (`documentation-robotics/`,
  `.dr/`) and files that are neither source nor named by an element are left out of the range, so
  `changedFiles` no longer grows with the changesets extraction writes.
- **Candidate deletes with `since` say what the range did.** A symbol is `symbol-missing` only if
  the file had it at the range's base; otherwise it is `reference-never-matched` (the reference was
  wrong before the range). Without `since`, the detail says the file "has no" symbol instead of
  "no longer has".
- **Extracted ids and paths.** New operations keep the code's path parameter names
  (`GET /owners/{ownerId}`, not `{param}`), the root route is `api.operation.get-root`, and a
  `needs-attributes` card's `proposed.name` gives `proposed.id` through `model_add`
  (`pet-type-repository-find-pet-types`, not `pet-type-repositoryfind-pet-types`).
- **Paging `codebase_extract` without repeating `since`.** A page call takes the run's `since` and
  `layers`; it is refused only when it names other values, and the error quotes both. With no
  `changeset`, it reads the active extraction changeset's cards.

## [0.3.0] - 2026-11-07

**Specification Support:** v0.11.0

Bundles spec 0.11.0 (the layer rules pass: 975 relationship types, 57 predicates) and viewer 0.8.0.
`dr upgrade` takes models from 0.9.0 or 0.10.0 to 0.11.0 and rewrites retired relationship types and
predicates in the model and in staged changesets.

### Added

- **Changeset CRUD over MCP.** Three new `dr mcp` tools: `changeset_update` (rename a changeset
  or change its intent, under the changeset's file lock), `changeset_unstage` (drop the staged
  changes to one element, or one staged relationship add or delete; unstaging an add also drops
  the staged relationships to it, and `not-staged` is reported rather than raised) and
  `changeset_discard` (abandon a changeset; it deletes the staged changes, so it needs the
  changeset named explicitly (id or name) and `confirm: true`). `model_show`, `model_search` and `model_trace` now read the
  model as the active changeset leaves it: relationships with a status, a `changeStatus` per
  search result, and traces that follow staged edges (`changesetId` for another changeset,
  `base: true` for the committed model).
- **`changeset_verify` and `dr changeset verify`.** Compare a planned changeset with what was
  built: an as-built changeset, or the base model. Elements match by id, then by layer, type and
  normalized name, then by source file; fuzzy matches are `probable`, with a reason, and an
  ambiguous one is reported with its candidates rather than guessed. The report lists matched,
  missing, unplanned and divergent elements and relationships, and planned deletions that still
  exist, with a verdict. Read-only; the CLI exits 0 whatever the verdict.
- **DrBot runs on the dr MCP server.** `dr visualize` launches its Claude Code agent with an MCP
  config for this dr installation (in a private temp directory, removed when the agent exits),
  allows the `mcp__dr__*` tools that fit the mode, and tells it to stage through a changeset. If
  the config can't be written, DrBot launches as before and the server logs a warning.
  If the installed `dr-architect` agent predates MCP (no `mcp__dr__*` tools), the launch warns
  once to run `dr claude upgrade` and skips MCP.
  `dr mcp` reads `DR_MCP_ROOT_PATH` to serve a model outside its working directory.
- **Changeset-only mode on MCP.** With `DR_CHANGESET_ONLY=true` (DrBot's `--with-changesets`),
  model and relationship writes are refused unless a staged changeset is active, with a pointer
  to `changeset_create`. A refused save also clears the server's cached model.
- **`/dr-plan` and the `dr_change_planning` skill** (Claude Code; the skill also for Copilot).
  "Plan this change" now means: open a changeset with the change's intent, orient with
  `model_search` and `spec_type`, stage across layers, pressure-test with `changeset_brief` and
  `changeset_impact` until the gaps are answered or accepted, have the human review it in
  `dr visualize`, build from the brief with the changeset staged on the branch, check the build
  with `changeset_verify`, and leave the commit to the human in the PR. Installed by
  `dr claude install` / `dr copilot install`.
- **Change-modeling MCP tools: plan a change as a changeset from Claude Code.** Eight new
  `dr mcp` tools (design in `docs/CHANGE_MODELING.md`, vision in the repository README):
  - `changeset_create` (creates with the change's intent and activates), `changeset_activate`,
    `changeset_deactivate`.
  - `relationship_add` / `relationship_delete`: catalog-validated; inside a changeset they read
    the changeset's projected graph, so they relate elements that exist only in the changeset,
    report a repeated add as a duplicate, and undo rather than stack (deleting a relationship
    the changeset added unstages it; re-adding one it deleted unstages the delete).
  - `spec_type`: a type's definition, attributes (required, enums) and the relationships the
    catalog allows from and to it; or a layer's types.
  - `changeset_impact`: walks outward from everything a changeset touches, staged relationships
    included, and lists the existing elements reached, by layer, with the hop that reached each
    and its source files.
  - `changeset_brief`: the changeset as a spec — changes by layer with connections, layers
    reached and not, gaps (unconnected additions, missing `required` relationships, and
    connections most same-type peers have that the addition lacks), changes that trace to no
    motivation/business/product element, source files touched, open annotations, and drift.
    Both analysis tools read a new projected view, `cli/src/core/changeset-graph.ts`, that applies
    relationship changes as well as element changes. Commit and apply stay off MCP: landing a
    change is the human's step.
- **Unwired connections in `changeset_brief`.** For each added or updated element, the catalog
  triples for its type, in either direction, that it has no live relationship for, grouped by the
  other end's layer, each with `existingCount` (elements of the other type outside the changeset)
  and `addedCount` (ones the changeset adds). `unwired: "summary"` (default) lists entries for the
  layers the change reaches and the types the model has, and counts the rest per layer as
  `typesNotInModel`; `"full"` lists them all; `"none"` omits them. `unwiredLayers` filters by
  layer (unknown layers are reported).
- **Brief deltas.** `changeset_brief` returns `revision` and `revisionToken`; passing the token
  back as `since` adds a `delta`: `elements` added, removed and updated (with the fields),
  `relationships` added and removed, changes `unstaged` since, gaps opened and closed, unwired
  connections wired or new, layers newly reached or no longer reached, intent newly traced or
  untraced. Sequence numbers are assigned once and never reused: each stage, unstage and in-place
  rewrite takes the next one, and unstaged or rewritten changes leave tombstones in the
  changeset's `metadata.yaml` (the last 200), so the earlier plan is rebuilt exactly. Commit,
  apply, preview and the projection ignore tombstones; existing changesets numbered 0..n-1 load
  as they are. The delta warns when `changes.yaml` was edited by hand, or when it reaches back
  past the kept tombstones.
- **The brief's intent trace** gives each trace its `path`, doesn't walk through hubs (elements
  with more than 15 relationships), and counts an intent element the changeset adds only when it
  traces to an existing one (`anchoredBy`); otherwise the element is untraced and listed in
  `intent.unanchored`. `changeset_brief` writes short JSON objects on one line.
- **Focused impact with hub collapsing.** `changeset_impact` takes `from` (element ids to walk
  from instead of every changed element; unknown ids are listed in `unknownFrom`, and an empty or
  unresolved `from` is a warning), reports `perHop` counts, and lists elements with more than
  `hubThreshold` (default 15) relationships in `hubs` with their degree without walking through
  them, unless `expandHubs` is set.
- **`changeset_show` `detail: "summary"`.** One entry per staged change (sequence, operation,
  element id and type, or relationship source/predicate/target; for updates the changed field
  names such as `attributes.summary`), with totals per operation and no before/after snapshots.
  The default (`"full"`) is unchanged.
- **`model_update` `attributePatch` and `dr update --attribute-patch '<json>'`.** Merge into the
  element's current attributes (as the active changeset leaves them, so staged values are kept);
  a `null` value removes a key, and the merged result is schema-validated. `attributes` still
  replaces them all; passing both is an error; an empty patch is a no-op. `model_update` now also
  reloads the cached model.
- **`changeset_unstage` by one relationship end.** `source` alone or `target` alone drops every
  staged relationship add and delete at that end (optionally one `predicate`) and lists what it
  dropped; the element's own changes are untouched, and relationship removals a staged element
  delete cascaded are kept (with a `notes` entry).

- **`dr analyzer classify --tier0-only`: Tier-0 classification of the indexed project.** Every
  candidate symbol gets a card from the codebase-memory-mcp graph and the first matching Tier-0
  rule from the analyzer's mapping: a layer and type, "not a model element", or a narrowed set of
  choices for a later tier. Candidates are classes, interfaces, functions, methods, modules,
  routes and every other label a rule names (types, enums, traits), outside build and vendored
  paths. No model calls, no network, no writes. The default output is a summary by outcome, type
  and rule; `--json` or `--output <file>` gives each symbol's outcome and facts, and `--cards`
  adds the full card. `--label`, `--file`, `--exclude` (added to the vendor exclusion) and
  `--limit` narrow the run. Without `--tier0-only` the command explains that model-backed
  classification is not built yet. Source is read from the codebase by each symbol's line range,
  one read per file, so a 3,000-symbol project classifies in about 2 seconds; CBM's
  `get_code_snippet` is only a fallback (one call per symbol was 47 seconds on the same project),
  and asks for `source_mode: "full"`, since CBM 0.12's default answers classes and modules of
  200 lines or more with an outline and caps other source at about 2,500 tokens. The card
  builder is `src/analyzers/cards/`, which the classify-eval harness now imports, so its
  measurements are of this code.

- **Tier-0 classification rules** (`src/analyzers/tier0-rules.ts`). Rules are data in an
  analyzer's `extraction-heuristics.json` (heuristics with a `parameters.tier0` block: CBM labels,
  regular-expression conditions on decorators, declaration, file path and name, and a `decide` or
  `narrow` outcome; unknown keys are rejected). The engine returns a decide, reject (not an
  element) or narrow action, and `declarationOf` reads the declaration past comments, docstrings
  and decorators, across lines while brackets are open. The cbm analyzer ships 17 rules: route
  handlers (`@GetMapping`, `router.get`, `items_router.post`, NestJS `@Get`, JAX-RS `@GET`) to
  `application.applicationfunction` (the Route is the operation), controllers to
  `application.applicationinterface`, JPA entities and SQLModel table classes alike to
  `data-model.objectschema`, Spring Data repositories to `data-store.accesspattern`, generated
  client code and component props to `none`, test files and annotations to the testing layer
  ahead of every framework rule, and narrowing rules for UI library directories, file-based routes
  (Next.js `app/` page, layout and route files only), Spring services and other interfaces.
  `MappingLoader.getHeuristics()` returns them in order. `dr analyzer classify --tier0-only`
  applies them; the design is `docs/analyzers/CASCADE_DESIGN.md`.
- **`dr visualize --with-changesets`: DrBot can stage model changes for you to review.** Between
  the read-only default and `--with-danger`, the chat agent (Claude Code) may now create, activate
  and inspect changesets, stage new elements, element updates and new relationships (`dr add`,
  `dr update`, `dr relationship add`), and unstage one element it staged by mistake. It cannot
  commit, apply, revert, discard or delete a changeset, or delete elements or relationships: those
  stay with you. Because `dr add` and its siblings write straight to the model when no changeset
  is active, the agent process also runs with `DR_CHANGESET_ONLY=true`, and every base-model save
  refuses under it (`core/changeset-only-guard.ts`), so nothing the agent does lands outside a
  changeset. The visualization server gains `POST /api/changesets/{id}/commit` and
  `POST /api/changesets/{id}/discard` (bearer auth) so the viewer can commit or throw away what
  the agent staged; `docs/api-spec.yaml` is regenerated.
- **`dr farm add` adopts a codebase's own model instead of scaffolding a duplicate.** Before
  creating `<name>-model`, the command looks for a model at the codebase path using the same
  lookup order as composed validation (`documentation-robotics/model`, `model`, then the path
  itself; the resolver now lives in `resolveModelDirectory` in `utils/project-paths.ts`, shared
  with `ComposedReferenceValidator`). When one is found it is registered in place: `farm.yaml`
  records its path relative to the farm root (which may leave it, e.g.
  `../heimdall/documentation-robotics/model`), nothing is created, text output says
  `(existing model, adopted in place)` and JSON carries `model_adopted: true` plus the absolute
  `model_path`. A team that adopted DR per repository therefore no longer gets a silent, empty
  duplicate that `farm sync` writes to forever. `--new-model` forces the old scaffold even when
  the codebase holds a model, warning that it is being ignored (`ignored_model` and `warning` in
  JSON); `--model <path>` registers a model explicitly (resolved with the same lookup order, and
  an error if nothing is there). The rest of the farm copes with an adopted model: `dr farm
remove --delete-model` deregisters a project whose model lies outside the farm root or inside
  its own codebase without deleting anything (`modelDeleted: false` with a `model_kept_reason`;
  the traversal guard still applies to in-farm deletes, which are no longer an error for an
  outside path), `dr farm sync --auto-commit` skips the farm-level git commit for a model that
  belongs to another repository and reports it as `git_committed: false` with a `git_warning`
  (a warning on stderr in text mode) instead of failing, and `status`, `validate` and `sync` read
  and write the adopted model where it is. Staged changesets for any model now go under the
  model's own project root (`Model.rootPath`) rather than `<farm>/<model>`, which is the same
  place for farm-scaffolded models. (#962)

- **`dr relationship prune [--dry-run] [--layers <layers...>] [--format text|json]`** removes
  every `relationships.yaml` row whose `source` or `target` matches neither the UUID `id` nor the
  dotted `path` of any current element (both forms are legal in the file, so matching on only one
  produced false positives). `--dry-run` lists the rows with the unresolved side and writes
  nothing; `--layers` restricts the scan to rows whose source or target layer is listed; kept rows
  keep their order and the file's header comment is preserved. Inside an active changeset the
  removals are staged as relationship deletions and applied at `dr changeset commit`. Exit code is
  0 whether or not rows were removed. (#964)

- **`dr upgrade` rewrites relationships retired by the spec 0.10.0 catalog.** The 0.9.0 → 0.10.0
  model migration now also rewrites `documentation-robotics/model/relationships.yaml`, so models
  recorded against spec 0.9.0 still validate after the catalog cleanup: `implements` becomes
  `realizes` on every relationship; a relationship whose triple was renamed (for example
  `applicationprocess depends-on dataobject` to `accesses`) takes the new predicate; one whose
  triple was removed in favour of the reverse direction (`requestbody serves operation`) becomes the
  catalog direction with source and target swapped (`operation aggregates requestbody`). A
  rewritten relationship that would duplicate one already in the model is dropped, and
  `dr upgrade` lists each dropped relationship. The rules come from a generated table
  (`src/core/relationship-migration-table.ts`, 104 triple rules and 1 predicate rename) built by
  `scripts/generate-relationship-migration.ts` from the `applied-*.json` change records under
  `scripts/spec-enrich/data`; adding the record of a later change set and rerunning the script
  extends the migration (`--check` reports a stale table, and a unit test compares the committed
  table with a fresh build).
- **The same migration rewrites relationship changes in staged changesets.** A changeset staged
  under spec 0.9.0 used to keep its retired triples through `dr upgrade`, so committing it added
  relationships that failed validation, and a staged delete of a since-rewritten relationship
  matched nothing. Each staged `relationship-add` and `relationship-delete` now takes the rewritten
  relationship and its `source::predicate::target` key (element types come from the model and from
  the elements the changeset adds). A staged add that becomes a relationship the model or the
  changeset already has is removed, as is a staged delete whose rewritten relationship the
  changeset still keeps through another relationship that was rewritten to it. `dr upgrade` lists
  each removed change per changeset. Committed and discarded changesets are left as they are.

### Changed

- **Bundled viewer bumped to v0.8.0**: `documentation_robotics_viewer` moves `0.6.1` → `0.8.0`
  (`cli/scripts/download-viewer.sh`). The viewer brings heimdall-ui 0.9.4 graph UX (viewport
  history in the URL, header graph controls, inter-layer nodes), DrBot fixes (15-minute reply
  timeout, tool steps shown, the viewer's selection sent as context) and Apply / Discard for a
  staged changeset, which call the `POST /api/changesets/:id/commit` and `/discard` endpoints
  `dr visualize --with-changesets` serves.

- **The cbm analyzer mapping names only what the spec has** (Phase 2, inventory steps 1 to 3;
  `docs/analyzers/CBM_MAPPING_INVENTORY.md`). `HANDLES` maps to `api.operation realizes
application.applicationfunction`, inverted from CBM's handler-to-route edge, instead of a
  `provides` triple the catalog lacks. `HTTP_CALLS` is traversal-only until the catalog has a
  consumer-calls-operation triple. The five edges CBM never emits (`CREATES`, `USES`,
  `REFERENCES`, `RETURNS`, `MODIFIES`) are gone. `DEFINES_METHOD` (component assigned-to function)
  and `IMPORTS` (component uses component) now create relationships, and `DEFINES` is recorded as
  provenance. `Interface`, `Type`, `Enum`, `Struct` and `Trait` map to `application.dataobject`.
  `datastore_detection` names the spec's real types. Every CBM 0.10.2 label is either mapped or
  listed as unmapped, and a unit test fails if a mapping names a type or triple the catalog lacks.
- **Every CBM edge type is in the cbm edge mapping, and edges become relationships by catalog
  lookup** (`src/analyzers/edge-relationships.ts`). Each relationship-creating edge lists the
  predicates that can express it in order of preference; the relationship is the first catalog
  triple between the two classified element types, among the end types the mapping allows
  (`conditions.from_types` / `to_types`, enforced). `dedupeRelationships` collapses the same
  relationship reached through several edge types. 17 of CBM's 48 edge types create relationships
  (adding `CALLS`, `CALL_REFERENCE`, `DATA_FLOWS`, `USAGE`, `WRITES`, `IMPLEMENTS`, `TESTS`,
  `TESTS_FILE`, `ASYNC_CALLS`, `LISTENS_ON`, `SPAWNS`, `DEPENDS_ON`, `INFRA_MAPS`, `DEPLOYS`); the
  other 31 are traversal-only with the reason, and the unit tests fail if an edge type is missing,
  names a nonexistent predicate, or lacks a reason.
- **`dr analyzer services` takes candidates only from behavioural and structural labels.** With
  the new `Interface` family mappings, data-object labels would otherwise have become service
  candidates.
- **Call-graph root nodes default to `CALLS`.** `dr analyzer callers` and `callees` used the first
  edge mapping as the default edge type, which was `HTTP_CALLS`, so root nodes and nodes without a
  typed incoming edge were labelled `HTTP_CALLS`. The default is now `CALLS` explicitly, whatever
  the mapping's order.
- **A corrupt active changeset now fails `Model.load`.** When
  `documentation-robotics/changesets/.active` names a changeset whose files cannot be read or
  parsed, `Model.load` used to fall back silently to the base model, so every command ran as if
  no changeset were active. It now throws `Failed to load active changeset '<id>': ...`, which
  means every command that loads the model fails until the changeset is repaired or the
  `.active` file is removed. A missing `.active` file is still treated as "no active changeset".
- **`dr farm add --remote` refuses a `--codebase` path outside the farm root.** `git clone` writes
  to that path, so a value such as `../elsewhere` is rejected before anything runs. Without
  `--remote` nothing is written to the codebase path (it is only recorded in `farm.yaml`), so a
  sibling checkout, `dr farm add my-service --codebase ../my-service`, is still accepted. The
  model folder `<name>-model` is always required to resolve inside the farm root.
- **CI runs on pull requests.** `cli-tests.yml` now triggers on `pull_request` against `main`
  (build, smoke suite and spec validation); the comprehensive job still runs on manual dispatch
  only. Previously every workflow was dispatch-only, so pull requests carried no checks.
- **Node-type index test follows the spec.** `tests/unit/core/node-types.test.ts` (moved from
  `tests/unit/`, where no test script ran it) asserts the generated index has one entry per node
  schema in `src/schemas/bundled/` instead of a literal 184, which had been stale since the spec
  grew to 192 types.

- **Reference validation no longer enforces a layer-direction rule.** `ReferenceValidator` used to
  reject any per-element reference whose source layer number was greater than its target's
  ("Invalid reference direction ... motivation → testing"), the opposite of the direction the
  relationship catalog itself follows (541 of its 552 cross-layer relationship types run from
  implementation layers toward intent layers). Direction is a property of the predicate, not of the
  layers (`spec/DESIGN_CHARTER.md`); the validator keeps its existence and declared-external-model
  checks. Models that validated before still validate; references previously rejected for direction
  now pass. The relationship classifier no longer warns "violates layer hierarchy" for cross-layer
  relationships, and the report `layerComplianceScore` now measures the share of cross-layer
  relationships whose predicate is in the catalog instead of the share running "higher -> lower".

### Fixed

- **`dr changeset commit` refuses a changeset name** instead of ignoring it and committing the
  active changeset. Activate the changeset to commit first. Scripts that passed a name now get an error.
- **`model_delete` in a changeset refreshes the MCP server's cached model.** Reads after it
  (`model_validate`, `model_export`) still saw the relationships the delete had staged for removal.
- **DrBot no longer writes the MCP key into Claude Code's MCP logs.** `dr mcp` printed the key to
  stderr on every start, and Claude Code keeps MCP server stderr in its logs. A launcher that
  passes the key sets `DR_MCP_QUIET_KEY=1` (DrBot does); the key is still printed when it doesn't
  match.
- **`dr changeset commit --no-validate` no longer reports validation as passed** next to
  "Validation skipped".
- **`changeset_brief` and `changeset_impact` mislabelled staged relationships after a reload.**
  `Model.load()` merges the active changeset's staged relationships into the model, and
  `ChangesetGraph` read that as the base, so in every CLI command (and in the MCP server after a
  reload) staged adds showed as `unchanged` and staged deletes vanished. The model now keeps its
  committed relationships (`getBaseRelationships()`) and the graph reads those.
- **`dr relationship add` and `delete` stacked changes inside a changeset.** Re-adding a
  relationship the changeset had deleted staged an add on top of the delete, deleting one it had
  added staged a delete on top of the add, and ends spelled as a UUID were not matched with ends
  spelled as a path. The CLI and the MCP tools now share one staging path
  (`cli/src/core/relationship-staging.ts`) that reports duplicates and undoes instead of stacking.
- **`model_trace` read only base relationships.** It now follows the changeset's staged edges.
- **`dr mcp` could overwrite its API key.** With no key path configured, `ensureKey` generated a
  new key over an existing `~/.dr-mcp-key`, breaking every client configured with it. It now
  adopts a valid existing key. A test that wrote the developer's real key file now uses a
  temporary path.
- **The changeset-only guard's error was reported as "Failed to persist changes".** It is now a
  `ChangesetOnlyError` that names the fix.
- **A long-running process (the MCP server) skipped type schemas after the first validation.**
  `SchemaValidator` recorded registered schema ids globally but kept compiled schemas per
  instance, and `model_add` builds a new validator per call, so every later add of a type fell
  back to the base schema and its required attributes went unchecked. The compiled-schema cache
  is now shared with the AJV instance it belongs to.
- **The MCP server showed stale layers after staging.** Staging invalidated a projection cache of
  the staging manager's own, while the model held by the server read from another, so a staged
  element stayed invisible to `model_show`, `model_add`'s duplicate check and relationship
  staging for up to five minutes. `StagingAreaManager` now uses the model's projection engine
  when it has a model.
- **`dr upgrade` applies catalog changes to a model already at the current spec version.**
  Element type renames and relationship rewrites ran only inside the 0.9.0 -> 0.10.0 migration,
  so a model a development CLI had already stamped 0.10.0 never received them: heimdall's model
  had 65 relationships the catalog rejects and 5 elements of the renamed `product.capability`
  type. When the model's spec version matches but it still names retired types,
  `dr upgrade` now offers "Apply catalog changes to the model", listing what it would rename and
  rewrite, and applies it without changing the version (`--dry-run` shows the plan, `--yes`
  applies it). The catalog step lives in `cli/src/core/catalog-migration.ts`, shared with the
  0.10.0 migration, and only rewrites what the table matches, so a second run finds nothing.
  Relationship rule lookup also resolves a renamed type to its new name, so the plan counts
  relationships of not-yet-renamed elements correctly.
- **`dr analyzer` works with codebase-memory-mcp 0.12.** Since CBM 0.11 every tool answers in
  text unless asked for JSON, and search_graph, query_graph and trace_path return grouped, paged
  results, so `dr analyzer index` failed with "Invalid response from list_projects" and the
  query subcommands could not read their results. Every CBM call now goes through
  `cli/src/analyzers/cbm-responses.ts`, which passes `format: "json"`, follows every result page,
  raises CBM error payloads as errors, and normalises both the 0.12 shapes and the flat 0.10
  shapes into what the analyzer reads. Behaviour that changes with it:
  - `endpoints` and `verify` take each route's handler, symbol, lines and (where the Route node
    has none, as on every fastapi route) file from its HANDLES edge; a route CBM shares between
    several handlers becomes one endpoint per handler. Endpoints with a handler keep `high`
    confidence.
  - `callers`/`callees` look up each node's file (0.12 trace rows carry none); an unknown symbol
    is a "Symbol not found" error instead of an empty list.
  - `query` returns `{ columns, rows, total }` across all pages, and a Cypher error is reported as
    `Query failed: <CBM's message>`.
  - `datastores` and the client-side endpoint fallback request node columns explicitly, so their
    query_graph paths return data (they read a `records` field, and CBM answers with
    `columns`/`rows`). On petclinic `datastores` still finds nothing; on fastapi it now reports
    a `local-storage` candidate.
  - CBM file paths are repository-relative; they are no longer resolved against the current
    directory, so a detached model (`--codebase-path`) reports the right files.
- **DrBot can run read-safe `dr` commands in default mode.** `dr chat` and `dr visualize` passed
  Claude Code a single Bash permission rule joining every read-safe command
  (`Bash(dr query|dr show|...)`); Claude Code's rules have no "or", so it matched nothing and the
  bot could run no `dr` command unless launched with `--with-danger`. Each read-safe command is now
  its own prefix rule (`Bash(dr show:*)`); the command list is unchanged, and Copilot, which reuses
  the formatter, changes the same way.
- **`dr farm status` no longer reports a deleted codebase as "Not synced yet".** The status
  command used to treat any error whose message contained "not found" as a missing sync state,
  so a project whose codebase folder had been removed showed `has_pending_changes: false`. The
  missing-sync-state case is now identified by a typed `FarmSyncStateNotFoundError` from
  `FarmSyncState.load` (exposing `code: "FARM_SYNC_STATE_NOT_FOUND"`), and a codebase that cannot
  be read is reported on the project as `codebase_error` with `has_pending_changes` unset. A
  project with `codebase_error` or `sync_state_error` prints a warning on stderr in text mode, the
  JSON envelope carries `status: "error"` and `code: 1`, and the command exits 1. (#971)
- **Farm auto-commits no longer fail silently when git itself cannot run.** The git-repository
  check used by `dr farm add`, `dr farm remove` and `dr farm sync --auto-commit` returned "not a
  repository" for every error, so a missing git binary, a permission problem or a corrupt `.git`
  left `farm.yaml` or the model modified on disk and never committed, with nothing visible outside
  `DEBUG`. Only git's own "not a git repository" answer skips the commit quietly now. Any other
  failure prints `Warning: ... was saved but not committed: ...` on stderr in text mode, and the
  JSON result carries `git_committed: false` plus a `git_warning` (on the `add`/`remove` envelope
  and on each sync project entry). (#971)
- **`dr farm sync --auto-commit` reports a failed commit as a warning on stderr.** The message
  went through `handleInfo` on stdout; it now goes through `handleWarning`. The JSON entry already
  carried `status: "error"` and `commit_error`, unchanged. (#971)
- **`dr farm sync --output <file>` rejects unsupported extensions before syncing.** Any extension
  other than `.json` used to run the whole sync and then write nothing without a word. It now
  fails fast with `Unsupported output format: <ext>. Use .json` (exit 2), matching
  `dr farm validate`. Only `.json` reports are supported; the help text says so. (#972)
- **`changeset_verify` reported a planned update the build made differently as missing.** When the
  build changed the same field to other text, the update is now divergent, with the planned and
  built values; missing is kept for updates whose fields the build left as they were before the plan.
- **`changeset_verify` against the base offered elements that predate the plan as candidates for a
  planned add** (18 operations from one barrel file in the heimdall run). New changesets record a
  base index (`base-index.json`: base element ids and relationship keys) and verify leaves those
  elements out. A changeset without one falls back to leaving out unchanged elements with no
  relationship to the plan, and the report notes it.
- **`changeset_verify` counts and lifecycle noise.** `summary.matched` now counts divergent matches
  too (`divergent` is the subset that differs), so a build whose ids all line up no longer reads
  "matched: 0". A `status` moved to a later lifecycle stage (planned → delivered, draft →
  automated; `LIFECYCLE_FIELDS` and `LIFECYCLE_STAGES` in `cli/src/core/changeset-verify.ts`) is a
  note on the match, not a divergence.
- **`changeset_brief` after the base changed under a plan.** A staged add whose element or
  relationship the base now has was counted as an added element but dropped from the added
  relationships. Both are now `alreadyInBase`, counted apart (`elementsAlreadyInBase`,
  `relationshipsAlreadyInBase`). `drift` keeps `isDrifted` and adds the overlapping staged changes
  and, with a base index, the elements and relationships added, removed or changed in the base.
- **`changeset_verify`'s hint named the wrong parameter.** With nothing active it now says to pass
  `"planned"`, not `"changesetId"`.
- **Committed changesets kept their adds.** Only a staged (not committed) changeset's adds the base
  already has are `alreadyInBase`; a committed as-built changeset's adds stay adds, so
  `changeset_verify` against it still reports its unplanned elements and `changeset_brief` counts them.
- **A staged update keeps its source-reference change.** `model_update` (MCP) and `dr update`
  wrote the new reference to a camelCase `sourceReference` key that staged snapshots do not use,
  so the file was lost and `clearSourceReference` did not clear; projection, commit and the
  changeset graph also ignored an update's reference. Both now write `source_reference` through one
  helper (`null` when cleared), and readers accept `changes.yaml` files already written with the
  camelCase key.
- **`dr changeset commit` judges the change, not the base model.** Commit (CLI, `apply`, and the
  viewer's commit endpoint) validates the base and the projected model and blocks only on errors
  the changeset introduces; errors already in the base are reported as a count. `--no-validate` now
  works on `commit`, and its help no longer advertises a `--validate` flag that could not be turned off.
- **`dr changeset commit --validate` is still accepted.** Adding `--no-validate` had dropped the
  old `--validate` flag, so scripts following the old help failed with `unknown option`. It is
  kept as a hidden no-op (validation runs by default).
- **`DR_CHANGESET_ONLY` accepts `1`, `yes` and `on`, and fails safe on unknown values.** Only `true` turned the guard on, so `DR_CHANGESET_ONLY=1` silently let `dr mcp` write the base model. `true/1/yes/on` (any case) now mean on and `false/0/no/off` mean off. Any other non-empty value turns the guard on and prints a warning naming the value once on stderr.
- **MCP error hints name MCP parameters and tools.** Over MCP, `model_add` and `model_update` source-reference errors used to name CLI flags (`--source-provenance is required`), and attribute errors pointed at a "spec resource". They now name the parameter (`sourceProvenance`) and the `spec_type` call. `relationship_delete` with no match names MCP tools instead of `dr` commands. CLI errors keep their flags, and the attribute hint now names a command that exists (`dr schema node <layer>.<type>`).
- **`dr validate` and `model_validate` report elements whose type the spec does not define.** Such elements used to pass schema validation unchecked. Each is now an error naming the element, with the closest valid type suggested when there is one (e.g. `capability` → `softwarecapability`). Relationship-schema errors name both endpoint element ids as well as their types, so errors on different elements read differently. The CLI golden test project's stale `data-store.table`/`column` and `data-model.entity` elements were migrated to `collection`, `field` and `objectschema`.
- **Attribute updates to an element of an obsolete type go through with a warning.** With the undefined-type check above, `model_update` and `dr update` refused an attributes-only update to, say, a `product.capability` element, and pointed at `spec_type` / `dr schema node` for the obsolete type, which also fails. The update now applies (there is no type schema to check against). The result carries a warning naming the type change to make: `Pass type "softwarecapability" to model_update` over MCP, `dr update <id> --type softwarecapability` on the CLI. Other schema errors still block the update.
- **`relationship_add` finds an element staged in a layer the base model does not have.** In one `dr mcp` session, `model_add` into such a layer (e.g. `data-store` in a model with no data-store directory) was staged, but `relationship_add` with it as source or target then failed with "element … not found", and `model_show`, `model_update` and `model_delete` could not find it either, until the server restarted. `relationship_add` now uses the changeset graph's resolution of both ends, `model_add` rereads the cached model when it stages into a layer the model did not list, and staging an element change through a model tells that model about the layer.
- **`model_update` and `dr update` on an element the changeset adds fold into the add.** They used to append a separate `update` change and return no changed fields. The add's snapshot is now rewritten in place, keeping its sequence number, and both return `changedFields` (e.g. `["description", "attributes.priority"]`), plus `foldedIntoAdd: true` when the update went into the add; `dr update` names the fields in its message. Updates of base-model elements still stage an `update`, now also with `changedFields`. A changeset that already has an `update` after the add (from an earlier build) keeps appending, so that update is not overridden.

- **`dr analyzer` resolves the codebase separately from the model (#953).** The
  codebase-memory-mcp analyzer used to index, query and run `git rev-parse` in the model root, so
  a model kept apart from its source code (a farm `<name>-model` folder, or a monorepo whose
  `documentation-robotics/` sits above the code) was indexed in the wrong directory or failed
  with "parent directory must be a git repository". Every analyzer subcommand now loads the model
  and passes its `codebaseRoot`, resolved in this order: the global `--codebase-path` flag,
  `manifest.codebase_path` (relative to the model root, the directory that contains
  `documentation-robotics/`), the farm manifest when the model lives in a farm, and otherwise the
  model root. Index metadata under `.dr/analyzers/` stays keyed to the model root. Models indexed
  before this change should be re-indexed with `dr analyzer index --force`. The new
  `/dr-analyzer` Claude Code command documents the workflow.
- **Commands honour `DR_MODEL_PATH` (#967).** Sixteen commands passed `process.cwd()` to
  `Model.load` when `--model` was not given, bypassing the environment variable; they now let
  `Model.load` resolve the model path.
- **`dr delete` now removes every relationship that names the deleted element.** The purge
  matched only the identifier typed on the command line, so a row that stored the element's UUID
  `id` survived a delete addressed by path (and vice versa); a delete staged in an active changeset
  never purged at all, and `dr changeset commit` then rejected the changeset for the dangling row.
  Deletes on the base model, with and without `--cascade`, now remove rows keyed by UUID or by
  path for the element and each cascade-deleted dependent. A staged delete also stages the
  removal of every row naming the element, commit applies the purge even for changesets staged
  before this fix, and commit validation no longer counts rows naming a deleted element as
  errors. (#963)
- **`dr relationship delete` can remove a row whose endpoint no longer exists.** It used to
  require the source to resolve to a live element and failed with "Source element ... not found"
  for exactly the dangling row being removed. Endpoints are now matched by the value stored in
  the row, or by any identifier of the element they resolve to, so a row stored by UUID is also
  found when the path is typed. (#963)
- **Staged changesets no longer need `--force` to commit after `dr upgrade`.** An upgrade writes a
  new spec version into the manifest (and its migrations may rewrite element files), which changed
  the model snapshot every staged changeset is checked against, so `dr changeset commit` reported
  drift for all of them. `dr upgrade` now re-baselines each staged changeset whose base snapshot
  matched the model before the upgrade onto the upgraded model, for migrations and `--force`
  version bumps alike, and lists them. A changeset that had already drifted before the upgrade
  keeps its old snapshot, so its drift still blocks the commit, and `dr upgrade` names it.
- **`dr upgrade` to spec 0.10.0 now keeps the `objectschema.required` conversion.** The migration
  rewrote `08_data-model` files to turn a comma-separated `required` string into an array, but the
  upgrade then saved the loaded data-model layer, still holding the string, over them, so object
  schemas kept failing 0.10.0 validation. The migration now converts the loaded layer as well.

## [0.2.0] - 2026-09-16

### Added

- **HTTP transport for the MCP server**, allowing the MCP server to run as a standalone HTTP endpoint alongside the existing stdio transport (#934).
- **Model Farm support**, introducing a dual-root model layout that decouples a model's location from its codebase root via an optional `codebase_path` manifest field, plus farm-wide project registration and sync tooling (#913).
- **Multi-repo / federated model validation**, extending cross-model reference resolution and `VerifyEngine` source-path resolution to work across detached codebase and model roots (#897, #913).

## [0.1.13] - 2026-08-21

**Specification Support:** v0.9.0 (now formally tagged as `spec-v0.9.0`; CLI content support is unchanged from 0.1.12)

### Changed

- **Bundled viewer bumped to v0.6.1**: `documentation_robotics_viewer` moves `0.6.0` → `0.6.1`,
  picking up native `heimdall-ui` 0.8.0 edge-hover support and model-graph/node-page fixes. No
  CLI-side API changes required — the viewer continues to consume the existing `/api/model` and
  `/api/spec` shapes.

### Testing

- **Added end-to-end coverage for the pre-0.8.2 legacy slug-id migration** in
  `Model.load()`/`loadLayer()` (`tests/integration/model-legacy-migration.test.ts`). Previously
  this migration — which rewrites a legacy `id: {layer}.{type}.{slug}` element to a deterministic
  UUID `id` plus a `path` carrying the old slug, transparently on every load — only had thin,
  indirect unit coverage (`model-deterministic-uuid.test.ts`) that never actually loaded a
  legacy-format YAML file through the real `Model.load()` API. The new tests write real pre-0.8.2
  YAML to disk and verify: the migration fires and produces a stable, deterministic UUID across
  repeated loads; an already-migrated (UUID id + path) element passes through unchanged; and the
  migration works for layers beyond `motivation` (verified against `product`, added in spec
  v0.9.0).

### Documentation

- Corrected `CLAUDE.md` and `README.md`, which both described a `.dr/changesets` →
  `documentation-robotics/changesets` auto-migration (with `.dr.backup/` rollback) that no longer
  exists in source — it was removed in an earlier fix and the docs were never updated. Both now
  point at the actual mechanism for spec-version model migrations: `dr upgrade`, driven by
  `MigrationRegistry` (`cli/src/core/migration-registry.ts`).
- Fixed a dangling "see migration guide" reference in `spec/CHANGELOG.md`'s 0.9.0 entry — no such
  guide exists; the reference now points at `dr upgrade`, which already automates the 13-layer
  renumbering migration (and has been covered by `migration-registry.test.ts` and
  `upgrade-command.test.ts` since it shipped).

## [0.1.12] - 2026-08-19

**Specification Support:** v0.9.0

### Fixed

Follow-up audit of the 0.1.11 attribute-collision fix, searching the codebase for other places
that hand-munge model data using a hardcoded name/naming-convention filter instead of consulting
the actual schema. Found and fixed three more instances of the same defect class:

- **`__semanticId__` (a third graph-internal bookkeeping key, alongside `__references__`/
  `__relationships__`) could leak into persisted `attributes`**, reopening the same class of bug
  0.1.11 fixed. Root cause: `GraphModel.fromElement()` aliased `node.properties` and
  `node.attributes` to the _same object_ whenever attributes were non-empty, so `layer.ts`'s
  in-place mutation of `properties` (to stash bookkeeping keys with no separate channel on
  `GraphNode`) silently mutated `attributes` too — and `attributes` is exactly what gets
  persisted. `model.ts`'s 0.1.11 filter only knew about two of the three keys actually injected,
  so `__semanticId__` (set on legacy-format elements converted to UUID) passed straight through.
  Fixed at the source: `properties` is now always an independent copy, so no future bookkeeping
  key can repeat this leak regardless of whether `model.ts`'s allowlist is kept in sync
  (`__semanticId__` was also added there, as defense-in-depth only).
- **`ReferenceRegistry` misread `api.link.operationRef`** (a schema-declared OpenAPI URL
  fragment, e.g. `"#/paths/~1users/get"`) **as a cross-element reference**, feeding `dr trace`
  and `dr delete`'s dependency graph. It matched a hardcoded reference-property list and the
  `*Ref`/`*Reference` naming convention purely by coincidence — no check confirmed the value
  actually looked like a DR element id. Fixed by requiring the value to match the shape of a
  real element reference (UUID or a `{layer}.{type}.{slug}` id with a known layer prefix) before
  registering it, without weakening the existing broken-reference detection (a value that looks
  like a reference but doesn't resolve is still flagged).
- **`dr export plantuml --include-sources` could mislabel real domain data as source-code
  provenance.** `extractSourceReference()`'s legacy fallback read
  `properties["x-source-reference"]`/`properties.source.reference` with no check for whether the
  node's own schema declares either name as a real attribute — which 41 node schemas do (4
  declare `x-source-reference`, e.g. `data-store.accesspattern`; 37 declare `source`, e.g.
  `security.accesscondition`). Fixed by gating the fallback on the same schema check `saveLayer()`
  already uses.

## [0.1.11] - 2026-08-19

**Specification Support:** v0.9.0

### Fixed

- **`dr add`/`dr update` silently dropped `attributes.source`/`attributes.x-source-reference` on
  every save**, even when the element's own schema declared one as a real (sometimes required)
  domain attribute. `Model.saveLayer()` treated both names as internal graph-bookkeeping fields —
  a hardcoded, type-blind blocklist, applied to every node type regardless of what its schema
  actually declares — and stripped them from `attributes` before writing YAML. Validation ran on
  the in-memory element _before_ this stripping, so `dr add`/`dr update` always reported success;
  the corruption only surfaced later, disconnected from the write that caused it, the next time
  the element was loaded or validated (a hard failure for the 3 node types that mark the
  attribute required; permanent, completely silent data loss for the 38 that leave it optional).
  Affected 41 of 191 node schemas across 8 layers (API, APM, Data Store, Navigation, Security,
  Technology, Testing, UX) — reported from `security.accesscondition.attributes.source`, a
  required attribute. `saveLayer()` now only strips a key that the element's own schema doesn't
  declare, so this class of collision can't silently recur for some other attribute name.

### Added

- **`dr repair:attribute-collision`**: detects and best-effort-recovers data lost to the bug
  above in existing models. Scans every element for a schema-declared `source`/
  `x-source-reference` attribute that's currently missing, then searches changeset history
  (committing a changeset does not delete it) for the most recent value that was recorded before
  the bug stripped it. Report-only by default; `--apply` restores every recoverable value and
  re-saves the affected layers. Elements with no recoverable value are always reported, never
  fabricated — those need `dr update <id> --attributes '{...}'` to re-supply the value manually.
  `--format json` for automation.

### Testing

- **`npm test`'s integration-test glob silently ran only 9 of 75 files** (`tests/integration/**/*.test.ts`
  matches "one directory, then a file" under `/bin/sh` — the shell npm actually uses for scripts —
  which requires at least one intermediate directory; the 66 files sitting directly in
  `tests/integration/` were never collected at all). Discovered while adding this release's own
  regression tests, which are in that directory and initially weren't running either. Fixed by
  passing bare directory paths instead (`./tests/integration/`), matching the convention already
  used elsewhere in the same script — `bun test` recurses a directory on its own, no shell glob
  needed. Same fix applied to `test:integration` and `test:perf`, which had the same problem.
  Running the full 75-file suite together for what may be the first time surfaced 5 pre-existing,
  reproducible failures in `dr trace`'s dependency-chain counting (`tests/integration/trace-populated.test.ts`),
  confirmed unrelated to this release (they fail identically with this release's changes reverted)
  and unrelated to the glob fix itself (they reproduce in isolation). Since they now genuinely run
  in CI's release gate too (the same gate this whole fix was silently skipped by moments earlier),
  excluded explicitly via `--test-name-pattern` — matching this same script's existing
  `BaseIntegrationManager` exclusion — rather than left to block this release on an unrelated,
  pre-existing bug. Applied consistently everywhere that pattern already appears
  (`test`/`test:unit`/`test:integration`/`test:all`/`test:coverage*`). Tracked as a known issue for
  a follow-up release, not fixed here.

## [0.1.10] - 2026-08-19

**Specification Support:** v0.9.0

### Changed

- **Bundled viewer bumped to v0.6.0**: `@tinkermonkey/heimdall-ui` moves `0.5.2` → `0.7.0`, and the
  Model/Schema graph is substantially reworked on top of it — new galaxy/clustered layout engines
  with a Layout/Boundaries/Node-margin/Relations control flyout, the Inspector is now a floating,
  auto-hiding detail drawer instead of a permanent sidebar column, selections made from the nav
  tree or a cross-layer link now pan the graph to bring themselves into view instead of leaving you
  to go find them, Fullscreen now keeps the layout controls and inspector visible instead of
  dropping them, dark canvas is the default on first visit, and view/selection state now round-trips
  through the URL (deep-linkable, bookmarkable, shareable). No CLI-side API changes required — the
  viewer continues to consume the existing `/api/model` and `/api/spec` shapes.

## [0.1.9] - 2026-08-14

**Specification Support:** v0.9.0

### Changed

- **Bundled viewer bumped to v0.5.1**: picks up the new page view (a document-form alternative to
  the graph, with breadcrumb/stat-grid/facts/row tables for Model/Schema layers, spec node types, and
  model elements), a Heimdall spring-based force layout for the graph, and a WCAG 2.1 AA color-contrast
  fix on the new page-view table headers. `@tinkermonkey/heimdall-ui` is now resolved to an exact
  npm-registry version rather than a pinned git commit. No CLI-side API changes required — the viewer
  continues to consume the existing `/api/model` and `/api/spec` shapes.

## [0.1.8] - 2026-08-12

**Specification Support:** v0.8.4

### Fixed

- **`dr visualize` no longer requires Bun**: the visualization server had a hard runtime
  dependency on Bun-specific APIs (`Bun.serve()`, `hono/bun`, `Bun.spawn`/`Bun.spawnSync`,
  `Bun.watch`), so it needed a separate Bun install even though `dr` itself runs fine under
  plain Node.js — the actionable-error workaround shipped in 0.1.7 (#799) only softened the
  landing. Replaced with `@hono/node-server`, `@hono/node-ws`, `node:child_process`, and
  `chokidar`, and changed the CLI to spawn the server subprocess via `process.execPath`
  (whichever runtime is already running the CLI) instead of a literal `bun` binary. `dr
visualize` now works end-to-end — HTTP, WebSocket, file watching, and the AI chat feature —
  on a machine with only Node.js installed. (#800)
- **Chat subprocess spawn failures no longer crash the whole server**: `launchClaudeCodeChat`/
  `launchCopilotChat` had no error handler on the newly-Node `child_process.spawn()` call.
  Node reports spawn failures (e.g. `claude`/`gh`/`copilot` missing from `PATH`) asynchronously
  via an `'error'` event rather than a synchronous throw, and an unhandled one crashed the
  entire `dr visualize` process — dropping every connected client — instead of failing just the
  one chat request that triggered it.
- **Hung chat subprocesses could never be force-killed**: the SIGTERM→SIGKILL escalation logic
  checked `proc.killed`, which under Node means "`kill()` was called," not "the process actually
  exited" (Bun's `Subprocess.killed`, which this code was originally written against, means the
  latter) — so a subprocess that ignored SIGTERM was never escalated to SIGKILL and leaked
  indefinitely instead of being cleaned up.
- **`dr visualize` crashed instead of showing a clean error when the port was already in use**:
  a bind failure (e.g. `EADDRINUSE` from a still-running previous instance) is reported
  asynchronously by Node's HTTP server; `start()` now waits for it and surfaces an actionable
  "port already in use" message instead of an unhandled exception.

(#803)

## [0.1.7] - 2026-08-12

cli-v0.1.6 was tagged but never published — CI's release gate failed on analyzer
integration tests that had always been running under a silently-broken timeout
config (see CI notes below). No npm package or GitHub release was ever created
for 0.1.6, so its entry is renamed to 0.1.7 rather than superseded by a new one.

**Specification Support:** v0.8.4

### Fixed

- **Fresh installs were broken**: `npm install -g @documentation-robotics/cli` failed with
  `Cannot find module '@opentelemetry/api-logs'`, then (once worked around) `Cannot find
module 'glob'`. Both packages — along with the rest of the `@opentelemetry/*` family that's
  actually reachable at runtime — were misclassified as `devDependencies`, which npm does not
  install for consumers of a published package, even though they're imported unconditionally
  by core, always-loaded code (`telemetry/index.ts`, `core/relationship-catalog.ts`). Moved
  the reachable packages to `dependencies`; kept the rest (only ever loaded by an internal
  debug build variant that's never published) in `devDependencies` to avoid bloating installs.
  (#797)
- **`dr visualize` now fails elegantly when Bun isn't installed**: it spawns its server as a
  Bun subprocess, which previously crashed with a raw, unexplained `spawn bun ENOENT` on any
  machine without Bun (true for every fresh install, since Bun is devDependency-only). It now
  shows an actionable error with install instructions instead. `dr visualize` still requires
  Bun for now — removing that dependency entirely is tracked in #800. (#799)

### CI

- The release pipeline now packs the CLI and installs it globally with `--omit=dev` into an
  isolated prefix before every release — simulating a real `npm install -g` consumer install —
  then runs `dr --version`/`dr --help` as a release gate. This class of dependency-classification
  bug can no longer reach a publish.
- Fixed the analyzer MCP `initialize` handshake timeout (2000ms → 5000ms) and the test suite's
  real per-test timeout, which had silently been Bun's 5000ms default rather than the intended
  30s — `bunfig.toml`'s `timeoutMs` key was never a real Bun config option. Both issues surfaced
  together when `codebase-memory-mcp` (an external, unpinned CI dependency) got slower across
  three releases in 48 hours. Now set via an explicit `--timeout=30000` flag on every `bun test`
  invocation. See #802 for the full investigation.

## [0.1.5] - 2026-07-23

**Specification Support:** v0.8.4

### Added

- **Full `dr analyzer` subcommand suite** (CBM analyzer) — six new subcommands for
  querying an indexed project's code-behavior model:
  - `services` — infers services/components from indexed code using mapping-driven
    heuristics (no hardcoded labels), with `--layer` filtering
  - `datastores` — infers datastores/databases by cross-referencing `IMPORTS` edges
    and naming patterns against the analyzer mapping
  - `callers <qualified-name>` / `callees <qualified-name>` — traverses the call
    graph in either direction with configurable `--depth` (default 3, max 10)
  - `query <cypher>` — raw Cypher passthrough as an advanced escape hatch
  - All subcommands support `--json` output and respect the active analyzer session
- **`dr analyzer verify`** — compares graph-discovered API routes against modeled
  `api` layer endpoints and reports four buckets: `matched`, `in_graph_only` (gaps),
  `in_model_only` (drift), and `ignored`. Supports changeset-aware verification
  (transparently diffs against the active changeset's projected view), `.dr-verify-ignore.yaml`
  for suppressing known false positives (glob matching on `handler`/`path`, exact
  matching on `element_ids`), and `text`/`json`/`markdown` output formats
  (`--format`, or inferred from `--output` file extension)

### Changed

- **CBM analyzer error handling hardened** — silent `return []` / empty-catch
  fallbacks across `services()`, `datastores()`, `verify()`, and call-graph
  traversal replaced with explicit `CLIError`s and diagnostic warnings, so
  misconfiguration (missing heuristics, invalid graph responses, path resolution
  failures) surfaces as actionable errors instead of confusing empty results
- **Bundled viewer updated to v0.4.0** — `dr visualize` now serves the "Heimdall" UX
  rebuild of the `documentation_robotics_viewer` bundle, which replaces the previous
  React Flow / Flowbite React / Storybook front-end stack with `@tinkermonkey/heimdall-ui`.
  The REST/WebSocket API contract, JSON-RPC chat service, and `spec_node_id` format are
  unchanged, so no CLI server or client code changes were required.

## [0.1.3] - 2026-03-14

**Specification Support:** v0.8.3

### Added

- **Cross-layer relationship support** — model elements can now reference elements in
  lower layers via typed relationships; the relationship registry tracks and validates
  these cross-layer links at commit time
- **`/dr-relate` command** — new Claude Code integration command for creating and
  managing cross-layer relationships interactively
- **`/dr-audit-resolve` command** — new Claude Code integration command for walking
  through relationship and node audit findings and applying spec or model updates
  directly; supports `--auto` mode for non-interactive bulk resolution

### Changed

- **`/dr-ingest` renamed to `/dr-map`** across all integration files for improved
  clarity; `/dr-ingest` is no longer available
- **`dr validate --strict`** now counts intra-layer relationships in addition to
  cross-layer references, making the strict quality gate non-trivial to pass on a
  sparsely connected model
- **Bundled spec updated to v0.8.3** — 1,447 total relationships (up from 969),
  including 495 new inter-layer schemas and 2 new APM node types (`apm.alert`,
  `apm.dashboard`)

### Fixed

- **Changeset create** no longer fails to activate the newly created changeset as the
  active changeset
- **Changeset delete** guard now correctly warns when attempting to delete the active
  changeset instead of silently proceeding
- **False conflict detection** in drift detection: source and installed files that are
  already in sync no longer reported as conflicting
- **`/api/model`** server endpoint no longer returns an empty `links` array when the
  model contains relationships

## [0.1.2] - 2026-03-08

**Specification Support:** v0.8.2

### Added

#### Enhanced Delete Command

- **Cascade deletion** - `--cascade` flag removes dependent elements automatically to prevent orphaned references
- **Dry-run mode** - `--dry-run` flag previews what would be deleted without actually deleting
- **Dependency display** - Shows all elements that depend on the target element before deletion
- **Transitive dependency tracking** - Identifies both direct and transitive dependents
- **Safe deletion workflow** - Prevents deletion of elements with dependents unless explicitly cascaded

#### Relationship Catalog Command (Modern Link Registry Replacement)

- **`catalog types`** - List all relationship types from the catalog with filtering by category or layer
- **`catalog info`** - Display catalog metadata (version, total types, categories)
- **`catalog search`** - Search relationship types by keyword across ID, predicate, and description
- **`catalog validate`** - Validate model relationships against the catalog with strict mode support
- **`catalog docs`** - Generate comprehensive markdown or JSON documentation
- **Modern architecture** - Uses `relationship-catalog.json` v2.1.0 instead of deprecated `link-registry.json`
- **34 relationship types** - Covers structural, behavioral, dependency, flow, and other semantic relationships
- **ArchiMate alignment** - Maps relationships to ArchiMate 3.2 concepts where applicable
- **Multiple output formats** - Table, JSON, and Markdown for different use cases

#### Core Relationship Catalog System

- **RelationshipCatalog class** - Manages semantic relationship type definitions
- **Predicate validation** - Ensures relationships use valid predicates from the catalog
- **Layer-specific filtering** - Get relationship types applicable to specific layers
- **Category-based organization** - Group relationships by semantic category
- **Rich metadata** - Includes directionality, transitivity, symmetry for each relationship type

#### Improved Safety Features

- **Dependency checking** - Automatically detects and warns about dependent elements
- **Preview capability** - Combine `--cascade --dry-run` to see all elements that would be removed
- **Enhanced error messages** - Clear guidance on using `--cascade` or `--force` flags
- **Relationship validation** - Validates predicates and layer applicability

### Changed

- **`--force` flag behavior** - Now also skips dependency checks in addition to confirmation prompts
- **Delete command output** - More detailed information about dependencies and elements to be removed

#### Migration Tools & Documentation

- **Comprehensive migration guide** - Complete guide for migrating from Python CLI to TypeScript CLI (`docs/MIGRATION_FROM_PYTHON_CLI.md`)
- **Annotation export utility** - Tool to export Python CLI annotations to JSON/Markdown (`cli/src/utils/export-python-annotations.ts`)
- **Deprecation notice** - Formal deprecation announcement with timeline and FAQ (`docs/PYTHON_CLI_DEPRECATION.md`)
- **CI/CD migration examples** - GitHub Actions, GitLab CI, Jenkins, Docker examples
- **Command mapping table** - Complete mapping of all Python CLI commands to TypeScript CLI equivalents
- **Troubleshooting guide** - Common migration issues and solutions

### Deprecated

- **Python CLI (entire codebase)** - Deprecated as of January 2026
  - Final release: v0.8.0 (planned)
  - Removal: After 1-month transition period
  - Migration: See `docs/MIGRATION_FROM_PYTHON_CLI.md`
  - Reason: Uses deprecated link-registry.json, slower performance, divided development effort

- **Python CLI's `links` command** - Replaced by modern `catalog` command in TypeScript CLI
  - Old system used deprecated `link-registry.json` (removed in spec v0.8.0)
  - New system uses `relationship-catalog.json` v2.1.0+
  - Migration: Use `dr catalog types` instead of `dr links types`

### Fixed

- **UUID/path identifier separation** — Elements now carry two distinct identifiers: `id`
  (UUIDv4, schema-compliant) and `path` (`{layer}.{type}.{kebab-name}` slug, graph key and
  user-facing identifier). Resolves 241 schema validation errors caused by slug-format ids
  failing `format: uuid` validation and UUID ids failing naming convention checks.
  - Migration-on-load handles all existing model data automatically — no manual steps required
  - All CLI lookups, exports (ArchiMate, OpenAPI, PlantUML, GraphML, Markdown), display
    commands, and validators updated to use `path` as the human-readable identifier
  - Deterministic UUID derivation (SHA-256-based) ensures stable ids across repeated loads
    during migration
- **Changeset commit crash** — Fixed crash when relationships registry is missing from
  projected model during changeset commit
- **Visualize command port detection** — `dr visualize` now auto-detects an available port
  when the default port is already in use
- **Visualization server hang** — Fixed hang caused by incorrect `spec_node_id` derivation
  for elements in the viewer-compatible spec format
- **dr-viewer bundled** — Visualization UI updated to dr-viewer v0.3.0

## [0.1.1] - 2026-02-28

**Specification Support:** v0.8.1

### Added

- **Relationship Audit** (`dr audit`): Comprehensive analysis of relationship coverage,
  semantic duplicates, gap analysis, and balance across all 12 layers. Features:
  - Text, JSON, and Markdown output formats
  - Quality gate mode (`--threshold`, exits 1 if below thresholds)
  - AI-assisted evaluation (`--enable-ai`) for low-coverage elements
  - Before/after differential pipeline (`--pipeline`)
  - Per-layer filtering (`--layer <name>`)
  - Writes both JSON and Markdown reports by default
- **Node Audit**: Per-layer spec node type quality analysis (AI-assisted evaluation
  for alignment scoring)
- **Spec Reference Installation**: `dr init` now installs the complete specification
  reference to `.dr/spec/` for offline validation and introspection
- **Visualization Server OpenAPI spec**: Auto-generated via `npm run generate:openapi`;
  includes full bearer auth security scheme on all 13 protected `/api/*` routes

### Fixed

- **OpenAPI Exporter**: Fixed `TypeError: Cannot read properties of undefined (reading
'schemas')` crash when exporting models with no schema definitions
- **Visualization Server API**: Aligned `ElementResponseSchema` with full
  `IElement.toJSON()` shape — added `spec_node_id`, `layer_id`, `attributes`,
  `source_reference`, `metadata`, `references`, and `relationships` fields; corrected
  `source_reference` nested structure and `id` field validator
- **Bundled schemas**: Pruned 148 stale node schemas from `cli/src/schemas/bundled/`
- **Upgrade conflicts**: Fixed missing baseline handling in integration upgrade conflict
  detection
- **Compatibility suite**: Updated test cases for renamed `data-store` node types
  (`table`→`collection`, `column`→`field`); all 141 steps pass

### Changed

- **Spec bundle format**: CLI now bundles spec as 14 compiled JSON files
  (manifest.json + base.json + 12 layer files) instead of individual schema files;
  schema validator, relationship schema validator, and relationship catalog updated
  to read the new flat format
- **Removed dead commands**: Deleted `migrate`, `chat-logs`, `graph-migrate`,
  `model-migrate`, `project`, and `element` subcommands; removed `ProjectionEngine`,
  `graph-migration`, `neo4j-migration`, `ladybug-migration`, `graph-mapping`
- **Predicate validation now active**: Semantic validator loads predicates from
  `base.json` (previously referenced a non-existent `relationship-catalog.json`)
- **Audit output**: `dr audit` writes both JSON and Markdown reports by default

## [0.1.0] - 2026-01-11

### 🎉 Initial Release

First stable release of the Documentation Robotics CLI - a TypeScript/Bun implementation providing fast, production-ready architecture modeling.

**Specification Support:** v0.7.1

### Added

#### Core Model Management

- **Initialize models** - Create new DR models with `dr init`
- **Element operations** - Add, update, delete, and show elements across all 12 layers
- **List and search** - Query elements by layer, type, or search term
- **Model info** - Display model metadata and statistics

#### Validation Pipeline

- **4-stage validation** - Schema, naming, reference, and semantic validation
- **Schema validation** - JSON Schema compliance (AJV)
- **Naming validation** - Element ID format enforcement (`{layer}.{type}.{kebab-case-name}`)
- **Reference validation** - Cross-layer reference integrity (higher → lower only)
- **Semantic validation** - Business rule validation
- **Validation commands** - `dr validate`, `dr validate-layer`, `dr validate-element`

#### Cross-Layer Integration

- **Reference registry** - Tracks 60+ cross-layer reference patterns
- **Relationship registry** - Manages intra-layer relationships with predicates
- **Dependency tracing** - `dr trace` for impact analysis
- **Projection** - `dr project` to project dependencies between layers
- **Link management** - Discover, validate, and document inter-layer links

#### Model Evolution

- **Changesets** - Track, apply, and revert model changes
- **Migration system** - Automated migration between specification versions
- **Upgrade command** - Unified `dr upgrade` for spec reference and model migration
- **Conformance checking** - `dr conformance` validates model completeness

#### Export Formats

- **ArchiMate** - Export layers 1, 2, 4, 5 (motivation, business, application, technology)
- **OpenAPI** - Export layer 6 (API) to OpenAPI 3.0 specs
- **JSON Schema** - Export layer 7 (Data Model) to JSON Schema
- **PlantUML** - Visual diagrams for all layers
- **Markdown** - Documentation export for all layers
- **GraphML** - Graph analysis format for all layers

#### Visualization Server

- **Interactive web interface** - `dr visualize` launches server at http://localhost:8080
- **WebSocket support** - Real-time model updates
- **Element annotations** - Add comments and notes to elements
- **Changeset tracking** - View and manage changesets
- **File watching** - Auto-reload on model changes
- **Authentication** - Token-based auth (enabled by default)

#### AI Integration

- **Claude Code client** - Chat about your model with Claude
- **GitHub Copilot client** - Chat about your model with Copilot
- **Multi-client support** - Auto-detect available AI CLI tools
- **Context provider** - Provides model context to AI conversations
- **Agent abstraction** - Unified interface for AI interactions
- **Preference storage** - Remembers your preferred AI client

#### Source Code Linking

- **Source references** - Link architecture elements to source code locations
- **Provenance tracking** - Track how references were created (extracted, manual, inferred, generated)
- **Repository context** - Optional Git remote URL and commit SHA
- **Symbol references** - Link to specific functions, classes, or variables
- **Search by source** - Find elements by source file path

#### Developer Experience

- **Fast startup** - ~150ms CLI startup time (8x faster than Python CLI)
- **Comprehensive help** - Detailed help for every command
- **Error messages** - Clear, actionable error messages with fix suggestions
- **Verbose and debug modes** - `--verbose` and `--debug` flags for troubleshooting
- **JSON output** - `--json` flag for machine-readable output

#### Testing & Compatibility

- **713 passing tests** - Comprehensive unit and integration test coverage
- **Python CLI compatibility** - Load and work with Python CLI models
- **Test fixtures** - Valid and invalid test cases for all validators
- **CI/CD ready** - GitHub Actions workflows included

### Standards Support

- **ArchiMate 3.2** - Layers 1, 2, 4, 5 (motivation, business, application, technology)
- **OpenAPI 3.0** - Layer 6 (API)
- **JSON Schema Draft 7** - Layer 7 (data model) and all schemas
- **OpenTelemetry** - Layer 11 (APM/observability)
- **SQL DDL** - Layer 8 (datastore)

### The 12 Layers

1. **Motivation** - Goals, requirements, stakeholders
2. **Business** - Business processes and services
3. **Security** - Authentication, authorization, threats
4. **Application** - Application services and components
5. **Technology** - Infrastructure and platforms
6. **API** - REST APIs and operations
7. **Data Model** - Entities and relationships
8. **Data Store** - Database schemas
9. **UX** - User interface components (3-tier architecture)
10. **Navigation** - Application routing
11. **APM** - Observability and monitoring
12. **Testing** - Test strategies and cases

### Performance

- **Startup time** - ~150ms (vs ~1.2s for Python CLI)
- **Build time** - Fast TypeScript + esbuild bundling
- **Test execution** - 713 tests in ~137 seconds
- **Package size** - 482.2 KB

### Requirements

- **Node.js 18+** - Required for running the CLI
- **Bun 1.3+** - Optional, used for development and testing

### Installation

```bash
npm install -g @documentation-robotics/cli
dr --version
```

### Documentation

- **README.md** - Installation and usage guide
- **NPM_PUBLISHING_SETUP.md** - npm publishing instructions
- **CONTRIBUTING.md** - Development guide
- **Specification** - Complete 12-layer specification in `../spec/`

### Known Issues

- **Build warnings** - Four non-critical warnings about require/esm conversion in test instrumentation
- **File watching** - May not work in some environments (Bun.watch not available)

### Notes

- This is the first public npm release
- Python CLI compatibility maintained for migration path
- Future releases will be published via GitHub Actions with provenance attestation

---

## Release Information

**Git Tag:** `cli-v0.1.0`
**npm Package:** `@documentation-robotics/cli@0.1.0`
**Specification Version:** v0.7.1
**Release Date:** January 11, 2026
