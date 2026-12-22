import { describe, it, expect, beforeEach } from "vitest";
import { SyncEngine } from "../src/sync/sync-engine";
import { pathsToSync } from "../src/sync/local-changes";
import type { SyncStateStore } from "../src/sync/sync-state";
import { FakeLocalFs, FakeUI, makeState, record, type FakeProvider } from "./helpers/fakes";
import { makeProvider, text, tick, useFakeClock } from "./helpers/encryption-world";

describe("pathsToSync", () => {
	useFakeClock();
	let fs: FakeLocalFs;
	let provider: FakeProvider;
	let store: SyncStateStore;
	let engine: SyncEngine;

	beforeEach(() => {
		fs = new FakeLocalFs();
		provider = makeProvider();
		store = makeState().store;
		engine = new SyncEngine(fs, "/r", provider, store, new FakeUI(), { conflictStrategy: "prompt", excludePatterns: [] });
	});
	const pending = async (...paths: string[]) => [...await pathsToSync(paths, store, fs, "/r")];

	it("drops everything a sync wrote, updated, created or deleted itself", async () => {
		fs.setFile("updated.md", "v1", 1000);
		fs.setFile("deleted.md", "v1", 1000);
		store.setRecord("updated.md", record("updated.md"));
		store.setRecord("deleted.md", record("deleted.md"));
		provider.setObject("updated.md", "v2", tick());
		provider.setObject("new.md", "new", tick());
		provider.folders.add("Folder");
		await engine.sync();
		expect(text(fs.files.get("updated.md")!.bytes)).toBe("v2");
		expect(fs.files.has("deleted.md")).toBe(false);
		expect(await pending("updated.md", "new.md", "deleted.md", "Folder")).toEqual([]);
	});

	it("keeps an edit made after the sync wrote the file, even at the same size", async () => {
		provider.setObject("a.md", "AAAA", tick());
		await engine.sync();
		fs.setFile("a.md", "BBBB", tick());
		expect(await pending("a.md")).toEqual(["a.md"]);
		await engine.syncPaths(await pathsToSync(["a.md"], store, fs, "/r"));
		expect(text(provider.objects.get("a.md")!.bytes)).toBe("BBBB");
	});

	it("keeps an edit made while the sync was uploading the previous one", async () => {
		fs.setFile("a.md", "AAAA", tick());
		const upload = provider.uploadFile;
		provider.uploadFile = async (...args) => {
			const id = await upload(...args);
			fs.setFile("a.md", "BBBB", tick());
			return id;
		};
		await engine.sync();
		expect(await pending("a.md")).toEqual(["a.md"]);
	});

	it("keeps anything it can't vouch for", async () => {
		fs.setFile("untracked.md", "x", 1000);
		fs.setFile("bigger.md", "v1+", 1000);
		fs.setFile("older-mtime.md", "v1", 500);
		fs.setFile("no-size.md", "v1", 1000);
		fs.setFile("was-folder", "v1", 1000);
		fs.folders.add("untracked-folder");
		fs.folders.add("was-file");
		for (const p of ["bigger.md", "older-mtime.md", "gone.md", "was-file"]) store.setRecord(p, record(p));
		store.setRecord("no-size.md", record("no-size.md", { size: undefined }));
		for (const p of ["was-folder", "gone-folder"]) store.setRecord(p, record(p, { contentHash: "__folder__" }));
		const all = [
			"untracked.md", "bigger.md", "older-mtime.md", "no-size.md", "was-folder",
			"untracked-folder", "was-file", "gone.md", "gone-folder",
		];
		expect(await pending(...all)).toEqual(all);
	});

	it("a rename keeps both the old and the new path", async () => {
		provider.setObject("old.md", "x", tick());
		await engine.sync();
		fs.files.set("new.md", fs.files.get("old.md")!);
		fs.files.delete("old.md");
		expect(await pending("old.md", "new.md")).toEqual(["old.md", "new.md"]);
	});
});
