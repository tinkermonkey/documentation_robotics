import { describe, expect, it } from "bun:test";

// Temporary: shows that a failing unit test turns CI red. Reverted in the next commit.
describe("red case proof", () => {
  it("fails on purpose", () => {
    expect(1).toBe(2);
  });
});
