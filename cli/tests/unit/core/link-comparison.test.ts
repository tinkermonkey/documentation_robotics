/** The three-way comparison of links (#2866): what one side found and leaves, against what the other has. */

import { describe, expect, it } from "bun:test";
import { compareLink, type LinkState } from "../../../src/core/link-comparison.js";

const [none, old, mine, theirs]: LinkState[] = [null, { properties: { note: "old" } }, { properties: { note: "mine" } }, { properties: { note: "theirs" } }];
const clash = "clash";

describe("compareLink", () => {
  it.each([
    ["one side did nothing", undefined, theirs, theirs],
    ["one left it as it found it, and the other changed it", { found: [old], leaves: old }, theirs, theirs],
    ["one left it as it found it, and the other removed it", { found: [old], leaves: old }, none, none],
    ["one changed it, and the other did nothing", { found: [old], leaves: mine }, old, mine],
    ["one removed it, and the other did nothing", { found: [old], leaves: none }, old, none],
    ["one made it, and the other did nothing", { found: [none], leaves: mine }, none, mine],
    ["both did the same", { found: [old], leaves: mine }, mine, mine],
    ["both removed it", { found: [old], leaves: none }, none, none],
    ["both made it: the other's stays", { found: [none], leaves: mine }, theirs, theirs],
    ["one changed it again after the other's change", { found: [old, theirs], leaves: mine }, theirs, mine],
    ["one put the first back after the other's change", { found: [old, theirs], leaves: old }, theirs, old],
    ["both changed it", { found: [old], leaves: mine }, theirs, clash],
    ["one changed it, and the other removed it", { found: [old], leaves: mine }, none, clash],
    ["one removed it, and the other changed it", { found: [old], leaves: none }, theirs, clash],
  ] as const)("%s", (_, edit, now, wanted) => {
    const outcome = compareLink(edit && { found: [...edit.found], leaves: edit.leaves }, now);
    expect(outcome.clash ? clash : outcome.state).toEqual(wanted);
  });

  it("reads no properties and empty ones as the same", () => {
    expect(compareLink({ found: [{}], leaves: null }, { properties: {} })).toEqual({ state: null });
  });
});
