/**
 * Loads a compiled spec mapping from cli/src/schemas/bundled/mappings/<id>.json
 * (copied there from spec/dist/mappings by `npm run build`).
 */

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIError, ErrorCategory } from '../utils/errors.js';
import type { SpecMapping } from './types.js';

const MAPPING_ID = /^[a-z][a-z0-9-]*$/;

function mappingsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Source (src/mapping) and build (dist/mapping) both sit beside schemas/bundled.
  const candidate = path.join(here, '../schemas/bundled/mappings');
  return existsSync(candidate) ? candidate : path.join(here, '../../src/schemas/bundled/mappings');
}

/** The mappings this CLI carries: id, title and the vocabulary each reads the model into. */
export async function listMappings(): Promise<Array<{ id: string; title: string; target: string }>> {
  const manifest = JSON.parse(await fs.readFile(path.join(mappingsDir(), 'manifest.json'), 'utf-8')) as {
    mappings: Array<{ id: string; title: string; target: string }>;
  };
  return manifest.mappings.map(({ id, title, target }) => ({ id, title, target }));
}

/** The ids of the mappings this CLI carries. */
export async function listMappingIds(): Promise<string[]> {
  return (await listMappings()).map((m) => m.id);
}

/** The compiled mapping with this id, stamped with the spec version it was built against. */
export async function loadMapping(id: string): Promise<SpecMapping> {
  if (!MAPPING_ID.test(id)) {
    throw new CLIError(`Invalid mapping id: ${id}`, ErrorCategory.VALIDATION, ['A mapping id is lowercase letters, digits and hyphens']);
  }
  const file = path.join(mappingsDir(), `${id}.json`);
  let text: string;
  try {
    text = await fs.readFile(file, 'utf-8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new CLIError(`Spec mapping not found: ${id}`, ErrorCategory.NOT_FOUND, [
        'Run `npm run build:spec` at the repo root, then `npm run build` in cli/, to compile and bundle the mappings',
        `Check that spec/mappings/${id}/${id}.mapping.json exists`,
      ]);
    }
    throw error;
  }
  return JSON.parse(text) as SpecMapping;
}
