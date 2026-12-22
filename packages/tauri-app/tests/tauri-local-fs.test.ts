import { describe, it, expect, beforeEach, vi } from "vitest";
import { listTree } from "@cloud-drive-sync/core";

// Every mocked function here is a round trip to the Rust side in the real app.
const calls = vi.hoisted(() => ({ readDir: 0, stat: 0, join: 0, running: 0, most: 0 }));
const disk = vi.hoisted(() => new Map<string, { size: number; mtime: number } | "dir" | "gone">());

vi.mock("@tauri-apps/api/path", () => ({
	join: async (...parts: string[]) => { calls.join++; return parts.join("/"); },
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
	readDir: async (dir: string) => {
		calls.readDir++;
		return [...disk]
			.filter(([p]) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/"))
			.map(([p, v]) => ({ name: p.slice(dir.length + 1), isDirectory: v === "dir", isFile: v !== "dir", isSymlink: false }));
	},
	stat: async (path: string) => {
		calls.stat++;
		calls.most = Math.max(calls.most, ++calls.running);
		await new Promise((r) => setTimeout(r, 1));
		calls.running--;
		const v = disk.get(path);
		if (!v || v === "gone") throw new Error(`No such file: ${path}`);
		return v === "dir" ? { isDirectory: true, size: 0, mtime: null } : { isDirectory: false, size: v.size, mtime: new Date(v.mtime) };
	},
	exists: async (path: string) => disk.has(path),
}));

const { TauriLocalFileSystem } = await import("../src/fs/tauri-local-fs");

describe("TauriLocalFileSystem", () => {
	beforeEach(() => {
		disk.clear();
		Object.assign(calls, { readDir: 0, stat: 0, join: 0, running: 0, most: 0 });
	});

	it("lists files and folders with one readDir per folder and one stat per file", async () => {
		disk.set("/r/a", "dir").set("/r/a/b", "dir");
		for (let i = 0; i < 50; i++) disk.set(`/r/a/b/${i}.wav`, { size: i, mtime: 1000 + i });
		const tree = await listTree(new TauriLocalFileSystem(), "/r");
		expect(tree.folders).toEqual(["a", "a/b"]);
		expect(tree.files).toHaveLength(50);
		expect(tree.files[7]).toEqual({ path: "a/b/7.wav", size: 7, mtimeMs: 1007 });
		expect(calls).toMatchObject({ readDir: 3, stat: 50, join: 0 });
		expect(calls.most).toBeGreaterThan(1);
		expect(calls.most).toBeLessThanOrEqual(32);
	});

	it("skips hidden files and folders, and copes with a trailing slash", async () => {
		disk.set("/r/.git", "dir").set("/r/.git/x", { size: 1, mtime: 1 }).set("/r/.DS_Store", { size: 1, mtime: 1 });
		disk.set("/r/a.md", { size: 1, mtime: 1 });
		const tree = await new TauriLocalFileSystem().listTree("/r/");
		expect(tree).toEqual({ files: [{ path: "a.md", size: 1, mtimeMs: 1 }], folders: [] });
		expect(calls.readDir).toBe(1);
	});

	it("fails the whole listing when one file can't be read: a short list would look like a delete", async () => {
		disk.set("/r/a.md", { size: 1, mtime: 1 }).set("/r/b.md", "gone");
		await expect(new TauriLocalFileSystem().listTree("/r")).rejects.toThrow("No such file");
	});
});
