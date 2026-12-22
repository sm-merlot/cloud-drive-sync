---
"@cloud-drive-sync/tauri-app": patch
---

Checking a folder after a change takes far less work, which you notice most with thousands of files. A change made while a sync is running is now synced as soon as that sync ends, instead of waiting for the next timed one. Files the app has just downloaded no longer start another sync.
