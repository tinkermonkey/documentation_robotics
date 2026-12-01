/**
 * The guard for #1565: a verify output carries an `interpret` block (verify-interpret.ts) that says who
 * judges, where the evidence came from and how to start. Every test of a verify output calls this, so
 * a new verify output (or a form that drops the block) fails here.
 */
import { expect } from "bun:test";

export function expectInterpretBlock(output: any, label = "verify output"): void {
  const block = output?.interpret;
  expect(block, `${label} has no interpret block`).toBeDefined();
  expect(typeof block.rule, `${label}: interpret.rule`).toBe("string");
  // The founding rule, in the block: the agent judges, the tool lists evidence.
  expect(block.rule, `${label}: interpret.rule names who judges`).toMatch(/^You judge/);
  expect(Array.isArray(block.evidence), `${label}: interpret.evidence`).toBe(true);
  expect(block.evidence.length, `${label}: interpret.evidence is not empty`).toBeGreaterThan(0);
  for (const item of block.evidence) {
    expect(item.what, `${label}: an evidence item says what it is`).toBeTruthy();
    expect(item.from, `${label}: an evidence item says where it came from`).toBeTruthy();
  }
  expect(Array.isArray(block.start), `${label}: interpret.start`).toBe(true);
  expect(block.start.length, `${label}: interpret.start says how to begin`).toBeGreaterThan(0);
}
