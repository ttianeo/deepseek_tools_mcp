// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { CacheHint } from '@modelcontextprotocol/server';
import type { SkillCatalog, SkillWarning } from '@modelcontextprotocol/server/ext/skills';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Directory containing the bundled DeepSeek tool skills.
 * Resolves reliably from both `src/` (Vitest) and `dist/` (npm/Docker).
 */
export const BUILTIN_SKILLS_DIR = path.resolve(MODULE_DIR, '..', 'skills');

/**
 * Sorted names of the built-in DeepSeek tool skills shipped with this server.
 */
export const EXPECTED_BUILTIN_SKILL_NAMES = [
  'deepseek-audio-workflow',
  'deepseek-document-ocr',
  'deepseek-inference-routing',
  'deepseek-web-research',
] as const;

export type BuiltinSkillName = (typeof EXPECTED_BUILTIN_SKILL_NAMES)[number];

export interface LoadBuiltinSkillsOptions {
  dir?: string;
  strict?: boolean;
  cacheHint?: CacheHint;
  onWarning?: (warning: SkillWarning) => void;
}

/**
 * Load the bundled DeepSeek tool skills into a shared SEP-2640 SkillCatalog.
 * Omits `prefix` so each skill folder `deepseek-*` is exposed at the clean URI
 * `skill://<name>/SKILL.md` without redundant `deepseek/deepseek-...` nesting.
 */
export async function loadBuiltinSkills(
  options: LoadBuiltinSkillsOptions = {},
): Promise<SkillCatalog> {
  const dir = options.dir ?? BUILTIN_SKILLS_DIR;
  return loadSkills(dir, {
    strict: options.strict ?? true,
    ...(options.cacheHint !== undefined ? { cacheHint: options.cacheHint } : {}),
    ...(options.onWarning !== undefined ? { onWarning: options.onWarning } : {}),
  });
}
