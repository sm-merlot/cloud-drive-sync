import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The obsidian package holds types only; the app provides the code.
export default defineConfig({
	resolve: {
		alias: { obsidian: fileURLToPath(new URL("./tests/obsidian-stub.ts", import.meta.url)) },
	},
});
