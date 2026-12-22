import { watch } from "@tauri-apps/plugin-fs";
import { listTree, type LocalFileSystem, type LocalTree } from "@cloud-drive-sync/core";

// Reaper renders can still be mid-write when a fixed debounce fires, so
// instead of a fixed delay we wait for a quiet period after the last fs
// event, then compare two snapshots of the folder STABILITY_WINDOW_MS apart:
// if nothing changed (no path/size/mtime differences), the tree is stable
// and safe to sync. If it did change, keep waiting rather than upload a
// half-written file.
const QUIET_PERIOD_MS = 3000;
const STABILITY_WINDOW_MS = 3000;
// A listing can fail because a temp file vanished halfway through, or because
// the drive is unplugged. Keep trying, less and less often.
const MAX_RETRY_MS = 60_000;

export type WatchFn = (root: string, onEvent: () => void, options: { recursive: true }) => Promise<() => void>;

export interface StableWatcher {
	// Returns whether a change was still being checked
	stop(): boolean;
	// Run the stability check again, as if something had changed
	recheck(): void;
}

function snapshotKey(tree: LocalTree): string {
	return JSON.stringify([
		tree.files.map((e) => `${e.path}:${e.size}:${e.mtimeMs}`).sort(),
		[...tree.folders].sort(),
	]);
}

export async function watchForStableChanges(
	root: string,
	fs: LocalFileSystem,
	onStable: (tree: LocalTree) => void,
	watchFn: WatchFn = watch,
): Promise<StableWatcher> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let checking = false;
	let checkAgain = false;
	let stopped = false;
	let failures = 0;

	function scheduleCheck(delay = QUIET_PERIOD_MS): void {
		if (stopped) return;
		if (timer !== null) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = null;
			void runStabilityCheck();
		}, delay);
	}

	async function runStabilityCheck(): Promise<void> {
		if (checking) {
			// Something changed during a check that takes longer than the quiet
			// period: look again once it ends
			checkAgain = true;
			return;
		}
		checking = true;
		let stable: LocalTree | null = null;
		let retryIn = QUIET_PERIOD_MS;
		try {
			const before = snapshotKey(await listTree(fs, root));
			await new Promise((resolve) => setTimeout(resolve, STABILITY_WINDOW_MS));
			const tree = await listTree(fs, root);
			if (before === snapshotKey(tree)) stable = tree;
			failures = 0;
		} catch (e) {
			console.error(`Can't list ${root}, trying again:`, e);
			retryIn = Math.min(QUIET_PERIOD_MS * 2 ** failures++, MAX_RETRY_MS);
		} finally {
			checking = false;
		}
		if (stopped) return;
		// Not stable: still changing (e.g. a large render being written)
		if (!stable || checkAgain) {
			checkAgain = false;
			scheduleCheck(retryIn);
		}
		if (stable) onStable(stable);
	}

	const unwatch = await watchFn(root, () => scheduleCheck(), { recursive: true });
	return {
		stop() {
			const pending = timer !== null || checking;
			stopped = true;
			if (timer !== null) clearTimeout(timer);
			timer = null;
			unwatch();
			return pending;
		},
		recheck: () => scheduleCheck(),
	};
}
