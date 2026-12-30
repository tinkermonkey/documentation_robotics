/** relationship_add refusing an id written from a test case's title names the closest element (#2774). */
import { describe, expect, it } from "bun:test";
import { closestByWords } from "../../../src/core/relationship-staging.js";

const sketch = (id: string, ...texts: string[]) => ({ id: `testing.testcasesketch.${id}`, texts });
const ALL = [
  sketch("plan-lists-every-card-when-the-range-s-changed-lines-could-n", "plan lists every card when the range's changed lines could not be read", "plan > lists every card when the range's changed lines could not be read"),
  sketch("plan-lists-every-card", "plan lists every card", "plan > lists every card"),
  sketch("plan-counts-what-it-left-out", "plan counts what it left out"),
  { id: "application.applicationfunction.lists-every-card-when-the-range-s-lines", texts: ["lists every card when the range's changed lines could not be read"] },
];

describe("closestByWords", () => {
  it("names the sketch whose title holds the words written, though its id is cut and starts with its suite", () => {
    expect(closestByWords("testing.testcasesketch.lists every card when the range's changed lines could not be read", ALL)).toEqual([ALL[0].id]);
  });

  it("prefers the title with the fewest other words", () => {
    expect(closestByWords("testing.testcasesketch.lists every card", ALL)).toEqual([ALL[1].id]);
  });

  it("guesses nothing from one or two words, or when no title holds most of them", () => {
    expect(closestByWords("testing.testcasesketch.every card", ALL)).toEqual([]);
    expect(closestByWords("testing.testcasesketch.stages nothing for an empty range", ALL)).toEqual([]);
  });
});
