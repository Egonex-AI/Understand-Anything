import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const installSh = join(repoRoot, 'install.sh');
const expectedSkills = readdirSync(
  join(repoRoot, 'understand-anything-plugin', 'skills'),
  { withFileTypes: true },
)
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const hasBash =
  process.platform !== 'win32' &&
  spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeRemoteRepo() {
  const remote = makeTempDir('ua-install-remote-');
  execFileSync('git', ['init', '-q'], { cwd: remote });
  const skillsRoot = join(remote, 'understand-anything-plugin', 'skills');
  for (const skill of expectedSkills) {
    const dir = join(skillsRoot, skill);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${skill}\ndescription: test\n---\n`,
    );
  }
  execFileSync('git', ['add', '-A'], { cwd: remote });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-qm',
      'init',
    ],
    { cwd: remote },
  );
  return remote;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === 'win32' || !hasBash)(
  'install.sh antigravity',
  () => {
    it('links each skill one level deep under ~/.gemini/config/skills and uninstalls cleanly', () => {
      const home = makeTempDir('ua-install-home-');
      const remote = makeFakeRemoteRepo();
      const uaDir = join(home, '.understand-anything', 'repo');

      // Pre-create an unrelated user skill to verify uninstall never touches it.
      const customSkill = join(home, '.gemini', 'config', 'skills', 'my-custom-skill');
      mkdirSync(customSkill, { recursive: true });
      writeFileSync(join(customSkill, 'SKILL.md'), '---\nname: my-custom-skill\n---\n');

      const env = {
        ...process.env,
        HOME: home,
        UA_REPO_URL: remote,
        UA_DIR: uaDir,
      };

      const installRes = spawnSync('bash', [installSh, 'antigravity'], {
        env,
        encoding: 'utf8',
      });
      expect(installRes.status, installRes.stderr).toBe(0);
      expect(installRes.stdout).toContain('agy plugin install');

      const skillsTarget = join(home, '.gemini', 'config', 'skills');
      expect(existsSync(join(skillsTarget, 'understand-anything'))).toBe(false);

      for (const skill of expectedSkills) {
        const linkPath = join(skillsTarget, skill);
        expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(linkPath, 'SKILL.md'), 'utf8')).toContain(
          `name: ${skill}`,
        );
      }

      const pluginLink = join(home, '.understand-anything-plugin');
      expect(lstatSync(pluginLink).isSymbolicLink()).toBe(true);

      const uninstallRes = spawnSync(
        'bash',
        [installSh, '--uninstall', 'antigravity'],
        { env, encoding: 'utf8' },
      );
      expect(uninstallRes.status, uninstallRes.stderr).toBe(0);

      for (const skill of expectedSkills) {
        expect(existsSync(join(skillsTarget, skill))).toBe(false);
      }
      expect(existsSync(pluginLink)).toBe(false);
      expect(existsSync(join(customSkill, 'SKILL.md'))).toBe(true);
    });

    it('removes a dangling legacy folder symlink without touching real user directories or foreign symlinks', () => {
      const home = makeTempDir('ua-install-legacy-');
      const remote = makeFakeRemoteRepo();
      const uaDir = join(home, '.understand-anything', 'repo');
      const env = {
        ...process.env,
        HOME: home,
        UA_REPO_URL: remote,
        UA_DIR: uaDir,
      };

      // Case 1: genuinely dangling legacy symlink (target is never created by clone) is removed.
      const legacyDir = join(home, '.gemini', 'antigravity', 'skills');
      mkdirSync(legacyDir, { recursive: true });
      const legacyLink = join(legacyDir, 'understand-anything');
      symlinkSync(
        join(home, 'nonexistent-old-checkout', 'understand-anything-plugin', 'skills'),
        legacyLink,
      );

      const firstRun = spawnSync('bash', [installSh, 'antigravity'], {
        env,
        encoding: 'utf8',
      });
      expect(firstRun.status, firstRun.stderr).toBe(0);
      expect(() => lstatSync(legacyLink)).toThrow();

      // Case 2: a real directory at the legacy path must never be deleted.
      mkdirSync(legacyLink, { recursive: true });
      writeFileSync(join(legacyLink, 'keep.txt'), 'user data');

      const secondRun = spawnSync('bash', [installSh, 'antigravity'], {
        env,
        encoding: 'utf8',
      });
      expect(secondRun.status, secondRun.stderr).toBe(0);
      expect(readFileSync(join(legacyLink, 'keep.txt'), 'utf8')).toBe('user data');

      // Case 3: a foreign symlink at the legacy path must never be deleted.
      rmSync(legacyLink, { recursive: true, force: true });
      const foreignDir = makeTempDir('ua-foreign-legacy-');
      writeFileSync(join(foreignDir, 'foreign.txt'), 'foreign data');
      symlinkSync(foreignDir, legacyLink);

      const thirdRun = spawnSync('bash', [installSh, 'antigravity'], {
        env,
        encoding: 'utf8',
      });
      expect(thirdRun.status, thirdRun.stderr).toBe(0);
      expect(lstatSync(legacyLink).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(legacyLink, 'foreign.txt'), 'utf8')).toBe('foreign data');
    });

    it('migrates legacy Antigravity folder installs during --update', () => {
      const home = makeTempDir('ua-install-migrate-');
      const remote = makeFakeRemoteRepo();
      const uaDir = join(home, '.understand-anything', 'repo');
      execFileSync('git', ['clone', '-q', remote, uaDir]);

      const legacyDir = join(home, '.gemini', 'antigravity', 'skills');
      mkdirSync(legacyDir, { recursive: true });
      const legacyLink = join(legacyDir, 'understand-anything');
      symlinkSync(join(uaDir, 'understand-anything-plugin', 'skills'), legacyLink);

      const env = {
        ...process.env,
        HOME: home,
        UA_REPO_URL: remote,
        UA_DIR: uaDir,
      };

      const updateRes = spawnSync('bash', [installSh, '--update'], {
        env,
        encoding: 'utf8',
      });
      expect(updateRes.status, updateRes.stderr).toBe(0);
      expect(() => lstatSync(legacyLink)).toThrow();
      const skillsTarget = join(home, '.gemini', 'config', 'skills');
      for (const skill of expectedSkills) {
        const linkPath = join(skillsTarget, skill);
        expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(linkPath, 'SKILL.md'), 'utf8')).toContain(
          `name: ${skill}`,
        );
      }
    });

    it('uninstalls cleanly when only a legacy Antigravity link exists alongside other skills', () => {
      const home = makeTempDir('ua-install-legacy-uninstall-');
      const remote = makeFakeRemoteRepo();
      const uaDir = join(home, '.understand-anything', 'repo');
      execFileSync('git', ['clone', '-q', remote, uaDir]);

      // ~/.gemini/config/skills exists for another skill, but has no UA links yet.
      const customSkill = join(home, '.gemini', 'config', 'skills', 'my-custom-skill');
      mkdirSync(customSkill, { recursive: true });
      writeFileSync(join(customSkill, 'SKILL.md'), '---\nname: my-custom-skill\n---\n');

      // Only the legacy folder link and ~/.understand-anything-plugin exist.
      const legacyDir = join(home, '.gemini', 'antigravity', 'skills');
      mkdirSync(legacyDir, { recursive: true });
      const legacyLink = join(legacyDir, 'understand-anything');
      symlinkSync(join(uaDir, 'understand-anything-plugin', 'skills'), legacyLink);
      const pluginLink = join(home, '.understand-anything-plugin');
      symlinkSync(join(uaDir, 'understand-anything-plugin'), pluginLink);

      const env = {
        ...process.env,
        HOME: home,
        UA_REPO_URL: remote,
        UA_DIR: uaDir,
      };

      const uninstallRes = spawnSync(
        'bash',
        [installSh, '--uninstall', 'antigravity'],
        { env, encoding: 'utf8' },
      );
      expect(uninstallRes.status, uninstallRes.stderr).toBe(0);
      expect(() => lstatSync(legacyLink)).toThrow();
      expect(() => lstatSync(pluginLink)).toThrow();
      expect(existsSync(join(customSkill, 'SKILL.md'))).toBe(true);
    });
  },
);
