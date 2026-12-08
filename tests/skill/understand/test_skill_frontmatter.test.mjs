import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');
const skillsDir = resolve(repoRoot, 'understand-anything-plugin/skills');

function readFrontmatter(file) {
  const lines = readFileSync(file, 'utf-8').split(/\r?\n/);
  if (lines[0] !== '---') return null;

  const end = lines.indexOf('---', 1);
  if (end === -1) return null;

  const fields = {};
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    const match = line.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (!match) continue;
    fields[match[1]] = {
      raw: match[2].trim(),
      startsBlockSequence: /^\s*-(\s|$)/.test(lines[i + 1] ?? ''),
    };
  }
  return fields;
}

function skillFiles() {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(skillsDir, entry.name, 'SKILL.md'))
    .filter((file) => existsSync(file));
}

// GitHub Copilot rejects a skill whose `argument-hint` is not a string, which
// silently drops the whole skill from `copilot skill list` (see issue #796).
function expectYamlString(relPath, field) {
  expect(field, `${relPath}: argument-hint is missing`).toBeDefined();
  expect(field.startsBlockSequence, `${relPath}: argument-hint must not be a block sequence`).toBe(false);
  expect(field.raw.startsWith('['), `${relPath}: argument-hint must not be a flow sequence`).toBe(false);
  expect(field.raw.startsWith('{'), `${relPath}: argument-hint must not be a mapping`).toBe(false);
  expect(field.raw, `${relPath}: argument-hint must be a non-empty string`).not.toBe('');
}

describe('skill frontmatter argument-hint', () => {
  it('declares argument-hint as a YAML string wherever one is present', () => {
    for (const file of skillFiles()) {
      const relPath = file.slice(repoRoot.length + 1);
      const frontmatter = readFrontmatter(file);
      expect(frontmatter, `${relPath}: missing YAML frontmatter`).not.toBeNull();

      if (frontmatter['argument-hint']) {
        expectYamlString(relPath, frontmatter['argument-hint']);
      }
    }
  });

  it('keeps the /understand options as one plain string', () => {
    const file = join(skillsDir, 'understand', 'SKILL.md');
    const relPath = file.slice(repoRoot.length + 1);
    const hint = readFrontmatter(file)['argument-hint'];

    expectYamlString(relPath, hint);
    expect(hint.raw).toBe(
      '"[path] [--full|--auto-update|--no-auto-update|--review|--language <lang>|--exclude <patterns>]"',
    );
  });
});
