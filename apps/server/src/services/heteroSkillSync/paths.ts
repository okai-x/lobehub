import { createHash } from 'node:crypto';
import path from 'node:path';

import type { SkillManifest } from '@lobechat/types';
import { isRecord } from '@lobechat/utils/object';
import matter from 'gray-matter';

import { safeMatterOptions } from '@/server/utils/safeMatterOptions';

import type { DeviceSkill, DeviceSkillFile, DeviceSkillManifest } from './types';

export const SKILLS_RELATIVE_DIR = '.claude/skills';
export const STAGING_DIR_PREFIX = '.lobehub-staging-';
export const MANIFEST_FILE_NAME = '.lobehub-skills.json';

const SKILL_DIR_NAME_PATTERN = /^[a-z0-9._-]+$/;
const RESERVED_DIR_NAMES = new Set(['.', '..', '.lobehub-staging', MANIFEST_FILE_NAME]);
const FRONTMATTER_BLOCK_PATTERN = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Derive a device-safe directory name under `<workingDir>/.claude/skills/`
 * from a skill identifier. Restricts to `[a-z0-9._-]` and rejects `.`, `..`,
 * empty values, path separators, NUL bytes, and reserved control entries.
 */
export const skillDirectoryName = (identifier: string): string | null => {
  if (
    !identifier ||
    identifier.includes('\0') ||
    identifier.includes('/') ||
    identifier.includes('\\')
  ) {
    return null;
  }

  const candidate = identifier.replace(/^(user-skills|agent-skills):/i, '$1-').toLowerCase();
  if (
    !candidate ||
    RESERVED_DIR_NAMES.has(candidate) ||
    candidate.startsWith(STAGING_DIR_PREFIX) ||
    !SKILL_DIR_NAME_PATTERN.test(candidate)
  ) {
    return null;
  }

  return candidate;
};

/**
 * Validate and normalize a resource path relative to a skill directory.
 * Rejects absolute paths, Windows drive letters, backslashes, NUL bytes,
 * `..` segments, and anything escaping the skill directory.
 */
export const relativeSkillFilePath = (rawPath: string): string | null => {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) return null;
  if (rawPath.startsWith('/') || /^[a-zA-Z]:/.test(rawPath)) return null;

  const segments = rawPath.split('/');
  if (segments.some((segment) => segment === '..')) return null;

  const normalized = path.posix.normalize(rawPath);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.posix.isAbsolute(normalized)
  ) {
    return null;
  }

  const resolved = path.posix.resolve('/skill-root', normalized);
  if (!resolved.startsWith('/skill-root/')) return null;

  return normalized;
};

/**
 * True when `candidate` resolves strictly inside `root` (POSIX paths).
 */
export const isPathStrictlyInside = (root: string, candidate: string): boolean => {
  if (!root || !candidate || root.includes('\0') || candidate.includes('\0')) return false;
  const resolvedRoot = path.posix.resolve(root);
  const resolvedCandidate = path.posix.resolve(candidate);
  const prefix = resolvedRoot.endsWith('/') ? resolvedRoot : `${resolvedRoot}/`;
  return resolvedCandidate.startsWith(prefix);
};

/**
 * POSIX single-quote escaping for shell commands.
 */
export const shellQuote = (value: string): string => {
  if (value.includes('\0')) {
    throw new Error('Shell argument must not contain NUL bytes');
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
};

export const digestSkillFiles = (files: readonly DeviceSkillFile[]): string => {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => compareStrings(a.path, b.path));
  for (const file of sorted) {
    hash
      .update(file.path)
      .update('\0')
      .update(file.encoding)
      .update('\0')
      .update(file.content)
      .update('\0');
  }
  return hash.digest('hex');
};

export const digestSkillSet = (skills: readonly Pick<DeviceSkill, 'digest' | 'name'>[]): string => {
  const hash = createHash('sha256');
  const sorted = [...skills].sort((a, b) => compareStrings(a.name, b.name));
  for (const skill of sorted) {
    hash.update(skill.name).update('\0').update(skill.digest).update('\0');
  }
  return hash.digest('hex');
};

const stripUndefinedValues = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.filter((item) => item !== undefined).map(stripUndefinedValues);
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = stripUndefinedValues(v);
    }
    return out;
  }
  return value;
};

/**
 * Compose a `SKILL.md` file with YAML frontmatter for Claude Code.
 * Merges structured manifest metadata with any existing frontmatter in `content`
 * so `SKILL.md` always carries a single valid frontmatter block.
 */
export const renderSkillMarkdown = (params: {
  content: string;
  description: string;
  manifest?: SkillManifest | null;
  name: string;
}): string => {
  const trimmed = params.content.trimStart();
  let body = params.content;
  let existingData: Record<string, unknown> = {};

  if (FRONTMATTER_BLOCK_PATTERN.test(trimmed)) {
    try {
      const parsed = matter(trimmed, safeMatterOptions);
      if (isRecord(parsed.data)) {
        existingData = parsed.data;
        body = parsed.content.trimStart();
      }
    } catch {
      // Treat malformed frontmatter block as plain body text.
    }
  }

  const mergedFrontmatter = stripUndefinedValues({
    ...existingData,
    ...(isRecord(params.manifest) ? params.manifest : {}),
    description: params.manifest?.description || params.description || existingData.description,
    name: params.manifest?.name || params.name || existingData.name,
  }) as Record<string, unknown>;

  return matter.stringify(body, mergedFrontmatter, safeMatterOptions);
};

/**
 * Parse `.lobehub-skills.json` from the device, rejecting malformed payloads
 * and discarding any skill keys that fail {@link skillDirectoryName}.
 */
export const parseDeviceSkillManifest = (raw: string): DeviceSkillManifest | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) return null;
  if (typeof parsed.agentId !== 'string' || typeof parsed.digest !== 'string') return null;
  if (!isRecord(parsed.skills)) return null;

  const skills: Record<string, string> = {};
  for (const [name, digest] of Object.entries(parsed.skills)) {
    if (typeof digest !== 'string') continue;
    if (skillDirectoryName(name) !== name) continue;
    skills[name] = digest;
  }

  return {
    agentId: parsed.agentId,
    digest: parsed.digest,
    skills,
  };
};
