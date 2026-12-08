import { describe, expect, it } from "vitest";

import {
	OTLP_HEADERS_MAX_UTF8_BYTES,
	parseOtlpHeaders,
	parseOtlpHeadersWithReason,
} from "../../src/telemetry/otlp-headers";

describe("parseOtlpHeaders", () => {
	describe("valid inputs", () => {
		it("parses a single name=value pair", () => {
			expect(parseOtlpHeaders("X-Test=hello")).toEqual({ "x-test": "hello" });
		});

		it("parses multiple comma-separated pairs", () => {
			expect(parseOtlpHeaders("X-One=one,X-Two=two")).toEqual({
				"x-one": "one",
				"x-two": "two",
			});
		});

		it("keeps '=' characters inside the value", () => {
			expect(parseOtlpHeaders("X-Token=a=b=c")).toEqual({ "x-token": "a=b=c" });
		});

		it("decodes percent escapes in values exactly once", () => {
			expect(parseOtlpHeaders("Authorization=Bearer%20abc%20123")).toEqual({
				authorization: "Bearer abc 123",
			});
			// %25 is the encoded percent sign: one pass turns %2532 into %32,
			// never into "2" (which a second decode would produce).
			expect(parseOtlpHeaders("X-Encoded=%2532")).toEqual({ "x-encoded": "%32" });
			expect(parseOtlpHeaders("X-Percent=100%25")).toEqual({ "x-percent": "100%" });
			// Encoded comma stays inside the value instead of splitting the pair.
			expect(parseOtlpHeaders("X-List=a%2Cb")).toEqual({ "x-list": "a,b" });
		});

		it("decodes percent escapes in names", () => {
			expect(parseOtlpHeaders("X%2DTest=value")).toEqual({ "x-test": "value" });
		});

		it("treats duplicate names case-insensitively and keeps the last value", () => {
			expect(parseOtlpHeaders("X-Foo=first,X-Foo=second")).toEqual({ "x-foo": "second" });
			expect(parseOtlpHeaders("X-Foo=first,x-foo=second")).toEqual({ "x-foo": "second" });
			expect(parseOtlpHeaders("X-Foo=first,x-foo=second,X-FOO=third")).toEqual({
				"x-foo": "third",
			});
			// The case variants collapse to a single header entry.
			expect(Object.keys(parseOtlpHeaders("X-Foo=1,x-foo=2") ?? {})).toHaveLength(1);
		});

		it("accepts a string exactly at the 8 KiB UTF-8 byte limit", () => {
			// "a=" is 2 bytes; fill the value with ASCII so the total is exactly 8192.
			const raw = `a=${"x".repeat(OTLP_HEADERS_MAX_UTF8_BYTES - 2)}`;
			expect(Buffer.byteLength(raw, "utf8")).toBe(OTLP_HEADERS_MAX_UTF8_BYTES);
			const parsed = parseOtlpHeaders(raw);
			expect(parsed).toEqual({ a: "x".repeat(OTLP_HEADERS_MAX_UTF8_BYTES - 2) });
		});

		it("counts multibyte UTF-8 characters toward the byte limit", () => {
			// Each "é" is 2 UTF-8 bytes; "a=" plus 4095 é chars is 8192 bytes.
			const raw = `a=${"é".repeat(OTLP_HEADERS_MAX_UTF8_BYTES / 2 - 1)}`;
			expect(Buffer.byteLength(raw, "utf8")).toBe(OTLP_HEADERS_MAX_UTF8_BYTES);
			expect(parseOtlpHeaders(raw)).toBeDefined();
		});
	});

	describe("invalid inputs omit the whole group", () => {
		it("omits when the value is unset", () => {
			expect(parseOtlpHeaders(undefined)).toBeUndefined();
			expect(parseOtlpHeadersWithReason(undefined)).toEqual({ status: "omitted", reason: "unset" });
		});

		it("omits when the value is empty", () => {
			expect(parseOtlpHeaders("")).toBeUndefined();
			expect(parseOtlpHeadersWithReason("")).toEqual({ status: "omitted", reason: "empty" });
		});

		it("omits when any item is missing an equals sign", () => {
			for (const raw of ["no-equals", "a=b,bad-item", "a=b,", ",a=b", "a=b,,c=d"]) {
				expect(parseOtlpHeaders(raw), raw).toBeUndefined();
				expect(parseOtlpHeadersWithReason(raw)?.status, raw).toBe("omitted");
			}
			expect(parseOtlpHeadersWithReason("a=b,bad-item")).toMatchObject({ reason: "missing_equals" });
		});

		it("omits when a name is empty", () => {
			expect(parseOtlpHeaders("=value")).toBeUndefined();
			expect(parseOtlpHeaders("=")).toBeUndefined();
			expect(parseOtlpHeadersWithReason("=value")).toMatchObject({ reason: "empty_name" });
		});

		it("omits when a value is empty", () => {
			expect(parseOtlpHeaders("name=")).toBeUndefined();
			expect(parseOtlpHeadersWithReason("name=")).toMatchObject({ reason: "empty_value" });
		});

		it("omits the entire group when one later item is malformed", () => {
			// A valid first pair must not survive alongside an invalid second item.
			expect(parseOtlpHeaders("X-Good=yes,bad-item")).toBeUndefined();
			expect(parseOtlpHeaders("X-Good=yes,X-Bad=")).toBeUndefined();
		});

		it("omits when a percent escape cannot be decoded", () => {
			for (const raw of [
				"X-Bad=%zz",
				"X-Bad=%2",
				"X-Bad=%",
				"X-Bad=100%",
				"X-Bad=%E0%A4",
				"X-Bad=%FF",
				"X-Bad=a%20b%zz",
			]) {
				expect(parseOtlpHeaders(raw), raw).toBeUndefined();
				expect(parseOtlpHeadersWithReason(raw)?.status, raw).toBe("omitted");
			}
			expect(parseOtlpHeadersWithReason("X-Bad=%zz")).toMatchObject({
				reason: "invalid_percent_encoding",
			});
		});

		it("omits when the decoded value contains a line break", () => {
			for (const raw of [
				"X-Bad=value%0AInjected: yes",
				"X-Bad=value%0d%0aInjected: yes",
				"X-Bad=value\nInjected: yes",
				"X-Bad=value\r\nInjected: yes",
			]) {
				expect(parseOtlpHeaders(raw), raw).toBeUndefined();
				expect(parseOtlpHeadersWithReason(raw)?.status, raw).toBe("omitted");
			}
			expect(parseOtlpHeadersWithReason("X-Bad=value%0A")).toMatchObject({ reason: "line_break" });
		});

		it("omits when the raw string exceeds 8 KiB of UTF-8 bytes", () => {
			const tooLarge = `a=${"x".repeat(OTLP_HEADERS_MAX_UTF8_BYTES - 1)}`;
			expect(Buffer.byteLength(tooLarge, "utf8")).toBeGreaterThan(OTLP_HEADERS_MAX_UTF8_BYTES);
			expect(parseOtlpHeaders(tooLarge)).toBeUndefined();
			expect(parseOtlpHeadersWithReason(tooLarge)).toMatchObject({ reason: "too_large" });
		});

		it("never includes the raw input in the parse result", () => {
			const secret = "SUPERSECRET-TOKEN-123";
			const result = parseOtlpHeadersWithReason(`X-Auth=${secret}%zz`);
			expect(result.status).toBe("omitted");
			expect(JSON.stringify(result)).not.toContain(secret);
		});
	});
});
