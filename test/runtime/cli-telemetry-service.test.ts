import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { BasicLogger } from "@clinebot/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposeCliTelemetryService, getCliTelemetryService } from "../../src/cline-sdk/cline-telemetry-service";

const OTEL_ENV_KEYS = [
	"OTEL_TELEMETRY_ENABLED",
	"OTEL_LOGS_EXPORTER",
	"OTEL_METRICS_EXPORTER",
	"OTEL_TRACES_EXPORTER",
	"OTEL_EXPORTER_OTLP_PROTOCOL",
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_HEADERS",
	"OTEL_METRIC_EXPORT_INTERVAL",
] as const;

interface CollectedRequest {
	url: string;
	headers: http.IncomingHttpHeaders;
}

interface Collector {
	port: number;
	requests: CollectedRequest[];
	close: () => Promise<void>;
}

async function startCollector(): Promise<Collector> {
	const requests: CollectedRequest[] = [];
	const server = http.createServer((req, res) => {
		// Record as soon as headers are available; drain the protobuf body and
		// answer 200 so the OTLP exporter considers the export successful.
		requests.push({ url: req.url ?? "", headers: req.headers });
		req.on("data", () => {});
		req.on("end", () => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});

	const port = (server.address() as AddressInfo).port;
	return {
		port,
		requests,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}

async function waitForLogRequest(collector: Collector, minCount = 1): Promise<CollectedRequest> {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const logs = collector.requests.filter((request) => request.url.includes("/v1/logs"));
		if (logs.length >= minCount) {
			return logs[logs.length - 1];
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for ${minCount} OTLP log request(s); got ${collector.requests.length}`);
}

function headerValuesContain(request: CollectedRequest, needle: string): boolean {
	return Object.values(request.headers).some((value) =>
		Array.isArray(value) ? value.some((entry) => entry.includes(needle)) : value?.includes(needle),
	);
}

function headerNamesContain(request: CollectedRequest, needle: string): boolean {
	return Object.keys(request.headers).some((name) => name.includes(needle.toLowerCase()));
}

describe("getCliTelemetryService OTLP headers", () => {
	const originalEnv = new Map<string, string | undefined>();
	const collectors: Collector[] = [];
	let consoleSpies: ReturnType<typeof vi.spyOn>[];

	beforeEach(() => {
		for (const key of OTEL_ENV_KEYS) {
			originalEnv.set(key, process.env[key]);
			delete process.env[key];
		}
		// Isolate log-header behavior from metrics/traces export timers.
		process.env.OTEL_TELEMETRY_ENABLED = "true";
		process.env.OTEL_LOGS_EXPORTER = "otlp";
		process.env.OTEL_METRICS_EXPORTER = "none";
		consoleSpies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
	});

	afterEach(async () => {
		await disposeCliTelemetryService().catch(() => {});
		for (const spy of consoleSpies ?? []) {
			spy.mockRestore();
		}
		for (const key of OTEL_ENV_KEYS) {
			const original = originalEnv.get(key);
			if (original === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = original;
			}
		}
		originalEnv.clear();
		await Promise.all(collectors.splice(0).map((collector) => collector.close().catch(() => {})));
	});

	it("sends the parsed and once-decoded headers with OTLP log exports", async () => {
		const collector = await startCollector();
		collectors.push(collector);
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;
		process.env.OTEL_EXPORTER_OTLP_HEADERS = "X-Test-Header=Bearer%20probe%2Dvalue,X-Second=two";

		const telemetry = getCliTelemetryService();
		telemetry.capture({ event: "kanban.test.header_propagation", properties: { probe: "ok" } });
		await telemetry.flush();

		const request = await waitForLogRequest(collector);
		expect(request.headers["x-test-header"]).toBe("Bearer probe-value");
		expect(request.headers["x-second"]).toBe("two");
	});

	it("still exports successfully with no custom headers when the input is invalid", async () => {
		const collector = await startCollector();
		collectors.push(collector);
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;
		// One valid pair followed by an item without '=': the whole group must
		// be omitted atomically, and reporting must still reach the collector.
		const secret = "SHOULD-NOT-LEAVE-PROCESS-7q2x9";
		process.env.OTEL_EXPORTER_OTLP_HEADERS = `X-Good=kept?no,bad-item,${secret}=value`;

		const telemetry = getCliTelemetryService();
		telemetry.capture({ event: "kanban.test.invalid_headers", properties: {} });
		await telemetry.flush();

		const request = await waitForLogRequest(collector);
		expect(request.url).toContain("/v1/logs");
		expect(request.headers["x-good"]).toBeUndefined();
		expect(request.headers["should-not-leave-process-7q2x9"]).toBeUndefined();
		expect(headerNamesContain(request, secret)).toBe(false);
		expect(headerValuesContain(request, secret)).toBe(false);
	});

	it("uses the headers captured at initialization until dispose and re-init", async () => {
		const collector = await startCollector();
		collectors.push(collector);
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;

		process.env.OTEL_EXPORTER_OTLP_HEADERS = "X-Probe=alpha";
		const first = getCliTelemetryService();
		first.capture({ event: "kanban.test.snapshot.first", properties: {} });
		await first.flush();
		await waitForLogRequest(collector, 1);

		// Mutating the environment after initialization must not change the
		// headers already captured by the initialized service.
		process.env.OTEL_EXPORTER_OTLP_HEADERS = "X-Probe=beta";
		first.capture({ event: "kanban.test.snapshot.second", properties: {} });
		await first.flush();
		await waitForLogRequest(collector, 2);

		const firstBatchRequests = collector.requests.filter((request) => request.url.includes("/v1/logs"));
		expect(firstBatchRequests.length).toBeGreaterThanOrEqual(2);
		for (const request of firstBatchRequests) {
			expect(request.headers["x-probe"]).toBe("alpha");
		}

		await disposeCliTelemetryService();

		// Only after dispose + a new initialization does the current env value apply.
		process.env.OTEL_EXPORTER_OTLP_HEADERS = "X-Probe=gamma";
		const second = getCliTelemetryService();
		second.capture({ event: "kanban.test.reinit", properties: {} });
		await second.flush();
		await waitForLogRequest(collector, firstBatchRequests.length + 1);

		const allLogRequests = collector.requests.filter((request) => request.url.includes("/v1/logs"));
		const last = allLogRequests[allLogRequests.length - 1];
		expect(last.headers["x-probe"]).toBe("gamma");
	});

	it("never prints the raw header input through the injected logger or console", async () => {
		const collector = await startCollector();
		collectors.push(collector);
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${collector.port}`;
		const secret = "LOG-SECRET-MARKER-4f8a2c";
		process.env.OTEL_EXPORTER_OTLP_HEADERS = `X-Auth=${secret}%zz`;

		const loggerCalls: Array<{ method: "debug" | "log" | "error"; args: unknown[] }> = [];
		const logger: BasicLogger = {
			debug: (...args) => loggerCalls.push({ method: "debug", args }),
			log: (...args) => loggerCalls.push({ method: "log", args }),
			error: (...args) => loggerCalls.push({ method: "error", args }),
		};

		const telemetry = getCliTelemetryService(logger);
		telemetry.capture({ event: "kanban.test.no_log_leak", properties: {} });
		await telemetry.flush();

		const request = await waitForLogRequest(collector);
		expect(headerNamesContain(request, secret)).toBe(false);
		expect(headerValuesContain(request, secret)).toBe(false);

		const loggerOutput = JSON.stringify(loggerCalls);
		expect(loggerOutput).not.toContain(secret);
		for (const spy of consoleSpies) {
			const output = JSON.stringify(spy.mock.calls);
			expect(output).not.toContain(secret);
		}
	});
});
