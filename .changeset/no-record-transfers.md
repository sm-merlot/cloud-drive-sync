---
"obsidian-cloud-sync": patch
"@cloud-drive-sync/tauri-app": patch
---

Fixed files being uploaded or downloaded again on every sync, with an error each time, when a folder was connected to a bucket that already had the same files. Identical files are now recognised and not transferred at all.
