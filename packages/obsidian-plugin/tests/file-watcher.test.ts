import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { TFile, TFolder } from "obsidian";
import { DEFAULT_SETTINGS } from "@cloud-drive-sync/core";
import CloudSyncPlugin from "../src/main";

// The plugin's queue of changed files, with the vault and the engine faked.

const DEBOUNCE_MS = 5000;

function setup() {
	const files = new Map<string, TFile>();
	const root = new TFolder();
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.provider = "s3";
	settings.s3 = { endpoint: "https://s3.example.com", bucket: "b", accessKey: "a", secretKey: "s", region: "r" };
	settings.syncState.lastSyncTime = 1;

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const plugin = Object.create(CloudSyncPlugin.prototype) as any;
	const synced: string[][] = [];
	const result = { lockedFolders: [], atRestFolders: [], tooBig: [], uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, errors: 0, failures: [] };
	const engine = {
		sync: vi.fn(async () => result),
		syncPaths: vi.fn(async (paths: Set<string>) => { synced.push([...paths]); return result; }),
	};
	Object.assign(plugin, {
		settings,
		app: { vault: { getAbstractFileByPath: (p: string) => files.get(p) ?? null, getRoot: () => root } },
		pendingPaths: new Set(), debounceTimer: null, syncInFlight: false, currentStage: "",
		shownLocks: new Set(), announcedTooBig: new Set(), lockedFolders: [],
		atRest: { onSynced: async () => {} },
		getSyncEngine: () => engine, updateStatusBar: vi.fn(), updateRibbon: vi.fn(),
	});

	const write = (path: string, mtime: number, size = 4) => {
		const f = files.get(path) ?? new TFile();
		Object.assign(f, { path, stat: { mtime, size, ctime: 0 } });
		files.set(path, f);
		plugin.queuePath(path); // what the vault's create/modify event does
	};
	const recordAsSynced = (path: string, mtime: number, size = 4) => {
		settings.syncState.files[path] = {
			vaultPath: path, remoteId: path, remoteFolderId: "", localModTime: mtime, remoteModTime: mtime, contentHash: "h", size,
		};
	};
	return { plugin, engine, synced, write, recordAsSynced };
}

describe("file watcher queue", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal("window", globalThis);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});
	const settle = () => vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 3);

	it("a sync that downloads files is not followed by another", async () => {
		const t = setup();
		t.engine.sync.mockImplementationOnce(async () => {
			for (const p of ["a.md", "b.md"]) { t.write(p, 100); t.recordAsSynced(p, 100); }
			return { lockedFolders: [], atRestFolders: [], tooBig: [] } as never;
		});
		await t.plugin.runSync();
		await settle();
		expect(t.synced).toEqual([]);
		expect(t.plugin.syncInFlight).toBe(false);
	});

	it("an edit made during that sync is still uploaded, and only that", async () => {
		const t = setup();
		t.engine.sync.mockImplementationOnce(async () => {
			for (const p of ["a.md", "b.md"]) { t.write(p, 100); t.recordAsSynced(p, 100); }
			t.write("b.md", 101);
			return { lockedFolders: [], atRestFolders: [], tooBig: [] } as never;
		});
		await t.plugin.runSync();
		await settle();
		expect(t.synced).toEqual([["b.md"]]);
	});

	it("an ordinary edit syncs after the pause in typing", async () => {
		const t = setup();
		t.recordAsSynced("a.md", 100);
		t.write("a.md", 200);
		await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
		expect(t.synced).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(t.synced).toEqual([["a.md"]]);
	});

	it("an edit made while the queue is being checked is not lost", async () => {
		const t = setup();
		t.recordAsSynced("a.md", 100);
		t.write("a.md", 100); // the sync's own write: will be dropped
		const flushed = t.plugin.flushPendingSync();
		t.write("b.md", 300);
		await flushed;
		await settle();
		expect(t.synced).toEqual([["b.md"]]);
	});
});
