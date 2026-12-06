#!/usr/bin/env node
// Tags the current versions the way the release workflows expect, and pushes
// the tags that don't exist yet:
//
// - Obsidian plugin: the bare version ("1.1.3"), as Obsidian's plugin
//   installer looks the release up by it (obsidian-plugin-release.yml).
// - Tauri app: "tauri-app-v<version>" (tauri-app-release.yml).
//
// release.yml runs this after a Version Packages merge. A tag pushed with
// GITHUB_TOKEN starts no workflow, so release.yml calls the release workflows
// itself; it reads which tags are new from GITHUB_OUTPUT (plugin_tag,
// app_tag; empty when that tag already existed).
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const version = (p) => JSON.parse(fs.readFileSync(path.join(root, p, 'package.json'), 'utf8')).version;
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });

const remote = new Set(
  git('ls-remote', '--tags', 'origin').split('\n').filter(Boolean)
    .map((l) => l.split('\t')[1].replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '')),
);

const out = {};
for (const [key, tag] of [
  ['plugin_tag', version('packages/obsidian-plugin')],
  ['app_tag', `tauri-app-v${version('packages/tauri-app')}`],
]) {
  if (remote.has(tag)) {
    console.log(`Tag ${tag} already exists — nothing to do.`);
    out[key] = '';
    continue;
  }
  git('tag', tag);
  git('push', 'origin', tag);
  console.log(`New tag: ${tag}`);
  out[key] = tag;
}

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(out).map(([k, v]) => `${k}=${v}\n`).join(''));
}
