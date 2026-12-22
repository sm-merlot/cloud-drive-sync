# obsidian-cloud-sync

## 1.1.3

### Patch Changes

- a77f172: A sync that brings in changes is no longer followed straight away by a second one that finds nothing to do.
- 2ef3571: Fixed files being uploaded or downloaded again on every sync, with an error each time, when a folder was connected to a bucket that already had the same files. Identical files are now recognised and not transferred at all.
