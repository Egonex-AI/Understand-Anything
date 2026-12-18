import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const skillsPath = join('understand-anything-plugin', 'skills');
const powershellArgs = ['-NoLogo', '-NoProfile', '-NonInteractive'];
const hasPowerShell = spawnSync('pwsh', [...powershellArgs, '-Command', 'exit'], {
  encoding: 'utf8',
}).status === 0;
const installers = [
  {
    name: 'Bash',
    command: 'bash',
    args: [join(repoRoot, 'install.sh')],
    uninstall: '--uninstall',
    skip: process.platform === 'win32',
    createsLinks: true,
  },
  {
    name: 'PowerShell',
    command: 'pwsh',
    args: [...powershellArgs, '-File', join(repoRoot, 'install.ps1')],
    uninstall: '-Uninstall',
    skip: !hasPowerShell || process.platform === 'win32',
    createsLinks: false, // The PowerShell installer creates Windows junctions.
  },
];

for (const installer of installers) {
  describe.skipIf(installer.skip)(`omp skill links via ${installer.name}`, { timeout: 15_000 }, () => {
    let fixture;
    let home;
    let target;
    let checkout;
    let source;
    let userSource;
    let env;

    function run(command, args, commandEnv = env) {
      const result = spawnSync(command, args, { cwd: fixture, env: commandEnv, encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }

    function runInstaller(...args) {
      run(installer.command, [...installer.args, ...args]);
    }

    function seedUserLink(name, destination) {
      symlinkSync(destination, join(target, name), 'dir');
    }

    beforeEach(() => {
      fixture = mkdtempSync(join(tmpdir(), 'ua-omp-'));
      home = join(fixture, 'user home ü');
      source = join(fixture, 'source repo');
      checkout = join(fixture, 'installer checkout ü');
      target = join(home, '.omp', 'agent', 'skills');
      userSource = join(fixture, 'custom project', skillsPath, 'understand');
      env = { ...process.env, HOME: home, UA_REPO_URL: source, UA_DIR: checkout };

      mkdirSync(target, { recursive: true });
      mkdirSync(userSource, { recursive: true });
      writeFileSync(join(userSource, 'SKILL.md'), 'Custom skill');
      for (const name of ['understand', 'understand-chat', 'understand-diff', 'understand-domain', 'understand-explain']) {
        const path = join(source, skillsPath, name);
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'SKILL.md'), `Bundled ${name}`);
      }
      run('git', ['init', '-q', '-b', 'main', source]);
      run('git', ['-C', source, 'add', '.']);
      run('git', ['-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
        'commit', '-qm', 'Seed bundled skills']);
    });

    afterEach(() => {
      if (fixture) rmSync(fixture, { recursive: true, force: true });
    });

    it('preserves custom entries on install and reinstall', () => {
      const userFile = join(target, 'understand-chat');
      const userDirectory = join(target, 'understand-domain');
      const danglingTarget = join(fixture, 'missing custom skill');
      writeFileSync(userFile, 'Custom file');
      mkdirSync(userDirectory);
      writeFileSync(join(userDirectory, 'SKILL.md'), 'Custom directory');
      seedUserLink('understand', userSource);
      seedUserLink('understand-diff', danglingTarget);

      for (let attempt = 0; attempt < 2; attempt++) {
        runInstaller('omp');
        expect(readlinkSync(join(target, 'understand'))).toBe(userSource);
        expect(readlinkSync(join(target, 'understand-diff'))).toBe(danglingTarget);
        expect(lstatSync(userFile).isFile()).toBe(true);
        expect(readFileSync(userFile, 'utf8')).toBe('Custom file');
        expect(readFileSync(join(userDirectory, 'SKILL.md'), 'utf8')).toBe('Custom directory');
        if (installer.createsLinks) {
          const installedSkill = join(target, 'understand-explain', 'SKILL.md');
          expect(readFileSync(installedSkill, 'utf8')).toBe('Bundled understand-explain');
        }
        env.UA_DIR = 'installer checkout ü';
      }
    });

    it.each([true, false])('uninstalls owned links with checkout present = %s', (withCheckout) => {
      if (withCheckout) run('git', ['clone', '-q', source, checkout]);
      const ownedPath = join(target, 'understand-chat');
      const pluginLink = join(home, '.understand-anything-plugin');
      seedUserLink('understand', userSource);
      seedUserLink('understand-chat', join(checkout, skillsPath, 'understand-chat'));
      seedUserLink('understand-diff', join(checkout, skillsPath, 'understand-domain'));
      symlinkSync(userSource, pluginLink, 'dir');
      writeFileSync(join(target, 'understand-explain'), 'Custom file');

      for (let attempt = 0; attempt < 2; attempt++) {
        runInstaller(installer.uninstall, 'omp');
        expect(() => lstatSync(ownedPath)).toThrow(/ENOENT/);
        expect(readlinkSync(join(target, 'understand'))).toBe(userSource);
        expect(readlinkSync(join(target, 'understand-diff'))).toBe(join(checkout, skillsPath, 'understand-domain'));
        expect(readlinkSync(pluginLink)).toBe(userSource);
        expect(readFileSync(join(target, 'understand-explain'), 'utf8')).toBe('Custom file');
        expect(existsSync(checkout)).toBe(withCheckout);
      }
    });
  });
}
