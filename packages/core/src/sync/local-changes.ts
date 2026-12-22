// Deciding whether something a file watcher reported still needs a sync. A
// sync's own writes raise the same events as a user's edit; these checks tell
// them apart by comparing with the sync records.
//
// The rule: say "nothing to do" only when the local side is exactly what the
// record describes, which is also when the engine would find no local change.
// Anything uncertain counts as changed. A needless sync is cheap, a dropped
// edit is not.

import type { LocalFileEntry, LocalFileSystem, LocalTree } from "../fs/local-file-system";
import type { SyncFileRecord } from "../types";
import type { SyncStateStore } from "./sync-state";
import { FOLDER_SENTINEL } from "../util/constants";

function fileMatches(entry: LocalFileEntry, record: SyncFileRecord | undefined): boolean {
	return record !== undefined
		&& record.contentHash !== FOLDER_SENTINEL
		&& record.size === entry.size
		&& record.localModTime === entry.mtimeMs;
}

// The reported paths that still need a sync.
export async function pathsToSync(
	paths: Iterable<string>,
	store: SyncStateStore,
	fs: LocalFileSystem,
	root: string,
): Promise<Set<string>> {
	const out = new Set<string>();
	let folders: Set<string> | null = null;
	for (const path of paths) {
		const entry = await fs.statFile(root, path);
		const record = store.getRecord(path);
		if (entry) {
			if (!fileMatches(entry, record)) out.add(path);
			continue;
		}
		folders ??= new Set(await fs.listFolders(root));
		if (folders.has(path)) {
			if (record?.contentHash !== FOLDER_SENTINEL) out.add(path);
		} else if (record) {
			out.add(path); // deleted here, still recorded
		}
		// Neither here nor recorded: a sync just deleted it, or it came and
		// went. There is nothing to send.
	}
	return out;
}

// Whether a whole folder is exactly what the records describe: nothing added,
// edited or deleted since the last sync.
export function treeMatchesRecords(tree: LocalTree, store: SyncStateStore): boolean {
	if (store.lastSyncTime === 0) return false;
	for (const f of tree.files) if (!fileMatches(f, store.getRecord(f.path))) return false;
	for (const p of tree.folders) if (store.getRecord(p)?.contentHash !== FOLDER_SENTINEL) return false;
	// Every entry has its own record, so any record left over is for something
	// that is gone.
	return store.getAllTrackedPaths().length === tree.files.length + tree.folders.length;
}
