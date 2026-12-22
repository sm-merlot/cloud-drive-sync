---
"@cloud-drive-sync/tauri-app": patch
---

Syncing keeps running while the app's window is closed or hidden. Before, macOS could pause the app a few seconds after its window was hidden, and changes were not synced until it was opened again. Needs macOS 14 or later; on older versions nothing changes.
