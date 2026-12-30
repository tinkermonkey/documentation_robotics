/**
 * The calls a pytest test makes through an import of its own (#2790): the shapes the code graph holds no CALLS edge for, read
 * from the test's text and added to the extraction's edges.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectExtraction } from "../../../src/analyzers/cards/extract.js";
import { pythonCodeOnly } from "../../../src/analyzers/cards/py-test-calls.js";
import type { CardGraph } from "../../../src/analyzers/cards/types.js";
import { CONFIG, P, fakeGraph, type FakeNode } from "../../helpers/fake-cbm-graph.js";

const TEST_FILE = "app/tests/test_docker.py";
const TEST_TEXT = `from tools import search
from json import dumps


def test_local_module_import():
    """d.restart_policy("in a docstring") is no call."""
    from tools import docker as d

    assert d.container_logs("n") == "n"  # d.restart_policy("in a comment")


async def test_same_name_as_server():
    assert await search.run_search("q") == "q"


async def test_from_import_of_a_submodule():
    from data.tools import udm

    await udm.get_events()


def test_relative_and_parenthesized():
    from ..tools.docker import (
        list_containers as ls,
    )

    ls("h")


def test_fixture_of_the_same_name(search):
    search.format_hit("q")


def test_stdlib_name():
    dumps({})


def test_method_of_a_class():
    from tools.docker import Client

    Client.connect()


def test_names_it_binds_itself():
    from tools.docker import Client, container_logs, list_containers, restart_policy
    from data.tools import udm

    Client, unused = make()
    Client.connect()

    def container_logs():
        return 1

    def inner(list_containers):
        list_containers()

    with ctx() as (a, restart_policy):
        restart_policy()
    for b, udm in pairs:
        udm.get_events()
    container_logs()
    print(
        "x",
        sep=udm,
    )


def test_a_library_with_a_project_folder_name():
    from mcp.server import Server

    Server()


def test_a_replaced_function():
    from tools import docker

    with patch.object(docker, "container_logs"):
        docker.container_logs("n")


@patch("tools.docker.restart_policy")
def test_a_replaced_function_by_decorator(mocked):
    from tools import docker

    docker.restart_policy("n")


@patch(
    "app.tools.docker.restart_policy"
)
def test_replaced_over_several_lines(mocked, monkeypatch):
    from tools import docker

    docker.restart_policy("n")
    monkeypatch.setattr(
        docker,
        "container_logs",
        fake,
    )
    docker.container_logs("n")


def test_names_that_only_look_bound_or_replaced(monkeypatch, seen):
    from tools import docker

    monkeypatch.setattr(docker.subprocess, "list_containers", fake)
    dispatch("restart_policy")
    make(
        docker=1,
    )
    seen[docker] = 1
    if docker: x = 1
    docker.list_containers()
    docker.restart_policy()
`;

const FILES: Record<string, string> = {
  [TEST_FILE]: TEST_TEXT,
  "app/tools/docker.py": "",
  "app/tools/search.py": "",
  "other/tools/search.py": "",
  "app/server.py": "",
  "data/tools/udm.py": "",
  // A file of this project that happens to have a standard library module's name, away from the test.
  "scripts/json.py": "",
  // A package's own `mcp` module, which `from mcp.server` (a library) does not name.
  "pkg/__init__.py": "",
  "pkg/mcp/server.py": "",
};

const node = (label: string, file: string, name: string, start = 1, end = 2): FakeNode => ({
  label,
  name,
  qualified_name: `${P}.${file.replace(/\.py$/, "").replace(/\//g, ".")}.${name}`,
  file_path: file,
  start_line: start,
  end_line: end,
});

const lineOf = (text: string) => TEST_TEXT.split("\n").findIndex((l) => l.includes(text)) + 1;
const test = (name: string) => {
  const lines = TEST_TEXT.split("\n");
  const start = lines.findIndex((l) => l.includes(`def ${name}(`)) + 1;
  let end = start;
  while (end < lines.length && !/^((async )?def |@)/.test(lines[end])) end++;
  return node("Function", TEST_FILE, name, start, end);
};

const NODES: FakeNode[] = [
  ...["test_local_module_import", "test_same_name_as_server", "test_from_import_of_a_submodule", "test_relative_and_parenthesized", "test_fixture_of_the_same_name", "test_stdlib_name", "test_method_of_a_class", "test_names_it_binds_itself", "test_a_library_with_a_project_folder_name", "test_a_replaced_function", "test_a_replaced_function_by_decorator", "test_replaced_over_several_lines", "test_names_that_only_look_bound_or_replaced"].map(test),
  node("Function", "app/tools/docker.py", "container_logs"),
  node("Function", "app/tools/docker.py", "restart_policy"),
  node("Function", "app/tools/docker.py", "list_containers"),
  node("Class", "app/tools/docker.py", "Client"),
  node("Function", "app/tools/search.py", "run_search"),
  node("Function", "app/tools/search.py", "format_hit"),
  node("Function", "other/tools/search.py", "run_search"),
  node("Function", "app/server.py", "run_search"),
  node("Function", "data/tools/udm.py", "get_events"),
  node("Function", "scripts/json.py", "dumps"),
  node("Class", "pkg/mcp/server.py", "Server"),
];

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dr-py-calls-"));
  for (const [file, text] of Object.entries(FILES)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }
});
afterAll(() => rm(root, { recursive: true, force: true }));

const graph = (edges: Array<{ type: string; from: string; to: string }> = []): CardGraph => {
  const base = fakeGraph({ nodes: NODES, edges });
  return { ...base, rows: async (cypher) => (cypher === "MATCH (f:File) RETURN f.file_path" ? Object.keys(FILES).map((f) => [f]) : base.rows(cypher)) };
};

const calls = async (g: CardGraph) =>
  (await collectExtraction(g, CONFIG, "cbm", { sourceRoot: root })).edges
    .filter((e) => e.type === "CALLS" && e.from.file === TEST_FILE)
    .map((e) => `${e.from.name} -> ${e.to.file}#${e.to.name}`)
    .sort();

describe("pytest calls through an import", () => {
  it("adds a CALLS edge for each call an import binds to one top-level function or class of the project", async () => {
    expect(await calls(graph())).toEqual([
      "test_from_import_of_a_submodule -> data/tools/udm.py#get_events",
      "test_local_module_import -> app/tools/docker.py#container_logs",
      "test_names_that_only_look_bound_or_replaced -> app/tools/docker.py#list_containers",
      "test_names_that_only_look_bound_or_replaced -> app/tools/docker.py#restart_policy",
      "test_relative_and_parenthesized -> app/tools/docker.py#list_containers",
      "test_same_name_as_server -> app/tools/search.py#run_search",
    ]);
  });

  it("gives the call's line, and no second edge for one the graph already has", async () => {
    const run = NODES.find((n) => n.name === "test_local_module_import")!;
    const target = NODES.find((n) => n.name === "container_logs")!;
    const bare = await collectExtraction(graph(), CONFIG, "cbm", { sourceRoot: root });
    expect(bare.edges.find((e) => e.from.name === run.name)).toMatchObject({ imported: true, line: lineOf('d.container_logs("n")') });
    const held = await collectExtraction(graph([{ type: "CALLS", from: run.qualified_name, to: target.qualified_name }]), CONFIG, "cbm", { sourceRoot: root });
    expect(held.edges.filter((e) => e.from.name === run.name)).toHaveLength(1);
  });

  it("reads no call from a comment or a string", () => {
    expect(pythonCodeOnly(`a = "x.f()"  # y.g()\n'''\nz.h()\n'''\nk()`).replace(/[ \t]+/g, " ")).toBe("a = \n \n \n \nk()");
  });
});
