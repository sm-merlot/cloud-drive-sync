// node --test scripts/renovate-changeset.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { packagesFor, describe, changeset } = require('./renovate-changeset');

const PLUGIN = 'obsidian-cloud-sync';
const APP = '@cloud-drive-sync/tauri-app';

test('packagesFor picks the packages whose shipping code changed', () => {
  assert.deepStrictEqual(packagesFor(['packages/obsidian-plugin/package.json', 'package-lock.json']), [PLUGIN]);
  assert.deepStrictEqual(packagesFor(['packages/tauri-app/src-tauri/Cargo.lock']), [APP]);
  assert.deepStrictEqual(packagesFor(['packages/core/src/index.ts']), [PLUGIN, APP]);
  assert.deepStrictEqual(packagesFor(['package-lock.json']), [PLUGIN, APP]);
  assert.deepStrictEqual(packagesFor(['package.json', 'package-lock.json']), []);
  assert.deepStrictEqual(packagesFor(['.github/workflows/test.yml']), []);
  assert.deepStrictEqual(packagesFor(['packages/core/tests/sync-engine.test.ts']), []);
});

test('describe turns the branch into a changelog line', () => {
  assert.strictEqual(describe('renovate/esbuild-0.x'), 'esbuild 0.x');
  assert.strictEqual(describe('renovate/npm-dependencies'), 'npm-dependencies');
});

test('changeset is a patch per package, or null when nothing ships', () => {
  assert.strictEqual(
    changeset('renovate/tauri', ['packages/tauri-app/package.json', 'packages/tauri-app/src-tauri/Cargo.toml']),
    `---\n"${APP}": patch\n---\n\nDependency update: tauri.\n`,
  );
  assert.strictEqual(changeset('renovate/github-actions', ['.github/workflows/test.yml']), null);
});

test('the script writes the changeset for the uncommitted changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'renovate-cs-'));
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.mkdirSync(path.join(dir, '.changeset'));
  fs.mkdirSync(path.join(dir, 'packages', 'obsidian-plugin'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'renovate-changeset.js'), path.join(dir, 'scripts', 'renovate-changeset.js'));
  fs.writeFileSync(path.join(dir, 'packages', 'obsidian-plugin', 'package.json'), '{}\n');
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'packages', 'obsidian-plugin', 'package.json'), '{"x":1}\n');

  execFileSync('node', ['scripts/renovate-changeset.js', 'renovate/npm-dependencies'], { cwd: dir });
  assert.strictEqual(
    fs.readFileSync(path.join(dir, '.changeset', 'renovate-npm-dependencies.md'), 'utf8'),
    `---\n"${PLUGIN}": patch\n---\n\nDependency update: npm-dependencies.\n`,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
