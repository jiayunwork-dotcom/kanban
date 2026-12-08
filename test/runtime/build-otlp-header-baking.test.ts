import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

function readRepoFile(relativePath: string): string {
	return readFileSync(join(repoRoot, relativePath), "utf8");
}

describe("OTLP headers must not be baked into build artifacts", () => {
	it("does not define OTEL_EXPORTER_OTLP_HEADERS in the esbuild bundle", () => {
		const buildScript = readRepoFile("scripts/build.mjs");
		// The define key is what inlines the build-process value into dist/cli.js
		// and dist/index.js. The header contract lives in src/telemetry instead.
		expect(buildScript).not.toContain('"process.env.OTEL_EXPORTER_OTLP_HEADERS"');
		expect(buildScript).not.toContain("'process.env.OTEL_EXPORTER_OTLP_HEADERS'");
	});

	it("keeps source maps enabled for the CLI and library bundles", () => {
		const buildScript = readRepoFile("scripts/build.mjs");
		expect(buildScript).toMatch(/sourcemap:\s*true/);
	});

	it("keeps source maps enabled for the web UI bundle", () => {
		const viteConfig = readRepoFile("web-ui/vite.config.ts");
		expect(viteConfig).toMatch(/sourcemap:\s*true/);
	});

	it("packages the whole dist tree (CLI maps and web UI assets)", () => {
		const packageJson = JSON.parse(readRepoFile("package.json")) as {
			files?: string[];
			bin?: Record<string, string>;
		};
		expect(packageJson.files).toContain("dist");
		expect(packageJson.bin?.kanban).toBe("dist/cli.js");
	});

	it("keeps the web entry source and its React entry point in the repository", () => {
		const indexHtml = readRepoFile("web-ui/index.html");
		expect(indexHtml).toContain('id="root"');
		expect(indexHtml).toContain("/src/main.tsx");
		expect(existsSync(join(repoRoot, "web-ui/src/main.tsx"))).toBe(true);
	});
});

// These assertions only run after `npm run build` has produced dist/, which is
// the layout `npm pack` ships. In a fresh checkout without a build they skip.
const builtWebEntry = join(repoRoot, "dist/web-ui/index.html");
const describeBuiltPackage = existsSync(builtWebEntry) ? describe : describe.skip;

describeBuiltPackage("built npm package layout", () => {
	it("ships dist/cli.js together with its source map", () => {
		expect(existsSync(join(repoRoot, "dist/cli.js"))).toBe(true);
		expect(existsSync(join(repoRoot, "dist/cli.js.map"))).toBe(true);
		expect(readRepoFile("dist/cli.js.map").startsWith("{")).toBe(true);
	});

	it("ships the web entry and every asset it references", () => {
		const html = readFileSync(builtWebEntry, "utf8");
		const referenced = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((match) => match[1]);
		expect(referenced.length).toBeGreaterThan(0);

		for (const absolutePath of referenced) {
			const relative = absolutePath.replace(/^\//, "");
			expect(existsSync(join(repoRoot, "dist/web-ui", relative)), relative).toBe(true);
		}

		// The hashed web scripts must carry sibling source maps in the package.
		const assetsDir = join(repoRoot, "dist/web-ui/assets");
		const jsAssets = readdirSync(assetsDir).filter((name) => name.endsWith(".js"));
		expect(jsAssets.length).toBeGreaterThan(0);
		for (const asset of jsAssets) {
			expect(existsSync(join(assetsDir, `${asset}.map`)), `${asset}.map`).toBe(true);
		}
	});
});
