import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	applyModelIdleTimeout,
	matchModelIdleTimeout,
	parseModelIdleTimeoutEntry,
	validateModelIdleTimeouts,
} from "../src/config/idle-compaction-timeout";
import { cfgCompaction, type CompactionSettings } from "../src/session/context-settings";
import { resolveModelCompactionSettings } from "../src/session/model-compaction-threshold";

const sonnet = { provider: "anthropic", id: "claude-sonnet-4-5" };

describe("compaction.modelIdleTimeouts entries", () => {
	it("parses auto, off, whole seconds and durations", () => {
		expect(parseModelIdleTimeoutEntry("auto")).toEqual({ mode: "auto" });
		expect(parseModelIdleTimeoutEntry("AUTO")).toEqual({ mode: "auto" });
		expect(parseModelIdleTimeoutEntry("Off")).toEqual({ mode: "off" });
		expect(parseModelIdleTimeoutEntry(1800)).toEqual({ mode: "seconds", seconds: 1800 });
		expect(parseModelIdleTimeoutEntry("90s")).toEqual({ mode: "seconds", seconds: 90 });
		expect(parseModelIdleTimeoutEntry("5M")).toEqual({ mode: "seconds", seconds: 300 });
		expect(parseModelIdleTimeoutEntry("30m")).toEqual({ mode: "seconds", seconds: 1800 });
		expect(parseModelIdleTimeoutEntry("1h")).toEqual({ mode: "seconds", seconds: 3600 });
		expect(parseModelIdleTimeoutEntry("12h")).toEqual({ mode: "seconds", seconds: 43_200 });
		expect(parseModelIdleTimeoutEntry("24h")).toEqual({ mode: "seconds", seconds: 86_400 });
	});

	it("rejects values outside [60, 86400] seconds and malformed values", () => {
		for (const entry of [59, 86_401, 0, -1, 120.5, "59s", "25h", "1d", "30", "30 m", "m30", "", true, [60], {}]) {
			expect(parseModelIdleTimeoutEntry(entry)).toBeUndefined();
		}
		expect(parseModelIdleTimeoutEntry(60)).toEqual({ mode: "seconds", seconds: 60 });
		expect(parseModelIdleTimeoutEntry(86_400)).toEqual({ mode: "seconds", seconds: 86_400 });
	});

	it("validates the map, dropping null entries and naming the setting in errors", () => {
		expect(validateModelIdleTimeouts({ "anthropic/*": "auto", "openai/gpt-5.6": "30m", "deepseek/*": null })).toEqual(
			{
				"anthropic/*": { mode: "auto" },
				"openai/gpt-5.6": { mode: "seconds", seconds: 1800 },
			},
		);
		expect(validateModelIdleTimeouts(undefined)).toEqual({});
		expect(validateModelIdleTimeouts(null)).toEqual({});
		expect(() => validateModelIdleTimeouts(["anthropic/*"])).toThrow(
			"Invalid compaction.modelIdleTimeouts: expected a map of model selector to idle timeout, got an array.",
		);
		expect(() => validateModelIdleTimeouts({ "anthropic/claude-sonnet-4-5": 30 })).toThrow(
			/^Invalid compaction\.modelIdleTimeouts\.anthropic\/claude-sonnet-4-5: expected "auto", "off", whole seconds in \[60, 86400\].*got 30\.$/,
		);
		expect(() => validateModelIdleTimeouts({ "anthropic/x": "2d" })).toThrow('got "2d".');
		for (const key of ["anthropic", "/model", "anthropic/", "anthropic/*/x", "*"]) {
			expect(() => validateModelIdleTimeouts({ [key]: "auto" })).toThrow(
				`Invalid compaction.modelIdleTimeouts key "${key}"`,
			);
		}
	});

	it("matches an exact selector over the longest prefix", () => {
		const raw = { "anthropic/*": "off", "anthropic/claude-*": "1h", "anthropic/claude-sonnet-4-5": "auto" };
		expect(matchModelIdleTimeout(raw, sonnet)).toEqual({
			key: "anthropic/claude-sonnet-4-5",
			timeout: { mode: "auto" },
		});
		expect(matchModelIdleTimeout(raw, { provider: "anthropic", id: "claude-opus-4-6" })).toEqual({
			key: "anthropic/claude-*",
			timeout: { mode: "seconds", seconds: 3600 },
		});
		expect(matchModelIdleTimeout(raw, { provider: "anthropic", id: "other" })).toEqual({
			key: "anthropic/*",
			timeout: { mode: "off" },
		});
		expect(matchModelIdleTimeout(raw, { provider: "openai", id: "gpt-5.6" })).toBeUndefined();
		expect(matchModelIdleTimeout(undefined, sonnet)).toBeUndefined();
	});
});

describe("applyModelIdleTimeout", () => {
	const settings: CompactionSettings = { ...cfgCompaction.get(Settings.isolated({})), idleTimeoutSeconds: 600 };

	it("disables, pins or returns to Auto for the matching model, and leaves others untouched", () => {
		expect(applyModelIdleTimeout(settings, { "anthropic/*": "off" }, sonnet)).toMatchObject({
			idleEnabled: false,
			idleTimeoutSeconds: 600,
		});
		expect(applyModelIdleTimeout(settings, { "anthropic/*": "30m" }, sonnet)).toMatchObject({
			idleTimeoutSeconds: 1800,
			idleTimeoutPinned: true,
		});
		expect(applyModelIdleTimeout(settings, { "anthropic/*": "auto" }, sonnet)).toMatchObject({
			idleTimeoutSeconds: -1,
			idleTimeoutPinned: false,
		});
		expect(applyModelIdleTimeout(settings, { "openai/*": "off" }, sonnet)).toBe(settings);
		expect(applyModelIdleTimeout(settings, { "anthropic/*": "off" }, undefined)).toBe(settings);
	});

	it("returns the same object per settings snapshot and entry", () => {
		const raw = { "anthropic/*": "12h" };
		const first = applyModelIdleTimeout(settings, raw, sonnet);
		expect(applyModelIdleTimeout(settings, raw, { provider: "anthropic", id: "claude-opus-4-6" })).toBe(first);
		expect(first).not.toBe(settings);
	});

	it("applies through resolveModelCompactionSettings", () => {
		const scope = Settings.isolated({
			"compaction.idleTimeoutSeconds": 300,
			"compaction.modelIdleTimeouts": { "anthropic/claude-sonnet-4-5": "90s" },
		});
		expect(resolveModelCompactionSettings(scope, sonnet)).toMatchObject({
			idleTimeoutSeconds: 90,
			idleTimeoutPinned: true,
		});
		expect(resolveModelCompactionSettings(scope, { provider: "openai", id: "gpt-5.6" })).toMatchObject({
			idleTimeoutSeconds: 300,
		});
		expect(cfgCompaction.get(Settings.isolated({})).idleTimeoutSeconds).toBe(-1);
	});
});
