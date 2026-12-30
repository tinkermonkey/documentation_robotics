/**
 * A reader in its own process, for the #2869 test: reads one file over and over until the stop file
 * appears, and prints how many reads saw one of the two whole contents and how many saw anything
 * else, with the first such text.
 *
 * Usage: bun file-reader.ts <file> <stopFile> <wholeA> <wholeB>   (the last two: files holding them)
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

const [file, stopFile, wholeA, wholeB] = process.argv.slice(2);
const whole = new Set([readFileSync(wholeA, "utf-8"), readFileSync(wholeB, "utf-8")]);
let seen = 0;
let other = 0;
let example: string | undefined;
console.log("ready");
while (!existsSync(stopFile)) {
  const text = await readFile(file, "utf-8");
  if (whole.has(text)) seen++;
  else {
    other++;
    example ??= `${text.length} characters, ending ${JSON.stringify(text.slice(-60))}`;
  }
}
console.log(JSON.stringify({ seen, other, example }));
