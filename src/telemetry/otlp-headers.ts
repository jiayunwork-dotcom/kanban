/**
 * Strict parser for the `OTEL_EXPORTER_OTLP_HEADERS` environment variable.
 *
 * The value uses the OTLP header wire format: a comma-separated list of
 * `name=value` pairs (for example `X-Token=abc123,Authorization=Bearer%20xyz`).
 * Percent-escapes in each segment are decoded exactly once, so a value that is
 * itself percent-encoded (for example `%2532`) stays encoded after a single
 * pass.
 *
 * The OpenTelemetry SDK's built-in env parser is deliberately lenient: it skips
 * malformed entries and can return a partially parsed map when decoding throws.
 * For Kanban any malformed input must instead invalidate the ENTIRE custom
 * header group: the telemetry pipeline keeps working with its normal endpoint
 * and defaults, but none of the custom headers are sent. The raw input is never
 * returned in an error or logged.
 */

/** Maximum accepted size of the raw header string, measured in UTF-8 bytes (8 KiB). */
export const OTLP_HEADERS_MAX_UTF8_BYTES = 8 * 1024;

/** Parsed header map keyed by lower-cased header name; values are single-decoded. */
export type OtlpHeaderMap = Record<string, string>;

export type OtlpHeadersOmissionReason =
	| "unset"
	| "empty"
	| "too_large"
	| "missing_equals"
	| "empty_name"
	| "empty_value"
	| "invalid_percent_encoding"
	| "line_break";

export type OtlpHeadersParseResult =
	| { status: "valid"; headers: OtlpHeaderMap }
	| { status: "omitted"; reason: OtlpHeadersOmissionReason };

/** Line terminators are rejected after decoding to prevent HTTP header injection. */
const LINE_BREAK_PATTERN = /[\r\n]/;

function omitted(reason: OtlpHeadersOmissionReason): OtlpHeadersParseResult {
	return { status: "omitted", reason };
}

/**
 * Parses `OTEL_EXPORTER_OTLP_HEADERS` with the full validation contract.
 *
 * Returns `{ status: "valid", headers }` with one entry per case-insensitive
 * header name; when the same name appears more than once the LAST entry wins.
 * Returns `{ status: "omitted", reason }` for every condition under which the
 * whole custom header group must be dropped.
 */
export function parseOtlpHeadersWithReason(raw: string | undefined): OtlpHeadersParseResult {
	if (raw === undefined) {
		return omitted("unset");
	}
	if (raw.length === 0) {
		return omitted("empty");
	}
	if (Buffer.byteLength(raw, "utf8") > OTLP_HEADERS_MAX_UTF8_BYTES) {
		return omitted("too_large");
	}

	// Keyed by lower-cased name so duplicate detection is case-insensitive and
	// the last assignment wins. Map insertion order follows first appearance;
	// the wire is case-insensitive anyway and Node lower-cases received names.
	const headersByName = new Map<string, string>();

	for (const item of raw.split(",")) {
		const equalsIndex = item.indexOf("=");
		if (equalsIndex === -1) {
			return omitted("missing_equals");
		}

		const rawName = item.slice(0, equalsIndex);
		const rawValue = item.slice(equalsIndex + 1);
		if (rawName.length === 0) {
			return omitted("empty_name");
		}
		if (rawValue.length === 0) {
			return omitted("empty_value");
		}

		let name: string;
		let value: string;
		try {
			// A single decodeURIComponent call is exactly one percent-decoding
			// pass. It throws URIError on malformed escapes (`%zz`, `%2`, a
			// trailing `%`) or invalid percent-encoded UTF-8.
			name = decodeURIComponent(rawName);
			value = decodeURIComponent(rawValue);
		} catch {
			return omitted("invalid_percent_encoding");
		}

		if (name.length === 0) {
			return omitted("empty_name");
		}
		if (value.length === 0) {
			return omitted("empty_value");
		}
		if (LINE_BREAK_PATTERN.test(name) || LINE_BREAK_PATTERN.test(value)) {
			return omitted("line_break");
		}

		headersByName.set(name.toLowerCase(), value);
	}

	return { status: "valid", headers: Object.fromEntries(headersByName) };
}

/**
 * Parses the header environment value for direct use as the OTLP exporter's
 * `headers` option. Returns `undefined` when the custom header group must be
 * omitted entirely (unset, empty, over the size limit, or any malformed item).
 * The returned map never contains the raw input or any partially parsed group.
 */
export function parseOtlpHeaders(raw: string | undefined): OtlpHeaderMap | undefined {
	const result = parseOtlpHeadersWithReason(raw);
	return result.status === "valid" ? result.headers : undefined;
}
