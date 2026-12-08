import * as os from "node:os";
import { type BasicLogger, createClineTelemetryServiceConfig, type ITelemetryService } from "@clinebot/core";
import { createConfiguredTelemetryService } from "@clinebot/core/telemetry";
import packageJson from "../../package.json" with { type: "json" };
import { parseOtlpHeaders } from "../telemetry/otlp-headers";

export type { OtlpHeaderMap, OtlpHeadersOmissionReason, OtlpHeadersParseResult } from "../telemetry/otlp-headers";
export { OTLP_HEADERS_MAX_UTF8_BYTES, parseOtlpHeaders, parseOtlpHeadersWithReason } from "../telemetry/otlp-headers";

const appVersion = typeof packageJson.version === "string" ? packageJson.version : "0.1.0";

/**
 * Header environment variables that the OTLP exporter base reads on its own
 * while constructing exporters (general plus per-signal fallbacks). Kanban's
 * strict parser owns the `OTEL_EXPORTER_OTLP_HEADERS` contract, so these are
 * temporarily hidden during provider construction to stop the exporter's
 * lenient parser from merging a partial/different header set underneath the
 * validated one.
 */
const OTLP_HEADER_ENV_KEYS = [
	"OTEL_EXPORTER_OTLP_HEADERS",
	"OTEL_EXPORTER_OTLP_LOGS_HEADERS",
	"OTEL_EXPORTER_OTLP_METRICS_HEADERS",
	"OTEL_EXPORTER_OTLP_TRACES_HEADERS",
] as const;

let telemetrySingleton:
	| {
			telemetry: ITelemetryService;
			loggerAttached: boolean;
	  }
	| undefined;

/**
 * Creates the telemetry service for one process generation. The header value is
 * read and strictly parsed here, exactly once per initialization. When parsing
 * rejects the input the authoritative header map is empty, so the whole custom
 * group is omitted while the enabled switch, endpoint and exporter defaults
 * from {@link createClineTelemetryServiceConfig} keep working.
 *
 * The OTLP providers snapshot their configuration during construction; the
 * header env vars are restored afterwards, so later `process.env` mutations
 * cannot reach an initialized service and a later
 * {@link disposeCliTelemetryService} + re-initialization picks up the current
 * values.
 */
function createCliTelemetry(logger?: BasicLogger): ITelemetryService {
	const strictHeaders = parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS) ?? {};

	const savedEnv = new Map<string, string | undefined>();
	for (const key of OTLP_HEADER_ENV_KEYS) {
		savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}

	try {
		const { telemetry } = createConfiguredTelemetryService({
			...createClineTelemetryServiceConfig({
				metadata: {
					extension_version: appVersion,
					cline_type: "kanban",
					platform: "kanban",
					platform_version: process.version,
					os_type: os.platform(),
					os_version: os.version(),
				},
				otlpHeaders: strictHeaders,
			}),
			logger,
		});
		return telemetry;
	} finally {
		for (const [key, value] of savedEnv) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
}

export function getCliTelemetryService(logger?: BasicLogger): ITelemetryService {
	if (!telemetrySingleton) {
		const telemetry = createCliTelemetry(logger);
		telemetrySingleton = {
			telemetry,
			loggerAttached: Boolean(logger),
		};
	}
	if (logger && telemetrySingleton.loggerAttached !== true) {
		telemetrySingleton.loggerAttached = true;
	}
	return telemetrySingleton.telemetry;
}

export async function disposeCliTelemetryService(): Promise<void> {
	if (!telemetrySingleton) {
		return;
	}
	const current = telemetrySingleton;
	telemetrySingleton = undefined;
	await current.telemetry.dispose();
}
