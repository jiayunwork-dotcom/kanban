import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createTempDir } from "../utilities/temp-dir";

const repoRoot = resolveRepoRoot();

function resolveRepoRoot(): string {
	// test/runtime/otlp-headers-processes.test.ts -> repository root
	return join(dirname(fileURLToPath(import.meta.url)), "../..");
}

const DRIVER_SOURCE = `
import { parseOtlpHeaders } from ${JSON.stringify(join(repoRoot, "src", "telemetry", "otlp-headers.ts"))};
const parsed = parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS);
process.stdout.write(JSON.stringify(parsed ?? null));
`;

function runParserInProcess(headerValue: string | undefined): unknown {
	const temp = createTempDir("kanban-otlp-process-");
	try {
		mkdirSync(temp.path, { recursive: true });
		const driverPath = join(temp.path, "otlp-header-driver.ts");
		writeFileSync(driverPath, DRIVER_SOURCE, "utf8");

		const tsxBin = join(repoRoot, "node_modules", ".bin", "tsx");
		const childEnv: NodeJS.ProcessEnv = { ...process.env };
		delete childEnv.OTEL_EXPORTER_OTLP_HEADERS;
		if (headerValue !== undefined) {
			childEnv.OTEL_EXPORTER_OTLP_HEADERS = headerValue;
		}
		const result = spawnSync(tsxBin, [driverPath], {
			encoding: "utf8",
			timeout: 60_000,
			env: childEnv,
		});

		if (result.status !== 0) {
			throw new Error(`parser child process failed: ${result.stderr || result.error?.message}`);
		}
		return JSON.parse(result.stdout.trim()) as unknown;
	} finally {
		temp.cleanup();
	}
}

describe("OTLP headers across separate processes", () => {
	it("gives each process only the headers from its own environment", () => {
		const first = runParserInProcess("X-Process-A=one,X-Shared=from-a");
		const second = runParserInProcess("X-Process-B=two,x-shared=from-b");

		expect(first).toEqual({ "x-process-a": "one", "x-shared": "from-a" });
		expect(second).toEqual({ "x-process-b": "two", "x-shared": "from-b" });
	});

	it("decodes percent escapes once per process and applies last-wins case-insensitively", () => {
		const parsed = runParserInProcess("X-Token=Bearer%20abc%2532,x-token=last");
		expect(parsed).toEqual({ "x-token": "last" });

		const decoded = runParserInProcess("X-Token=Bearer%20abc%2532");
		expect(decoded).toEqual({ "x-token": "Bearer abc%32" });
	});

	it("omits the whole group in a process with malformed or unset input", () => {
		expect(runParserInProcess("a=1,missing-equals")).toBeNull();
		expect(runParserInProcess("a=%zz")).toBeNull();
		expect(runParserInProcess("a=")).toBeNull();
		expect(runParserInProcess("")).toBeNull();
		expect(runParserInProcess(undefined)).toBeNull();
	});
});
