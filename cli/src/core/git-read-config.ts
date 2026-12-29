/**
 * The git settings pinned on every call whose output DR parses, so what a developer set for their own reading of
 * git changes nothing DR reads (#2777): `spawnSync("git", [...GIT_READ_CONFIG, "log", ...])`. Each is git's own
 * default, except `core.quotePath`, which DR reads paths with off, and `diff.renameLimit`, raised to the limit
 * git gives a merge.
 *
 * Only settings that change how git prints an answer belong here. One that changes what git counts as changed or
 * ignored (`core.autocrlf`, `core.fileMode`, `core.excludesFile`) is the developer's, and pinning it would read
 * another working tree than theirs. Flags no setting can stand in for (`--no-color`, `--no-ext-diff`,
 * `--no-textconv`) go on the call that needs them: a `log` or `diff` that reads or searches patches (`-p`, `-U`,
 * `-G`, `-S`) always takes `--no-textconv`, since a textconv driver's name is the developer's to choose.
 *
 * `cli/src/core/drift-rule.ts` imports nothing: the readers that run its calls pass these. The CI model check
 * imports this file as it is, so it imports nothing either.
 */
export const GIT_READ_CONFIG: readonly string[] = [
  "core.quotePath=false",
  "i18n.logOutputEncoding=utf-8",
  // A signature check printed before the hash `--format=%H` is read for.
  "log.showSignature=false",
  // A log of one path following its renames, and a root commit shown with no files.
  "log.follow=false",
  "log.showRoot=true",
  // Patch headers, and which paths and hunks a diff names.
  "diff.noprefix=false",
  "diff.mnemonicPrefix=false",
  "diff.srcPrefix=a/",
  "diff.dstPrefix=b/",
  "diff.relative=false",
  "diff.renames=true",
  "diff.renameLimit=7000",
  "diff.algorithm=myers",
  "diff.indentHeuristic=true",
  "diff.interHunkContext=0",
  // An order file that isn't there stops every diff; an empty one orders nothing.
  "diff.orderFile=/dev/null",
  // `status` leaving untracked files out, listing a rename as a delete and an add, or naming the branch first.
  "status.showUntrackedFiles=normal",
  "status.renames=true",
  "status.branch=false",
].flatMap((setting) => ["-c", setting]);
