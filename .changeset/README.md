# Changesets

This repo ships two things, each versioned on its own:

- `obsidian-cloud-sync`: the Obsidian plugin (`packages/obsidian-plugin`), released under a bare
  version tag (`1.1.3`).
- `@cloud-drive-sync/tauri-app`: the desktop app (`packages/tauri-app`), released under
  `tauri-app-v1.0.4`.

`packages/core` is bundled into both and is not released on its own. A change there names
whichever of the two it reaches (usually both).

Each PR that changes either one adds a changeset describing it for the changelog:

```sh
npx changeset
```

Pick `patch` for fixes, `minor` for new features, `major` for anything that breaks a synced
vault or saved settings. Write the summary for someone using the plugin or the app. CI, tests,
docs and tooling need none; `.github/workflows/changeset-check.yml` lists what counts as shipping.

Renovate PRs write their own (`scripts/renovate-changeset.js`, run by Renovate after it updates
a branch).

On `main`, the Release workflow keeps a "chore: version packages" PR open that collects the
pending changesets. Merging it bumps the versions (`package.json`, plus the plugin's
`manifest.json` and `versions.json` and the app's `tauri.conf.json`, by
`scripts/sync-versions.js`), writes each `CHANGELOG.md`, and tags the new versions. The same run
then builds and publishes the GitHub releases.
