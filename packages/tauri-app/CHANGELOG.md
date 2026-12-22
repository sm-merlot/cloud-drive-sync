# @cloud-drive-sync/tauri-app

## 1.0.4

### Patch Changes

- 3a8d5a9: Syncing keeps running while the app's window is closed or hidden. Before, macOS could pause the app a few seconds after its window was hidden, and changes were not synced until it was opened again. Needs macOS 14 or later; on older versions nothing changes.
- 9ab23bc: Checking a folder after a change takes far less work, which you notice most with thousands of files. A change made while a sync is running is now synced as soon as that sync ends, instead of waiting for the next timed one. Files the app has just downloaded no longer start another sync.
- 2ef3571: Fixed files being uploaded or downloaded again on every sync, with an error each time, when a folder was connected to a bucket that already had the same files. Identical files are now recognised and not transferred at all.
