import { describe, it, expect, beforeEach } from "vitest";
import { SyncEngine } from "../src/sync/sync-engine";
import type { ConflictStrategy } from "../src/types";
import type { FirstSyncStrategy, SyncIssueResolution } from "../src/sync/sync-ui-port";
import type { SyncStateStore } from "../src/sync/sync-state";
import { FakeLocalFs, FakeUI, makeState, record, type FakeProvider } from "./helpers/fakes";
import { device, makeProvider, md5, text, tick, useFakeClock, writeKeyFile } from "./helpers/encryption-world";

// A file that exists on both sides with no sync record: a folder paired with a
// bucket that already has the files, or a pair removed and added again.

const STRATEGIES: ConflictStrategy[] = ["prompt", "smart-merge", "latest-wins", "use-local", "use-remote"];
const PATH = "a.md";

describe("SyncEngine files on both sides with no record", () => {
	useFakeClock();
	let fs: FakeLocalFs;
	let provider: FakeProvider;
	let ui: FakeUI;
	let store: SyncStateStore;

	beforeEach(() => {
		fs = new FakeLocalFs();
		provider = makeProvider();
		ui = new FakeUI();
		store = makeState([], 1000).store;
	});

	const engine = (conflictStrategy: ConflictStrategy) =>
		new SyncEngine(fs, "/root", provider, store, ui, { conflictStrategy, excludePatterns: [] });
	const run = (strategy: ConflictStrategy, via: "sync" | "syncPaths") => {
		tick();
		return via === "sync" ? engine(strategy).sync() : engine(strategy).syncPaths(new Set([PATH]));
	};
	const local = () => text(fs.files.get(PATH)?.bytes);
	const remote = () => text(provider.objects.get(PATH)?.bytes);
	const transfers = () => provider.writeCalls + provider.downloadCalls + fs.writeCalls;
	const resetCounts = () => { provider.writeCalls = provider.downloadCalls = fs.writeCalls = 0; };
	const put = (localText: string, remoteText: string, newer: "local" | "remote") => {
		const early = tick();
		const late = tick();
		fs.setFile(PATH, localText, newer === "local" ? late : early);
		provider.setObject(PATH, remoteText, newer === "local" ? early : late);
	};

	for (const via of ["sync", "syncPaths"] as const) {
		for (const strategy of STRATEGIES) {
			for (const newer of ["local", "remote"] as const) {
				const name = `${via}, ${strategy}, ${newer} newer`;

				it(`${name}: identical files are recorded, not transferred`, async () => {
					put("same", "same", newer);
					for (let pass = 0; pass < 3; pass++) {
						const r = await run(strategy, via);
						expect(r).toMatchObject({ uploaded: 0, downloaded: 0, conflicts: 0, errors: 0 });
					}
					expect(transfers()).toBe(0);
					expect(ui.surfacedIssues).toEqual([]);
					expect(store.getRecord(PATH)).toMatchObject({ remoteId: PATH, contentHash: md5("same"), size: 4 });
				});

				// Same length on purpose: a size check alone must not call these equal
				it(`${name}: differing files follow the strategy once, then settle`, async () => {
					put("LLLL", "RRRR", newer);
					const winner = strategy === "use-local" ? "LLLL"
						: strategy === "use-remote" ? "RRRR"
						: strategy === "latest-wins" ? (newer === "local" ? "LLLL" : "RRRR")
						: null;

					const first = await run(strategy, via);
					expect(first.errors).toBe(0);

					if (winner === null) {
						// The user decides: both versions stay, and neither is
						// recorded as in sync
						for (let pass = 0; pass < 2; pass++) await run(strategy, via);
						expect([local(), remote()]).toEqual(["LLLL", "RRRR"]);
						expect(store.getRecord(PATH)).toBeUndefined();
						expect(ui.surfacedIssues.every((i) => i.type === "conflict")).toBe(true);
						expect(ui.surfacedIssues).toHaveLength(3);
						return;
					}

					expect([local(), remote()]).toEqual([winner, winner]);
					expect(store.getRecord(PATH)?.contentHash).toBe(md5(winner));
					resetCounts();
					for (let pass = 0; pass < 3; pass++) expect((await run(strategy, via)).errors).toBe(0);
					expect(transfers()).toBe(0);

					// The record is right: later edits on either side still travel
					fs.setFile(PATH, "local edit", tick());
					await run(strategy, via);
					expect(remote()).toBe("local edit");
					provider.setObject(PATH, "remote edit", tick());
					await run(strategy, via);
					expect(local()).toBe("remote edit");
				});
			}
		}
	}

	for (const first of ["download", "upload", "merge"] as FirstSyncStrategy[]) {
		it(`first sync '${first}': no errors, and the next sync is quiet`, async () => {
			store.lastSyncTime = 0;
			ui.firstSyncAnswer = first;
			put("LLLL", "RRRR", "local");
			fs.setFile("same.md", "same", tick());
			provider.setObject("same.md", "same", tick());
			const r = await engine("prompt").sync();
			expect(r.errors).toBe(0);
			expect(r.uploaded + r.downloaded).toBe(first === "merge" ? 0 : 1);
			expect(store.getRecord("same.md")?.contentHash).toBe(md5("same"));
			if (first === "merge") expect([local(), remote()]).toEqual(["LLLL", "RRRR"]);
			else expect([local(), remote()]).toEqual(first === "download" ? ["RRRR", "RRRR"] : ["LLLL", "LLLL"]);
			resetCounts();
			await run("prompt", "sync");
			expect(transfers()).toBe(0);
		});
	}

	for (const resolution of ["local", "remote"] as const) {
		it(`choosing '${resolution}' in the conflict dialog works and is recorded`, async () => {
			put("LLLL", "RRRR", "local");
			ui.cannedResolutions = [{ vaultPath: PATH, resolution, remoteId: PATH } as SyncIssueResolution];
			const r = await run("prompt", "sync");
			const winner = resolution === "local" ? "LLLL" : "RRRR";
			expect(r.errors).toBe(0);
			expect([local(), remote()]).toEqual([winner, winner]);
			expect(store.getRecord(PATH)?.contentHash).toBe(md5(winner));
		});
	}

	it("an edit made while the file uploads is not recorded as synced", async () => {
		put("LLLL", "RRRR", "local");
		const update = provider.updateFile;
		provider.updateFile = async (...args) => {
			await update(...args);
			provider.updateFile = update;
			fs.setFile(PATH, "EDIT", tick()); // same size, so only the mtime shows it
		};
		await run("latest-wins", "sync");
		expect(remote()).toBe("LLLL");
		await run("latest-wins", "sync");
		expect([local(), remote()]).toEqual(["EDIT", "EDIT"]);
	});

	it("a multipart ETag proves nothing: differing files are not taken as identical", async () => {
		put("LLLL", "RRRR", "local");
		provider.objects.get(PATH)!.etag = `${md5("LLLL")}-2`;
		await run("prompt", "sync");
		expect(store.getRecord(PATH)).toBeUndefined();
		expect(ui.surfacedIssues).toHaveLength(1);
		expect([local(), remote()]).toEqual(["LLLL", "RRRR"]);
	});

	it("a file where a folder was tracked gets a file record", async () => {
		store.setRecord(PATH, record(PATH, { contentHash: "__folder__", remoteId: "old-folder-id" }));
		put("LLLL", "RRRR", "local");
		const r = await run("latest-wins", "sync");
		expect(r.errors).toBe(0);
		expect(store.getRecord(PATH)).toMatchObject({ remoteId: PATH, contentHash: md5("LLLL") });
	});

	for (const strategy of ["latest-wins", "use-local", "use-remote"] as const) {
		it(`encrypted folder, ${strategy}: settles after one pass and keeps the winner`, async () => {
			await writeKeyFile(provider, "pw");
			const a = device(provider, "pw");
			a.fs.setFile("Journal/n.md", "RRRR", tick());
			await a.engine.sync();
			const b = device(provider, "pw", { strategy });
			b.fs.setFile("Journal/n.md", "LLLL", tick());
			expect((await b.engine.sync()).errors).toBe(0);
			const winner = strategy === "use-remote" ? "RRRR" : "LLLL";
			resetCounts();
			b.fs.writeCalls = 0;
			tick();
			expect(await b.engine.sync()).toMatchObject({ uploaded: 0, downloaded: 0, errors: 0 });
			expect(provider.writeCalls + b.fs.writeCalls).toBe(0);
			expect(text(b.fs.files.get("Journal/n.md")?.bytes)).toBe(winner);
			tick();
			await a.engine.sync();
			expect(text(a.fs.files.get("Journal/n.md")?.bytes)).toBe(winner);
		});
	}
});
