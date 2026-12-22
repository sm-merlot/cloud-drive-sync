import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SyncEngine, SyncStateStore, type LocalTree, type SyncState } from "@cloud-drive-sync/core";
import { FakeLocalFs, FakeUI, type FakeProvider } from "../../core/tests/helpers/fakes";
import { makeProvider, text } from "../../core/tests/helpers/encryption-world";

vi.mock("@tauri-apps/plugin-fs", () => ({ watch: async () => () => {} }));
const { PairWatchers } = await import("../src/sync/pair-watchers");

// The real watcher, stability check and sync engine, on a fake disk and a fake
// server. Every write to the fake disk raises a watch event, a sync's included.

class WatchedFs extends FakeLocalFs {
	onEvent = () => {};
	walks = 0;
	failing = false;
	async listTree(): Promise<LocalTree> {
		this.walks++;
		if (this.failing) throw new Error("drive unplugged");
		return { files: await this.listFiles(), folders: await this.listFolders() };
	}
	setFile(path: string, content: string, mtimeMs = Date.now()): void {
		super.setFile(path, content, mtimeMs);
		this.onEvent();
	}
	async writeFile(root: string, path: string, content: Uint8Array): Promise<void> {
		await super.writeFile(root, path, content);
		this.onEvent();
	}
	async deleteFile(root: string, path: string): Promise<void> {
		await super.deleteFile(root, path);
		this.onEvent();
	}
}

describe("PairWatchers", () => {
	let fs: WatchedFs;
	let provider: FakeProvider;
	let state: SyncState;
	let syncing: boolean;
	let syncs: number;
	let watchers: InstanceType<typeof PairWatchers>;
	const pairs = [{ id: "p", localFolder: "/r" }];

	const sync = async () => {
		if (syncing) return;
		syncing = true;
		syncs++;
		try {
			await new SyncEngine(fs, "/r", provider, new SyncStateStore(state, async () => {}), new FakeUI(),
				{ conflictStrategy: "latest-wins", excludePatterns: [] }).sync();
		} finally {
			syncing = false;
			watchers.syncFinished();
		}
	};

	beforeEach(async () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_700_000_000_000);
		vi.spyOn(console, "error").mockImplementation(() => {});
		fs = new WatchedFs();
		provider = makeProvider();
		state = { lastSyncTime: 0, files: {} } as SyncState;
		syncing = false;
		syncs = 0;
		watchers = new PairWatchers({
			fs, loadState: async () => structuredClone(state), isSyncing: () => syncing, sync: () => void sync(),
			watch: async (_root, onEvent) => { fs.onEvent = onEvent; return () => { fs.onEvent = () => {}; }; },
		});
		await watchers.restart(pairs);
		await sync(); // first contact
		syncs = 0;
		fs.walks = 0;
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
	const remote = (path: string) => text(provider.objects.get(path)?.bytes);

	it("one edit: one sync, and three walks of the folder in all", async () => {
		fs.setFile("a.md", "edit");
		await seconds(60);
		expect(remote("a.md")).toBe("edit");
		expect(syncs).toBe(1);
		expect(fs.walks).toBe(3); // two for the stability check, one for the sync
	});

	it("files a sync downloads or deletes don't start another sync", async () => {
		provider.setObject("a.md", "from server", Date.now());
		provider.setObject("new/folder/b.md", "from server", Date.now());
		provider.folders.add("new").add("new/folder"); // S3Provider lists these itself
		await sync();
		expect(fs.files.size).toBe(2);
		await seconds(60);
		provider.objects.delete("new/folder/b.md");
		provider.folders.clear();
		provider.objects.delete("a.md");
		await sync();
		await seconds(60);
		expect(fs.files.size).toBe(0);
		expect(syncs).toBe(2);
	});

	it("an edit on top of a downloaded file is synced, even at the same size", async () => {
		provider.setObject("a.md", "AAAA", Date.now());
		await sync();
		await seconds(1);
		fs.setFile("a.md", "BBBB");
		await seconds(60);
		expect(remote("a.md")).toBe("BBBB");
	});

	it("a local delete is synced", async () => {
		fs.setFile("a.md", "x");
		await seconds(60);
		await fs.deleteFile("/r", "a.md");
		await seconds(60);
		expect(provider.objects.has("a.md")).toBe(false);
	});

	it("a change that settles during a long sync is synced right after it, once", async () => {
		provider.setObject("big.wav", "big", Date.now());
		const download = provider.downloadFile.bind(provider);
		provider.downloadFile = async (...args) => {
			provider.downloadFile = download;
			fs.setFile("late.md", "late"); // this sync has already listed the disk
			await new Promise((r) => setTimeout(r, 20_000));
			return download(...args);
		};
		void sync();
		await seconds(19);
		expect(provider.objects.has("late.md")).toBe(false);
		await seconds(30);
		expect(remote("late.md")).toBe("late");
		expect(text(fs.files.get("big.wav")!.bytes)).toBe("big");
		expect(syncs).toBe(2);
	});

	it("a file still being written is not synced until it stops growing", async () => {
		let content = "";
		for (let i = 0; i < 20; i++) {
			content += "chunk";
			fs.setFile("render.wav", content);
			await seconds(2);
		}
		expect(syncs).toBe(0);
		// Writes slower than the quiet period: the two snapshots still differ
		for (let i = 0; i < 6; i++) {
			content += "chunk";
			fs.setFile("render.wav", content);
			await seconds(4);
		}
		expect(syncs).toBe(0);
		await seconds(30);
		expect(syncs).toBe(1);
		expect(remote("render.wav")).toBe(content);
	});

	it("a listing that fails is tried again, so the change isn't lost", async () => {
		fs.failing = true;
		fs.setFile("a.md", "edit");
		await seconds(20);
		expect(syncs).toBe(0);
		fs.failing = false;
		await seconds(70);
		expect(remote("a.md")).toBe("edit");
	});

	it("a change still being checked when the watchers restart isn't lost", async () => {
		fs.setFile("a.md", "edit");
		await seconds(4);
		await watchers.restart([]); // paused
		await seconds(60);
		expect(syncs).toBe(0);
		await watchers.restart(pairs);
		await seconds(60);
		expect(remote("a.md")).toBe("edit");
	});

	it("syncs anyway when the records can't be read", async () => {
		watchers = new PairWatchers({
			fs, loadState: async () => { throw new Error("corrupt"); }, isSyncing: () => syncing, sync: () => void sync(),
			watch: async (_root, onEvent) => { fs.onEvent = onEvent; return () => {}; },
		});
		await watchers.restart(pairs);
		fs.setFile("a.md", "edit");
		await seconds(10);
		expect(remote("a.md")).toBe("edit");
	});
});
