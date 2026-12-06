#!/usr/bin/env node
// Runs after `changeset version` (npm run version): the version changesets
// wrote into each package.json is copied to the files the builds read.
//
// - Obsidian plugin: manifest.json's version, and a versions.json entry
//   mapping it to the manifest's minAppVersion (Obsidian reads both).
// - Tauri app: tauri.conf.json's version (the bundle and updater use it;
//   Cargo.toml's crate version is not what ships and stays put).
// - package-lock.json: the workspace entries' versions, patched in place.
//   Re-resolving the lockfile here would churn it (see the npm install note in
//   tauri-app-release.yml).
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const read = (p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));
// Tab-indented like the repo's JSON files.
const write = (p, v) => fs.writeFileSync(path.join(root, p), JSON.stringify(v, null, '\t') + '\n');

function sync() {
  const plugin = read('packages/obsidian-plugin/package.json').version;
  const app = read('packages/tauri-app/package.json').version;

  const manifest = read('packages/obsidian-plugin/manifest.json');
  manifest.version = plugin;
  write('packages/obsidian-plugin/manifest.json', manifest);

  const versions = read('packages/obsidian-plugin/versions.json');
  versions[plugin] = manifest.minAppVersion;
  write('packages/obsidian-plugin/versions.json', versions);

  // Its top-level "version" line only: the file has hand-formatted arrays
  // that a JSON round trip would reflow.
  const confPath = path.join(root, 'packages/tauri-app/src-tauri/tauri.conf.json');
  const conf = fs.readFileSync(confPath, 'utf8');
  const updated = conf.replace(/^(\t"version":\s*")[^"]*(")/m, `$1${app}$2`);
  if (JSON.parse(updated).version !== app) throw new Error('tauri.conf.json: top-level "version" not found');
  fs.writeFileSync(confPath, updated);

  const lockPath = path.join(root, 'package-lock.json');
  const lockText = fs.readFileSync(lockPath, 'utf8');
  const lock = JSON.parse(lockText);
  for (const [dir, v] of [['packages/obsidian-plugin', plugin], ['packages/tauri-app', app]]) {
    if (lock.packages?.[dir]) lock.packages[dir].version = v;
  }
  // Keep the lockfile's own indentation (npm writes two spaces).
  const indent = lockText.match(/^\{\n(\s+)/)?.[1] ?? '  ';
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, indent) + '\n');

  console.log(`obsidian plugin ${plugin}, tauri app ${app}`);
}

sync();
