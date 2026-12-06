#!/usr/bin/env node
// Renovate runs this after it updates a branch (postUpgradeTasks in
// renovate.json), in the repo with the updated files not yet committed:
//
//   node scripts/renovate-changeset.js <branch name>
//
// It writes .changeset/renovate-<branch>.md, a patch bump for each package
// whose shipping code the update touched, so the changeset check passes and
// the bump is in the next release's changelog. An update that touches
// nothing shipped (CI, tooling, the root devDependencies) gets no changeset.
// The paths match .github/workflows/changeset-check.yml. Ported from
// sm-merlot/getchops.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// packages/core is bundled into both, so a change there ships in both.
const CORE = ['packages/core/src/', 'packages/core/package.json'];
const SHIPPING = {
  'obsidian-cloud-sync': [
    ...CORE,
    'packages/obsidian-plugin/src/', 'packages/obsidian-plugin/package.json',
    'packages/obsidian-plugin/styles.css', 'packages/obsidian-plugin/esbuild.config.mjs',
  ],
  '@cloud-drive-sync/tauri-app': [
    ...CORE,
    'packages/tauri-app/src/', 'packages/tauri-app/src-tauri/', 'packages/tauri-app/package.json',
    'packages/tauri-app/index.html', 'packages/tauri-app/vite.config.ts',
  ],
};

/// Packages whose shipping code is among [files].
function packagesFor(files) {
  // The root package-lock.json is shared. When a package.json changed with it,
  // that says whose dependencies moved (a root-only change is dev tooling).
  // A lockfile change on its own (lock maintenance, a transitive bump) can't
  // be pinned on one package cheaply, so it counts for both.
  const lockOnly = files.includes('package-lock.json') && !files.some((f) => f.endsWith('package.json'));
  return Object.keys(SHIPPING).filter((pkg) =>
    lockOnly || files.some((f) => SHIPPING[pkg].some((p) => f === p || (p.endsWith('/') && f.startsWith(p)))));
}

/// "renovate/org.jetbrains.kotlin.android-2.x" -> "org.jetbrains.kotlin.android 2.x".
function describe(branch) {
  return branch.replace(/^renovate\//, '').replace(/-(v?\d+(\.\w+)*)$/, ' $1');
}

function changeset(branch, files) {
  const pkgs = packagesFor(files);
  if (pkgs.length === 0) return null;
  const header = pkgs.map((p) => `"${p}": patch`).join('\n');
  return `---\n${header}\n---\n\nDependency update: ${describe(branch)}.\n`;
}

/// Paths git reports as changed (modified, added, renamed) in [cwd].
function changedFiles(cwd) {
  const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd, encoding: 'utf8' });
  return out.split('\n').filter(Boolean).map((l) => l.slice(3).split(' -> ').pop());
}

function main() {
  const branch = process.argv[2];
  if (!branch) {
    console.error('usage: renovate-changeset.js <branch name>');
    process.exit(2);
  }
  const root = path.resolve(__dirname, '..');
  const file = path.join(root, '.changeset', `${branch.replace(/[^\w.-]+/g, '-')}.md`);
  const files = changedFiles(root).filter((f) => !f.startsWith('.changeset/'));
  const body = changeset(branch, files);
  if (!body) {
    console.log('No shipping code changed; no changeset.');
    return;
  }
  fs.writeFileSync(file, body);
  console.log(`Wrote ${path.relative(root, file)}`);
}

if (require.main === module) main();

module.exports = { packagesFor, describe, changeset };
