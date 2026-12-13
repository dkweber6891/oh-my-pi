import { isRecord } from "@oh-my-pi/pi-utils";

/** Idle compaction delay when neither a setting nor the model's public cache window decides it. */
export const IDLE_COMPACTION_DEFAULT_SECONDS = 300;
/** Shortest configured idle interval, independent of cache expiry. */
export const IDLE_COMPACTION_MIN_SECONDS = 60;
/** Longest configured idle interval (one day). */
export const IDLE_COMPACTION_MAX_SECONDS = 86_400;

/**
 * One `compaction.modelIdleTimeouts` entry: `"auto"` (time idle compaction from
 * the model's public prompt-cache window), `"off"` (no idle compaction for the
 * model), a whole number of seconds (`1800`) or a duration (`"90s"`, `"30m"`,
 * `"12h"`) within [{@link IDLE_COMPACTION_MIN_SECONDS}, {@link IDLE_COMPACTION_MAX_SECONDS}].
 * `null` clears an entry inherited from a lower-priority settings layer.
 */
export type ModelIdleTimeoutOverride = number | string | null;

/** A parsed `compaction.modelIdleTimeouts` entry. */
export type ParsedModelIdleTimeout = { mode: "auto" } | { mode: "off" } | { mode: "seconds"; seconds: number };

/** The settings fields a `compaction.modelIdleTimeouts` entry rewrites. */
export interface IdleTimeoutSettings {
	idleEnabled: boolean;
	idleTimeoutSeconds: number;
	/** Set by a per-model seconds entry: the delay wins even over a live cache entry's refresh timing. */
	idleTimeoutPinned?: boolean;
}

const SETTING_ID = "compaction.modelIdleTimeouts";
const DURATION_PATTERN = /^(\d+)([smh])$/i;
const DURATION_SCALE: Record<string, number> = { s: 1, m: 60, h: 3600 };
const AUTO: ParsedModelIdleTimeout = { mode: "auto" };
const OFF: ParsedModelIdleTimeout = { mode: "off" };

function inRange(seconds: number): boolean {
	return (
		Number.isSafeInteger(seconds) && seconds >= IDLE_COMPACTION_MIN_SECONDS && seconds <= IDLE_COMPACTION_MAX_SECONDS
	);
}

/** One persisted `compaction.modelIdleTimeouts` value as its parsed form; undefined when invalid (or `null`). */
export function parseModelIdleTimeoutEntry(entry: unknown): ParsedModelIdleTimeout | undefined {
	if (typeof entry === "number") return inRange(entry) ? { mode: "seconds", seconds: entry } : undefined;
	if (typeof entry !== "string") return undefined;
	const text = entry.trim().toLowerCase();
	if (text === "auto") return AUTO;
	if (text === "off") return OFF;
	const match = DURATION_PATTERN.exec(text);
	if (!match) return undefined;
	const seconds = Number(match[1]) * DURATION_SCALE[match[2]];
	return inRange(seconds) ? { mode: "seconds", seconds } : undefined;
}

function checkModelKey(key: string): string | undefined {
	const star = key.indexOf("*");
	if (star !== -1 && star !== key.length - 1) return "`*` is only allowed as the last character";
	const slash = key.indexOf("/");
	if (slash <= 0 || slash === key.length - 1) return "expected `provider/model-id` or a `provider/…*` prefix";
	return undefined;
}

/**
 * Validate `compaction.modelIdleTimeouts`: keys are an exact `provider/model-id`
 * or a `*`-terminated prefix of one (`anthropic/*`, `openrouter/anthropic/*`);
 * `null` entries are dropped.
 */
export function validateModelIdleTimeouts(value: unknown): Record<string, ParsedModelIdleTimeout> {
	if (value === undefined || value === null) return {};
	if (!isRecord(value)) {
		const received = Array.isArray(value) ? "an array" : `a ${typeof value}`;
		throw new Error(`Invalid ${SETTING_ID}: expected a map of model selector to idle timeout, got ${received}.`);
	}
	const timeouts: Record<string, ParsedModelIdleTimeout> = {};
	for (const [key, entry] of Object.entries(value)) {
		const keyError = checkModelKey(key);
		if (keyError) throw new Error(`Invalid ${SETTING_ID} key "${key}": ${keyError}.`);
		if (entry === null) continue;
		const parsed = parseModelIdleTimeoutEntry(entry);
		if (!parsed) {
			const received = Array.isArray(entry) ? "an array" : typeof entry === "string" ? `"${entry}"` : String(entry);
			throw new Error(
				`Invalid ${SETTING_ID}.${key}: expected "auto", "off", whole seconds in [${IDLE_COMPACTION_MIN_SECONDS}, ${IDLE_COMPACTION_MAX_SECONDS}] (e.g. 1800) or a duration in that range (e.g. "90s", "30m", "12h"), got ${received}.`,
			);
		}
		timeouts[key] = parsed;
	}
	return timeouts;
}

/** The `compaction.modelIdleTimeouts` entry governing one model. */
export interface ModelIdleTimeoutMatch {
	/** The entry's key: the exact `provider/model-id`, or the longest matching `…*` prefix. */
	key: string;
	timeout: ParsedModelIdleTimeout;
}

const parsedModelIdleTimeouts = new WeakMap<object, Record<string, ParsedModelIdleTimeout>>();

function modelIdleTimeoutsOf(raw: unknown): Record<string, ParsedModelIdleTimeout> {
	if (!isRecord(raw)) return {};
	let parsed = parsedModelIdleTimeouts.get(raw);
	if (!parsed) {
		parsed = validateModelIdleTimeouts(raw);
		parsedModelIdleTimeouts.set(raw, parsed);
	}
	return parsed;
}

/**
 * The `compaction.modelIdleTimeouts` entry for `model`: an exact `provider/model-id`
 * key wins, else the longest `*`-terminated prefix matching it.
 */
export function matchModelIdleTimeout(
	raw: unknown,
	model: { provider: string; id: string },
): ModelIdleTimeoutMatch | undefined {
	const timeouts = modelIdleTimeoutsOf(raw);
	const selector = `${model.provider}/${model.id}`;
	if (Object.hasOwn(timeouts, selector)) return { key: selector, timeout: timeouts[selector] };
	let best: ModelIdleTimeoutMatch | undefined;
	for (const key in timeouts) {
		if (!key.endsWith("*") || !selector.startsWith(key.slice(0, -1))) continue;
		if (!best || key.length > best.key.length) best = { key, timeout: timeouts[key] };
	}
	return best;
}

function applyParsedIdleTimeout<T extends IdleTimeoutSettings>(settings: T, timeout: ParsedModelIdleTimeout): T {
	switch (timeout.mode) {
		case "off":
			return { ...settings, idleEnabled: false };
		case "auto":
			return { ...settings, idleTimeoutSeconds: -1, idleTimeoutPinned: false };
		case "seconds":
			return { ...settings, idleTimeoutSeconds: timeout.seconds, idleTimeoutPinned: true };
	}
}

const appliedIdleTimeouts = new WeakMap<object, Map<string, { timeout: ParsedModelIdleTimeout; applied: object }>>();

/**
 * `settings` with the `compaction.modelIdleTimeouts` entry governing `model`
 * applied: `"off"` disables idle compaction, `"auto"` times it from the model's
 * public cache window, and a seconds entry pins the delay. The same object when
 * no entry applies; results are cached per settings snapshot.
 */
export function applyModelIdleTimeout<T extends IdleTimeoutSettings>(
	settings: T,
	raw: unknown,
	model: { provider: string; id: string } | null | undefined,
): T {
	if (!model) return settings;
	const match = matchModelIdleTimeout(raw, model);
	if (!match) return settings;
	let byKey = appliedIdleTimeouts.get(settings);
	if (!byKey) {
		byKey = new Map();
		appliedIdleTimeouts.set(settings, byKey);
	}
	const cached = byKey.get(match.key);
	if (cached?.timeout === match.timeout) return cached.applied as T;
	const applied = applyParsedIdleTimeout(settings, match.timeout);
	byKey.set(match.key, { timeout: match.timeout, applied });
	return applied;
}
