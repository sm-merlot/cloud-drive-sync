import { readDir, readFile, writeFile, remove, mkdir, stat, exists } from "@tauri-apps/plugin-fs";
import type { LocalFileEntry, LocalFileSystem, LocalTree } from "@cloud-drive-sync/core";

const STAT_BATCH = 32;

function isDotSegment(relPath: string): boolean {
	return relPath.split("/").some((seg) => seg.startsWith("."));
}

// Plain string join: the path plugin's join() is a round trip to the Rust side,
// which adds up when it runs once per file.
function join(root: string, relPath: string): string {
	const base = root.replace(/\/+$/, "");
	return relPath ? `${base}/${relPath}` : base || "/";
}

// Every plugin-fs call is a round trip to the Rust side too, so walk the disk
// once and stat in parallel.
export class TauriLocalFileSystem implements LocalFileSystem {
	async listFiles(root: string): Promise<LocalFileEntry[]> {
		return (await this.listTree(root)).files;
	}

	async listFolders(root: string): Promise<string[]> {
		return (await this.walk(root)).folders;
	}

	async listTree(root: string): Promise<LocalTree> {
		const { files: paths, folders } = await this.walk(root);
		const files: LocalFileEntry[] = [];
		for (let i = 0; i < paths.length; i += STAT_BATCH) {
			// One failure fails the listing: a file left out would look deleted
			files.push(...await Promise.all(paths.slice(i, i + STAT_BATCH).map(async (path) => {
				const info = await stat(join(root, path));
				return { path, mtimeMs: info.mtime ? info.mtime.getTime() : 0, size: info.size };
			})));
		}
		return { files, folders };
	}

	private async walk(root: string): Promise<{ files: string[]; folders: string[] }> {
		const files: string[] = [];
		const folders: string[] = [];
		const visit = async (relDir: string): Promise<void> => {
			for (const entry of await readDir(join(root, relDir))) {
				const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
				if (!relPath || isDotSegment(relPath)) continue;
				if (entry.isDirectory) {
					folders.push(relPath);
					await visit(relPath);
				} else if (entry.isFile) {
					files.push(relPath);
				}
			}
		};
		await visit("");
		return { files, folders };
	}

	async readFile(root: string, relPath: string): Promise<Uint8Array> {
		return readFile(join(root, relPath));
	}

	async writeFile(root: string, relPath: string, content: Uint8Array): Promise<void> {
		const fullPath = join(root, relPath);
		const parentRel = relPath.split("/").slice(0, -1).join("/");
		const parentPath = parentRel ? join(root, parentRel) : root;
		if (!(await exists(parentPath))) {
			await mkdir(parentPath, { recursive: true });
		}
		await writeFile(fullPath, content);
	}

	async deleteFile(root: string, relPath: string): Promise<void> {
		const fullPath = join(root, relPath);
		if (await exists(fullPath)) {
			await remove(fullPath);
		}
	}

	async createFolder(root: string, relPath: string): Promise<void> {
		const fullPath = join(root, relPath);
		if (!(await exists(fullPath))) {
			await mkdir(fullPath, { recursive: true });
		}
	}

	async deleteFolder(root: string, relPath: string): Promise<void> {
		const fullPath = join(root, relPath);
		if (await exists(fullPath)) {
			await remove(fullPath, { recursive: true });
		}
	}

	async statFile(root: string, relPath: string): Promise<LocalFileEntry | null> {
		const fullPath = join(root, relPath);
		if (!(await exists(fullPath))) return null;
		const info = await stat(fullPath);
		if (info.isDirectory) return null;
		return {
			path: relPath,
			mtimeMs: info.mtime ? info.mtime.getTime() : 0,
			size: info.size,
		};
	}
}
