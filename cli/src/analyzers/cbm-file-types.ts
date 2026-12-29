/**
 * The files codebase-memory-mcp makes nodes from, told by their path alone: what a change has to be
 * to leave the index behind (#2815). Read from its source at 0.13.0: `language.c` (the language table
 * and the JSON files it ignores), `discover.c` (the folders it never walks) and `doc_adr.c` (where it
 * looks for decision records). A later analyzer may read more kinds: add them here.
 *
 * Documentation (Markdown, reStructuredText, AsciiDoc, Typst, BibTeX, PDF, diffs and diagrams) is
 * left out on purpose, though the graph holds some of it, unless it is a decision record: a
 * documentation edit doesn't make the index stale. A script with no extension, which the analyzer
 * knows by its first line, can't be told by its path.
 */

/** Every extension of the analyzer's language table, without the documentation ones. */
const EXTENSIONS = new Set(
  `adb ads agda astro awk bash bb bbappend bbclass bdy beancount bicep bzl c cairo capnp cbl cc ccm cfc cfg cfm
  cjs cl clib clinc clj cljc cljs cls clsp cmake cob comp conf cpp cppm cr cs cshtml csproj css csv cts cu cuh
  cxx d dart dockerfile dpr dts dtsi el elm env erl ets ex exs f03 f08 f90 f95 fc fish fnc fnl frag frm fs fsi
  fsproj fsx fx gd gemspec geom gleam glsl gn gni go gotmpl gql gradle graphql groovy h ha hcl hh hl hlsl hlsli
  hpp hs htm html hxx inc ini int ispc ixx janet java jinja jinja2 jl js json json5 jsonnet jsx j2 just justfile kdl kt
  kts ld lds lean libsonnet liquid lisp ll lpr lsp lua luau m mac mag magma manifest matlab meson mjs mk ml mli
  mlx mojo move mts nasm ncl nix nut nuspec odin overlay pas pck php pine pkb pkl pks pl plb plist plsql pls pm
  po pony pot pp prc prisma properties props proto ps1 psd1 psm1 purs py qml r rake razor rb re res resi resx
  rkt ron rs rtn runsettings s sc scala scm scss sh slang slnx smali smithy sol soql sosl sql ss st star sv svelte
  sw swift targets tcl td templ tesc tese tf tfvars thrift tl tla tmpl tofu toml tpb tpl tps trg trigger ts tsx
  v vb vbproj vert vhd vhdl vim vimrc vue wgsl wit wl wls xaml axaml appxmanifest xcprivacy xml xsd xsl yaml
  yml zig zsh zshenv zshrc zprofile`.split(/\s+/)
);

/** Files the analyzer knows by their whole name. */
const NAMES =
  /^((Dockerfile|Containerfile)([._-].*)?|GNUmakefile|[Mm]akefile|\.?[Jj]ustfile|CMakeLists\.txt|requirements(-dev|-test)?\.txt|meson\.build|meson\.options|meson_options\.txt|go\.mod|(BUILD|WORKSPACE)(\.bazel)?|Kconfig|Kustomization|ssh_config|sshd_config|\.env(\..+)?|\.gitattributes)$/;

/** JSON files the analyzer ignores by name. */
const IGNORED_JSON = new Set(
  `package.json package-lock.json tsconfig.json jsconfig.json composer.json jest.config.json .eslintrc.json
  .prettierrc.json .babelrc.json tslint.json angular.json firebase.json renovate.json lerna.json turbo.json
  .stylelintrc.json pnpm-lock.json deno.json biome.json devcontainer.json .devcontainer.json launch.json
  settings.json extensions.json tasks.json`.split(/\s+/)
);

/** Folders the analyzer never walks (`vendor`, `node_modules` and the rest of VENDOR_EXCLUDE aside). */
const SKIPPED_DIRS = new Set(
  `.git .hg .svn .worktrees .idea .vs .vscode .eclipse .claude .claude-worktrees Antigravity .cache .eggs .env
  .mypy_cache .nox .pytest_cache .ruff_cache .tox htmlcov site-packages .npm .nyc_output .pnpm-store .yarn
  bower_components coverage .next .nuxt .svelte-kit .angular .turbo .parcel-cache .docusaurus .expo obj Pods
  target temp tmp .terraform .serverless bazel-bin bazel-out bazel-testlogs .cargo .stack-work .dart_tool
  zig-cache zig-out .metals .bloop .bsp .ccls-cache .clangd elm-stuff _opam .cpcache .shadow-cljs .vercel
  .netlify .codebase-memory .qdrant_code_embeddings .tmp vendored`.split(/\s+/)
);

/** Decision records, which the graph holds as `ADR` nodes: in a conventional folder, or named as one. */
const DECISION_RECORD =
  /(^|\/)((adrs?|decisions|decision[-_](records|log)|architectur(e|al)[-_]decisions|architecture-decision-records|rfcs)\/.*|adr[-_ ]?\d+[^/]*)\.(md|mdx|rst)$/i;

/** Whether the analyzer makes nodes from the file at `posix` (relative to the codebase root, forward slashes). */
export function cbmReadsFile(posix: string): boolean {
  const folders = posix.split("/");
  const name = folders.pop()!;
  if (folders.some((folder) => SKIPPED_DIRS.has(folder))) return false;
  if (DECISION_RECORD.test(posix)) return true;
  if (IGNORED_JSON.has(name) || /\.(drawio|excalidraw)\.(svg|json)$/i.test(name)) return false;
  // `Dockerfile-notes.md` is notes about one, and the analyzer reads it as Markdown.
  if (NAMES.test(name)) return !/\.(dockerignore|md|mdx|rst|adoc|asciidoc|typ)$/i.test(name);
  const dot = name.lastIndexOf(".");
  return dot >= 0 && EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
