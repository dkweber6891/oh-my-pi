/**
 * Subagent quota-aware routing: the reserve margin subagents use, whether they
 * hand an exhausted task back to the parent, and the spawn-time preflight that
 * refuses a spawn whose every eligible model is inside the reserve or depleted.
 */
import type { Model, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import type { OAuthAccountPools } from "../config/account-pools";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
} from "../config/model-resolver";
import { formatModelSelectorValue } from "../config/model-selector";
import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import subagentQuotaHandbackPrompt from "../prompts/tools/subagent-quota-handback.md" with { type: "text" };
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "../session/retry-fallback-chains";
import { describeUsageFallback } from "../session/retry-fallback-reason";
import {
	cfgRetryFallbackChains,
	cfgRetryModelFallback,
	cfgRetryUsageAwareFallback,
	cfgRetryUsageReservePct,
} from "../session/settings";
import { createSubagentModelGuard } from "./model-approval";
import { cfgTaskQuotaExhaustedPolicy, cfgTaskUsageReservePct } from "./settings";

export const USAGE_PREFLIGHT_BLOCKED_PREFIX = "Usage preflight blocked:";

export const SUBAGENT_QUOTA_HANDBACK_DIRECTIVE = subagentQuotaHandbackPrompt.trim();

/** Phrase that marks an error as already carrying the hand-back directive. */
const HANDBACK_DIRECTIVE_MARKER = "continue and complete the task directly";

/** Synthetic role key that mirrors the `subagent:<id>` role a spawn installs. */
const PREFLIGHT_ROLE_KEY = "subagent:quota-preflight";

/** A model call refused before dispatch because usage preflight found no spendable quota. */
export class UsagePreflightBlockedError extends Error {
	constructor(message: string) {
		super(
			message.startsWith(USAGE_PREFLIGHT_BLOCKED_PREFIX) ? message : `${USAGE_PREFLIGHT_BLOCKED_PREFIX} ${message}`,
		);
		this.name = "UsagePreflightBlockedError";
	}
}

/** Reserve margin (%) subagents use: `task.usageReservePct` when set, else `retry.usageReservePct`. */
export function resolveSubagentUsageReservePct(settings: Settings): number {
	const taskReserve = cfgTaskUsageReservePct.get(settings);
	const reserve = taskReserve >= 0 ? taskReserve : cfgRetryUsageReservePct.get(settings);
	return Number.isFinite(reserve) ? Math.min(99, Math.max(0, reserve)) : 0;
}

/** Usage-aware fallback is on for subagents globally or through an explicit subagent reserve margin. */
export function isSubagentUsageAwareFallbackEnabled(settings: Settings): boolean {
	return cfgRetryUsageAwareFallback.get(settings) || cfgTaskUsageReservePct.get(settings) >= 0;
}

/** `task.quotaExhaustedPolicy: "parent"` — exhausted subagents hand their task back to the parent. */
export function isSubagentQuotaExhaustedHandbackEnabled(settings: Settings): boolean {
	return cfgTaskQuotaExhaustedPolicy.get(settings) === "parent";
}

/** Appends the hand-back directive to a subagent error once. */
export function appendSubagentQuotaHandbackHint(error: string): string {
	if (error.includes(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE) || error.includes(HANDBACK_DIRECTIVE_MARKER)) return error;
	return `${error.trim()}\n${SUBAGENT_QUOTA_HANDBACK_DIRECTIVE}`;
}

export interface SubagentQuotaPreflightCandidateStatus {
	selector: string;
	state: "reserve" | "depleted";
	reason: string;
}

export type SubagentQuotaPreflightResult =
	| { ok: true; selectedModel?: Model; skipped: SubagentQuotaPreflightCandidateStatus[] }
	| { ok: false; message: string; exhausted: SubagentQuotaPreflightCandidateStatus[] };

export interface SubagentSpawnQuotaPreflightOptions {
	settings: Settings;
	modelRegistry: ModelRegistry;
	modelPatterns: string[];
	modelRole?: string;
	perCallModel?: boolean;
	allowedProvider?: string | null;
	/** Per-provider OAuth identity pools (`task.agentAccountPools`) the subagent is restricted to. */
	oauthAccountPools?: OAuthAccountPools;
	signal?: AbortSignal;
}

/**
 * The role chain a single-model subagent inherits: the role's own chain when
 * explicitly configured (an empty list disables fallbacks), else `default`.
 * Mirrors `resolveSubagentInheritedRetryFallbackChain` in the executor.
 */
function inheritedRoleFallbackChain(settings: Settings, role: string | undefined): string[] | undefined {
	const configuredChains = cfgRetryFallbackChains.get(settings);
	const chain = (role !== undefined ? configuredChains?.[role] : undefined) ?? configuredChains?.default;
	if (!Array.isArray(chain) || !chain.every(entry => typeof entry === "string")) return undefined;
	return chain;
}

/** Eligible spawn models in the order a subagent would try them. */
function resolveEligibleCandidates(options: SubagentSpawnQuotaPreflightOptions): Model[] {
	const { settings, modelRegistry, modelPatterns, allowedProvider, perCallModel } = options;
	const disabledProviders = new Set(cfgDisabledProviders.get(settings));
	const guard = createSubagentModelGuard(settings);
	const isEligible = (model: Model): boolean => {
		if (disabledProviders.has(model.provider)) return false;
		if (allowedProvider !== undefined && model.provider !== allowedProvider) return false;
		if (guard) {
			try {
				guard(model);
			} catch {
				return false;
			}
		}
		return modelRegistry.hasConfiguredAuth(model);
	};

	const configuredPatterns = resolveConfiguredModelPatterns(modelPatterns, settings);
	let primary: { index: number; selector: string; model: Model } | undefined;
	for (let index = 0; index < configuredPatterns.length; index += 1) {
		const resolved = resolveModelOverride([configuredPatterns[index]], modelRegistry, settings, {
			exactOnly: perCallModel === true,
		});
		const model = resolved.model;
		if (!model || !isEligible(model)) continue;
		// Canonical `provider/id[:level]` so bare patterns parse as fallback selectors.
		const selector = formatModelSelectorValue(
			formatModelStringWithRouting(model),
			resolved.explicitThinkingLevel ? resolved.thinkingLevel : undefined,
		);
		primary = { index, selector, model };
		break;
	}
	if (!primary) return [];

	const ordered: Model[] = [primary.model];
	if (!perCallModel && cfgRetryModelFallback.get(settings)) {
		const { index: primaryIndex, selector: primarySelector, model: primaryModel } = primary;
		// Remaining explicit patterns form the `subagent:<id>` role chain (matching
		// `installSubagentRetryFallbackChain` and deferred startup in `sdk.ts`); a
		// single model inherits its role (or default) chain, and a collapsed
		// multi-pattern installs no synthetic role.
		const tailSelectors: string[] = [];
		const seenTail = new Set<string>([primarySelector]);
		for (const pattern of configuredPatterns.slice(primaryIndex + 1)) {
			const resolved = resolveModelOverride([pattern], modelRegistry, settings);
			if (!resolved.model) continue;
			if (disabledProviders.has(resolved.model.provider)) continue;
			if (allowedProvider !== undefined && resolved.model.provider !== allowedProvider) continue;
			const selector = formatModelSelectorValue(
				formatModelStringWithRouting(resolved.model),
				resolved.explicitThinkingLevel ? resolved.thinkingLevel : undefined,
			);
			if (seenTail.has(selector)) continue;
			seenTail.add(selector);
			tailSelectors.push(selector);
		}
		const roleChain =
			tailSelectors.length > 0
				? tailSelectors
				: configuredPatterns.length === 1
					? inheritedRoleFallbackChain(
							settings,
							options.modelRole ?? resolveExplicitModelRole(modelPatterns, settings),
						)
					: undefined;
		// One context mirrors runtime lookup: model-keyed and provider-wildcard
		// chains outrank the installed role chain, which outranks `default`.
		const chains = getRetryFallbackChains(settings);
		const context: RetryFallbackResolutionContext = {
			chains: roleChain !== undefined ? { ...chains, [PREFLIGHT_ROLE_KEY]: roleChain } : chains,
			getModelRole: key => (key === PREFLIGHT_ROLE_KEY ? primarySelector : settings.getModelRole(key)),
			modelLookup: modelRegistry,
		};
		const chainKey = resolveRetryFallbackChainKey(
			context,
			primarySelector,
			primaryModel,
			roleChain !== undefined ? PREFLIGHT_ROLE_KEY : undefined,
		);
		if (chainKey) {
			for (const candidate of findRetryFallbackCandidates(context, chainKey, primarySelector, primaryModel)) {
				const model = resolveModelOverride([candidate.raw], modelRegistry, settings).model;
				if (model) ordered.push(model);
			}
		}
	}

	const seen = new Set<string>();
	const eligible: Model[] = [];
	for (const model of ordered) {
		const key = formatModelStringWithRouting(model);
		if (seen.has(key)) continue;
		seen.add(key);
		if (isEligible(model)) eligible.push(model);
	}
	return eligible;
}

/**
 * Spawn-time check for `task.quotaExhaustedPolicy: "parent"`: walks the eligible
 * models (primary, then fallbacks) and refuses the spawn only when every checked
 * one is inside the reserve margin or depleted. Unknown usage and probe failures
 * fail open.
 */
export async function checkSubagentSpawnQuotaPreflight(
	options: SubagentSpawnQuotaPreflightOptions,
): Promise<SubagentQuotaPreflightResult> {
	const { settings, modelRegistry, signal } = options;
	if (!isSubagentUsageAwareFallbackEnabled(settings) || !isSubagentQuotaExhaustedHandbackEnabled(settings)) {
		return { ok: true, skipped: [] };
	}
	const candidates = resolveEligibleCandidates(options);
	if (candidates.length === 0) return { ok: true, skipped: [] };

	const reservePct = resolveSubagentUsageReservePct(settings);
	const reserveFraction = reservePct / 100;
	const walkFallbacks = !options.perCallModel && cfgRetryModelFallback.get(settings);
	const skipped: SubagentQuotaPreflightCandidateStatus[] = [];
	for (const candidate of candidates) {
		signal?.throwIfAborted();
		let health: ModelUsageHealth;
		try {
			const pools = options.oauthAccountPools;
			health = await modelRegistry.authStorage.health.model(candidate.provider, {
				modelId: candidate.id,
				baseUrl: candidate.baseUrl,
				allowedIdentityKeys:
					pools && Object.hasOwn(pools, candidate.provider) ? pools[candidate.provider] : undefined,
				reserveFraction,
				signal,
			});
		} catch (error) {
			if (signal?.aborted) throw error;
			return { ok: true, selectedModel: candidate, skipped };
		}
		if (health.state === "healthy" || health.state === "unknown") {
			return { ok: true, selectedModel: candidate, skipped };
		}
		skipped.push({
			selector: formatModelStringWithRouting(candidate),
			state: health.state,
			reason: describeUsageFallback(health, reservePct),
		});
		if (!walkFallbacks) break;
	}
	if (skipped.length === 0) return { ok: true, skipped };
	const details = skipped.map(status => `${status.selector}: ${status.reason}`).join("; ");
	return {
		ok: false,
		message: `Subagent quota threshold reached for all eligible models (${details}). ${SUBAGENT_QUOTA_HANDBACK_DIRECTIVE}`,
		exhausted: skipped,
	};
}
