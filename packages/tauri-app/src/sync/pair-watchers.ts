import { SyncStateStore, treeMatchesRecords, type LocalFileSystem, type LocalTree, type SyncState } from "@cloud-drive-sync/core";
import { watchForStableChanges, type StableWatcher, type WatchFn } from "../fs/watch-stable";

export interface PairWatchersDeps {
	fs: LocalFileSystem;
	loadState(pairId: string): Promise<SyncState>;
	isSyncing(): boolean;
	sync(): void;
	// Tests replace the plugin's watch
	watch?: WatchFn;
}

// Watches every pair's local folder and asks for a sync when one really
// changed. Files a sync writes set off the watcher too; those match the sync
// records and are ignored. A change that settles while a sync is running is
// checked again when the sync ends, so it is neither lost nor confused with
// the files that sync wrote.
export class PairWatchers {
	private watchers: { pairId: string; watcher: StableWatcher }[] = [];
	// Pairs with a change that hasn't led to a sync yet
	private missed = new Set<string>();

	constructor(private deps: PairWatchersDeps) {}

	// Pass no pairs to stop watching (paused). A change still being checked is
	// remembered and checked again once its pair is watched again.
	async restart(pairs: { id: string; localFolder: string }[]): Promise<void> {
		for (const { pairId, watcher } of this.watchers) {
			if (watcher.stop()) this.missed.add(pairId);
		}
		this.watchers = [];
		for (const { id, localFolder } of pairs) {
			if (!localFolder) continue;
			const watcher = await watchForStableChanges(
				localFolder, this.deps.fs, (tree) => void this.settled(id, tree), this.deps.watch,
			);
			this.watchers.push({ pairId: id, watcher });
		}
		this.recheckMissed();
	}

	// Call when a sync ends, whatever its outcome
	syncFinished(): void {
		this.recheckMissed();
	}

	private recheckMissed(): void {
		for (const { pairId, watcher } of this.watchers) {
			if (this.missed.delete(pairId)) watcher.recheck();
		}
	}

	private async settled(pairId: string, tree: LocalTree): Promise<void> {
		// Mid-sync the saved records are out of date, so don't compare yet
		if (!this.deps.isSyncing()) {
			try {
				const store = new SyncStateStore(await this.deps.loadState(pairId), async () => {});
				if (treeMatchesRecords(tree, store)) return;
			} catch (e) {
				console.error("Can't read sync records, syncing anyway:", e);
			}
		}
		if (this.deps.isSyncing()) this.missed.add(pairId);
		else this.deps.sync();
	}
}
