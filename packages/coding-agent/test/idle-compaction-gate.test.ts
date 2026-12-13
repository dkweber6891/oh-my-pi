import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PromptCacheStatus } from "../src/modes/view-model/status-line/host";
import { computeIdleCompactionDelayMs, evaluateIdleCompactionGate } from "../src/session/compaction/idle-gate";
import { cfgCompaction, type CompactionSettings } from "../src/session/context-settings";

const persistent = buildModel({
	id: "gpt-5.5",
	name: "Codex",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: null,
	maxTokens: null,
});
const nowMs = 5_000_000;
const settings: CompactionSettings = {
	...cfgCompaction.get(Settings.isolated({})),
	idleEnabled: true,
	idleThresholdTokens: 100,
	idleTimeoutSeconds: 300,
	idleMethodOrder: ["handoff", "shake"],
};
const base = { model: undefined, settings, contextTokens: 100, nowMs };
const timer = { ...base, mode: "idle-timer" } as const;
const resume = { ...base, mode: "cold-resume", isUserTurn: true, lastAssistantTimestamp: nowMs - 300_000 } as const;
const warm: PromptCacheStatus = {
	state: "warm",
	tier: "long",
	touchedAt: nowMs - 400_000,
	cachedTokens: 100,
	nextTokens: 100,
	inferred: false,
};

describe("idle compaction gate", () => {
	for (const input of [timer, resume]) {
		it(`${input.mode} checks settings, persistence, and context size before allowing work`, () => {
			expect(
				evaluateIdleCompactionGate({
					...input,
					settings: { ...settings, idleEnabled: false, idleThresholdTokens: 0 },
				}),
			).toEqual({ shouldRun: false, reason: "disabled" });
			expect(
				evaluateIdleCompactionGate({
					...input,
					model: persistent,
					settings: { ...settings, idleThresholdTokens: 0 },
				}),
			).toEqual({ shouldRun: false, reason: "invalid-threshold" });
			expect(evaluateIdleCompactionGate({ ...input, model: persistent, contextTokens: 99 })).toEqual({
				shouldRun: false,
				reason: "persistent-cache",
			});
			expect(evaluateIdleCompactionGate({ ...input, contextTokens: 99 })).toEqual({
				shouldRun: false,
				reason: "below-threshold",
			});
		});
	}

	it("arms the warm-prefix fallback only when the preferred Spotlight method is unavailable", () => {
		const mixed: CompactionSettings = {
			...settings,
			idleMethodOrder: ["spotlight", "remote"],
			remoteEndpoint: "https://example.test/compact",
		};
		expect(evaluateIdleCompactionGate({ ...timer, settings: mixed })).toEqual({
			shouldRun: false,
			reason: "no-eligible-methods",
		});
		expect(evaluateIdleCompactionGate({ ...timer, settings: mixed, spotlightAvailable: false })).toEqual({
			shouldRun: true,
			mode: "idle-timer",
			methods: ["remote"],
			delayMs: 300_000,
			contextTokens: 100,
			thresholdTokens: 100,
		});
	});

	it("omits unavailable Spotlight from cold-resume methods and skips if that leaves none", () => {
		expect(
			evaluateIdleCompactionGate({
				...resume,
				spotlightAvailable: false,
				settings: { ...settings, idleMethodOrder: ["spotlight", "shake"] },
			}),
		).toEqual({
			shouldRun: true,
			mode: "cold-resume",
			methods: ["shake"],
			coldReason: "idle-timeout",
			contextTokens: 100,
			thresholdTokens: 100,
		});
		expect(
			evaluateIdleCompactionGate({
				...resume,
				spotlightAvailable: false,
				settings: { ...settings, idleMethodOrder: ["spotlight"] },
			}),
		).toEqual({ shouldRun: false, reason: "no-eligible-methods" });
	});

	it("schedules live long entries five seconds before the warmer would refresh, immediately if already due", () => {
		const entry = { tier: "long", touchedAt: nowMs - 100_000, ttlMs: 3_600_000 } as const;
		expect(evaluateIdleCompactionGate({ ...timer, promptCacheEntry: entry })).toMatchObject({
			shouldRun: true,
			delayMs: 3_135_000,
		});
		expect(computeIdleCompactionDelayMs(entry, 300, entry.touchedAt + entry.ttlMs - 1)).toBe(0);
		expect(computeIdleCompactionDelayMs(entry, 300, entry.touchedAt + entry.ttlMs)).toBe(300_000);
	});

	it("clamps the configured delay for short or missing entries", () => {
		expect(computeIdleCompactionDelayMs({ tier: "short", touchedAt: nowMs, ttlMs: 300_000 }, 10, nowMs)).toBe(60_000);
		expect(computeIdleCompactionDelayMs(undefined, 7200, nowMs)).toBe(7_200_000);
		expect(computeIdleCompactionDelayMs(undefined, 86_400, nowMs)).toBe(86_400_000);
		expect(computeIdleCompactionDelayMs(undefined, 100_000, nowMs)).toBe(86_400_000);
	});

	describe("Auto (-1) timing from the model's public cache window", () => {
		const auto: CompactionSettings = { ...settings, idleTimeoutSeconds: -1 };

		it("schedules ahead of a live entry's refresh for both tiers", () => {
			// 90% of 5 minutes is 270s; refresh 270s after the touch, less the 5s lead.
			const short = { tier: "short", touchedAt: nowMs - 100_000, ttlMs: 300_000 } as const;
			expect(computeIdleCompactionDelayMs(short, -1, nowMs)).toBe(165_000);
			const long = { tier: "long", touchedAt: nowMs - 100_000, ttlMs: 3_600_000 } as const;
			expect(computeIdleCompactionDelayMs(long, -1, nowMs)).toBe(3_135_000);
			// A live entry outranks the declared window.
			expect(computeIdleCompactionDelayMs(short, -1, nowMs, { declaredCacheTtlMs: 1_800_000 })).toBe(165_000);
			expect(evaluateIdleCompactionGate({ ...timer, settings: auto, promptCacheEntry: short })).toMatchObject({
				shouldRun: true,
				delayMs: 165_000,
			});
		});

		it("falls back to the declared lifetime without a live entry, then to 300s", () => {
			const expired = { tier: "short", touchedAt: nowMs - 400_000, ttlMs: 300_000 } as const;
			// 30-minute window: refresh at 1620s, less the 5s lead.
			expect(computeIdleCompactionDelayMs(expired, -1, nowMs, { declaredCacheTtlMs: 1_800_000 })).toBe(1_615_000);
			expect(computeIdleCompactionDelayMs(undefined, -1, nowMs, { declaredCacheTtlMs: 300_000 })).toBe(265_000);
			expect(evaluateIdleCompactionGate({ ...timer, settings: auto, declaredCacheTtlMs: 43_200_000 })).toMatchObject(
				{ shouldRun: true, delayMs: 38_875_000 },
			);
			expect(computeIdleCompactionDelayMs(undefined, -1, nowMs)).toBe(300_000);
			expect(computeIdleCompactionDelayMs(expired, 0, nowMs, { declaredCacheTtlMs: 0 })).toBe(300_000);
			expect(evaluateIdleCompactionGate({ ...timer, settings: auto })).toMatchObject({ delayMs: 300_000 });
			// A refresh-missed entry is already known cold even before its nominal TTL lapses:
			// do not fire immediately against it; fall back to the declared/default idle window.
			const missed = { tier: "short", touchedAt: nowMs - 280_000, ttlMs: 300_000, refreshMissed: true } as const;
			expect(computeIdleCompactionDelayMs(missed, -1, nowMs, { declaredCacheTtlMs: 300_000 })).toBe(265_000);
			expect(computeIdleCompactionDelayMs(missed, -1, nowMs)).toBe(300_000);
		});

		it("a pinned per-model delay beats a live long entry; an unpinned explicit one does not", () => {
			const long = { tier: "long", touchedAt: nowMs - 100_000, ttlMs: 3_600_000 } as const;
			expect(computeIdleCompactionDelayMs(long, 600, nowMs, { pinned: true })).toBe(600_000);
			expect(computeIdleCompactionDelayMs(long, 600, nowMs)).toBe(3_135_000);
			const pinned: CompactionSettings = { ...settings, idleTimeoutSeconds: 120, idleTimeoutPinned: true };
			expect(evaluateIdleCompactionGate({ ...timer, settings: pinned, promptCacheEntry: long })).toMatchObject({
				shouldRun: true,
				delayMs: 120_000,
			});
		});

		it("a per-model off entry disables idle compaction", () => {
			const off: CompactionSettings = { ...settings, idleEnabled: false };
			expect(evaluateIdleCompactionGate({ ...timer, settings: off })).toEqual({
				shouldRun: false,
				reason: "disabled",
			});
			expect(evaluateIdleCompactionGate({ ...resume, settings: off })).toEqual({
				shouldRun: false,
				reason: "disabled",
			});
		});

		it("cold resume waits out the declared lifetime, else 300s", () => {
			const input = { ...resume, settings: auto, declaredCacheTtlMs: 1_800_000 };
			expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: nowMs - 1_799_999 })).toEqual({
				shouldRun: false,
				reason: "below-timeout",
			});
			expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: nowMs - 1_800_000 })).toMatchObject({
				shouldRun: true,
				coldReason: "idle-timeout",
			});
			const undeclared = { ...resume, settings: auto };
			expect(evaluateIdleCompactionGate({ ...undeclared, lastAssistantTimestamp: nowMs - 299_999 })).toEqual({
				shouldRun: false,
				reason: "below-timeout",
			});
			expect(evaluateIdleCompactionGate(undeclared)).toMatchObject({ shouldRun: true, coldReason: "idle-timeout" });
			// An explicit timeout ignores the declared lifetime.
			expect(evaluateIdleCompactionGate({ ...resume, declaredCacheTtlMs: 1_800_000 })).toMatchObject({
				shouldRun: true,
				coldReason: "idle-timeout",
			});
		});
	});

	it("skips non-user turns and still-warm entries even after the timeout", () => {
		expect(evaluateIdleCompactionGate({ ...resume, isUserTurn: false })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
		for (const inferred of [false, true]) {
			expect(evaluateIdleCompactionGate({ ...resume, promptCacheStatus: { ...warm, inferred } })).toEqual({
				shouldRun: false,
				reason: "cache-warm",
			});
		}
	});

	for (const reason of [{ kind: "expired", at: nowMs }, { kind: "refresh-missed" }] as const) {
		it(`uses ${reason.kind} as a cold trigger without a last-assistant timestamp`, () => {
			expect(
				evaluateIdleCompactionGate({
					...resume,
					lastAssistantTimestamp: undefined,
					promptCacheStatus: { ...warm, state: "cold", reason },
				}),
			).toMatchObject({ shouldRun: true, coldReason: reason.kind });
		});
	}

	it("runs a switched submission below the idle threshold once the model's own compaction trigger is crossed", () => {
		const under = { ...resume, contextTokens: 99, compactionTriggerTokens: 50 };
		expect(evaluateIdleCompactionGate({ ...under, modelSwitched: true })).toMatchObject({
			shouldRun: true,
			methods: ["shake"],
			coldReason: "model-switch",
			thresholdTokens: 50,
		});
		expect(evaluateIdleCompactionGate(under)).toEqual({ shouldRun: false, reason: "below-threshold" });
	});

	it("runs only prefix-free methods on a switched user submission, even before a persistent target has cached anything", () => {
		const switched = { ...resume, model: persistent, lastAssistantTimestamp: nowMs, modelSwitched: true };
		expect(evaluateIdleCompactionGate(switched)).toMatchObject({
			shouldRun: true,
			methods: ["shake"],
			coldReason: "model-switch",
		});
		expect(evaluateIdleCompactionGate({ ...switched, promptCacheStatus: warm })).toEqual({
			shouldRun: false,
			reason: "cache-warm",
		});
		expect(evaluateIdleCompactionGate({ ...switched, promptCacheStatus: { ...warm, inferred: true } })).toMatchObject(
			{
				shouldRun: true,
				coldReason: "model-switch",
			},
		);
		expect(evaluateIdleCompactionGate({ ...switched, contextTokens: 99 })).toEqual({
			shouldRun: false,
			reason: "below-threshold",
		});
		expect(evaluateIdleCompactionGate({ ...switched, model: undefined, isUserTurn: false })).toEqual({
			shouldRun: false,
			reason: "not-user-turn",
		});
		expect(
			evaluateIdleCompactionGate({ ...switched, settings: { ...settings, idleMethodOrder: ["handoff"] } }),
		).toEqual({ shouldRun: false, reason: "no-eligible-methods" });
	});

	const modelSwitch: PromptCacheStatus = { ...warm, state: "cold", reason: { kind: "model", from: "old", to: "new" } };
	for (const promptCacheStatus of [modelSwitch, undefined]) {
		it(`${promptCacheStatus ? "a stale model cache mismatch" : "an unknown cache status"} alone requires a full idle interval`, () => {
			const input = { ...resume, promptCacheStatus };
			expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: undefined })).toEqual({
				shouldRun: false,
				reason: "below-timeout",
			});
			expect(evaluateIdleCompactionGate({ ...input, lastAssistantTimestamp: nowMs - 299_999 })).toEqual({
				shouldRun: false,
				reason: "below-timeout",
			});
			expect(evaluateIdleCompactionGate(input)).toMatchObject({ shouldRun: true, coldReason: "idle-timeout" });
		});
	}
});
