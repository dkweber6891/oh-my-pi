import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	cfgRetryFallbackChains,
	cfgRetryUsageAwareFallback,
	cfgRetryUsageReservePct,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import {
	checkSubagentSpawnQuotaPreflight,
	SUBAGENT_QUOTA_HANDBACK_DIRECTIVE,
	UsagePreflightBlockedError,
} from "@oh-my-pi/pi-coding-agent/task/quota-preflight";
import { cfgTaskUsageReservePct } from "@oh-my-pi/pi-coding-agent/task/settings";
import {
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentRequest,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { bareSessionOptions } from "./helpers/sdk-bare-session";
import {
	account,
	GPT4O,
	HAIKU,
	lastAssistant,
	MINI,
	type RetryFallbackHarness,
	SONNET,
	sel,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

/**
 * Contract: subagent quota-aware fallback and parent hand-back.
 *
 * `task.usageReservePct` gives subagents their own reserve margin (and turns on usage-aware
 * fallback for them); `task.quotaExhaustedPolicy: "parent"` makes a subagent whose primary and
 * every eligible fallback sit at the reserve or are depleted stop with
 * {@link SUBAGENT_QUOTA_HANDBACK_DIRECTIVE} instead of spending reserve quota — at spawn time,
 * at session startup, and before each turn. Main sessions keep their existing reserve policy.
 */

type UsageState = ModelUsageHealth["state"];

const HANDBACK = { "task.usageReservePct": 10, "task.quotaExhaustedPolicy": "parent" };

function health(state: UsageState): ModelUsageHealth {
	if (state === "unknown") return { state, accounts: [] };
	const remainingFraction = state === "healthy" ? 0.8 : state === "reserve" ? 0.08 : 0;
	return { state, accounts: [account(1, state, { remainingFraction })] };
}

/** Stubs usage health per `provider/id` (default healthy); returns the spy and the selectors probed, in order. */
function stubUsage(h: RetryFallbackHarness, states: Readonly<Record<string, UsageState>>) {
	const probed: string[] = [];
	const spy = vi.spyOn(h.authStorage.health, "model").mockImplementation(async (provider, options) => {
		const selector = `${provider}/${options.modelId ?? ""}`;
		probed.push(selector);
		return health(states[selector] ?? "healthy");
	});
	return { spy, probed };
}

/** `assertDispatchModel` that rejects `blocked` the way `task.blockedRoutes` does. */
function rejectDispatchOf(blocked: string): (model: Model) => void {
	return model => {
		if (sel(model) === blocked) throw new Error(`Subagent route for ${blocked} is blocked by task.blockedRoutes.`);
	};
}

const h = useRetryFallbackHarness();

describe("task.usageReservePct setting and subagent settings overlay", () => {
	it.each([-2, -0.5, 100, Number.NaN])("rejects %p", value => {
		expect(() => cfgTaskUsageReservePct.override(Settings.isolated(), value)).toThrow("Invalid task.usageReservePct");
	});

	it.each([-1, 0, 20, 99])("accepts %p", value => {
		const settings = Settings.isolated();
		cfgTaskUsageReservePct.override(settings, value);
		expect(cfgTaskUsageReservePct.get(settings)).toBe(value);
	});

	it("inherits the parent's retry usage policy by default", () => {
		const parent = Settings.isolated({ "retry.usageAwareFallback": false, "retry.usageReservePct": 15 });
		const child = createSubagentSettings(parent);
		expect(cfgRetryUsageAwareFallback.get(child)).toBe(false);
		expect(cfgRetryUsageReservePct.get(child)).toBe(15);
	});

	it("overlays a subagent reserve and enables usage-aware fallback even when the parent disables it", () => {
		const parent = Settings.isolated({
			"retry.usageAwareFallback": false,
			"retry.usageReservePct": 15,
			"task.usageReservePct": 20,
		});
		const child = createSubagentSettings(parent);
		expect(cfgRetryUsageAwareFallback.get(child)).toBe(true);
		expect(cfgRetryUsageReservePct.get(child)).toBe(20);
		// The parent keeps its own policy.
		expect(cfgRetryUsageAwareFallback.get(parent)).toBe(false);
		expect(cfgRetryUsageReservePct.get(parent)).toBe(15);
	});

	it("lets a per-spawn override win over task.usageReservePct", () => {
		const parent = Settings.isolated({ "task.usageReservePct": 20 });
		const child = createSubagentSettings(parent, { "retry.usageReservePct": 5 });
		expect(cfgRetryUsageReservePct.get(child)).toBe(5);
		expect(cfgRetryUsageAwareFallback.get(child)).toBe(true);
	});
});

describe("checkSubagentSpawnQuotaPreflight", () => {
	const preflight = (
		settings: Readonly<Record<string, unknown>>,
		extra: { modelPatterns?: string[]; modelRole?: string; perCallModel?: boolean } = {},
	) =>
		checkSubagentSpawnQuotaPreflight({
			settings: Settings.isolated({ ...HANDBACK, "retry.fallbackChains": { default: [MINI] }, ...settings }),
			modelRegistry: h.registry,
			modelPatterns: [SONNET],
			...extra,
		});

	it("selects a healthy fallback when the primary sits inside the subagent reserve", async () => {
		const { spy } = stubUsage(h, { [SONNET]: "reserve" });
		const result = await preflight({});
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error("expected ok");
		expect(result.selectedModel && sel(result.selectedModel)).toBe(MINI);
		expect(result.skipped).toEqual([{ selector: SONNET, state: "reserve", reason: expect.any(String) }]);
		// The probe uses `task.usageReservePct` (10%), not the retry default.
		expect(spy.mock.calls[0]?.[1].reserveFraction).toBe(0.1);
	});

	it("never selects a fallback on task.blockedRoutes and hands back instead", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "reserve" });
		const result = await preflight({ "task.blockedRoutes": ["openai"] });
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("expected refusal");
		expect(result.message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(probed).toEqual([SONNET]);
	});

	it.each([
		["reserve", "reserve"],
		["reserve", "depleted"],
		["depleted", "depleted"],
	] as const)("refuses when the primary is %s and the fallback is %s", async (primary, fallback) => {
		stubUsage(h, { [SONNET]: primary, [MINI]: fallback });
		const result = await preflight({});
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("expected refusal");
		expect(result.message).toContain(SONNET);
		expect(result.message).toContain(MINI);
		expect(result.message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(result.exhausted.map(status => [status.selector, status.state])).toEqual([
			[SONNET, primary],
			[MINI, fallback],
		]);
	});

	it("fails open on unknown usage", async () => {
		stubUsage(h, { [SONNET]: "unknown" });
		const result = await preflight({});
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error("expected ok");
		expect(result.selectedModel && sel(result.selectedModel)).toBe(SONNET);
	});

	it("fails open when the usage probe throws", async () => {
		vi.spyOn(h.authStorage.health, "model").mockRejectedValue(new Error("usage endpoint unreachable"));
		expect((await preflight({})).ok).toBe(true);
	});

	it("never substitutes a fallback for a per-call model", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "reserve" });
		const result = await preflight({}, { perCallModel: true });
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error("expected refusal");
		expect(result.message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(probed).toEqual([SONNET]);
	});

	it("keeps an explicitly emptied role chain empty instead of inheriting the default chain", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "reserve" });
		const result = await preflight({ "retry.fallbackChains": { task: [], default: [MINI] } }, { modelRole: "task" });
		expect(result.ok).toBe(false);
		expect(probed).toEqual([SONNET]);
	});

	it("resolves inherited fallbacks for a bare (provider-less) primary pattern", async () => {
		stubUsage(h, { [SONNET]: "reserve" });
		const result = await checkSubagentSpawnQuotaPreflight({
			settings: Settings.isolated({ ...HANDBACK, "retry.fallbackChains": { default: [MINI] } }),
			modelRegistry: h.registry,
			modelPatterns: [SONNET.slice(SONNET.indexOf("/") + 1)],
		});
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error("expected ok");
		expect(result.selectedModel && sel(result.selectedModel)).toBe(MINI);
	});

	it("lets an exact model-keyed chain shadow the inherited default chain", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "reserve", [GPT4O]: "reserve" });
		const result = await preflight({ "retry.fallbackChains": { default: [MINI], [SONNET]: [GPT4O] } });
		expect(result.ok).toBe(false);
		// MINI is unreachable at runtime: the model-keyed chain wins over the role chain.
		expect(probed).toEqual([SONNET, GPT4O]);
	});

	it("lets an exact model-keyed chain shadow the multi-pattern tail in spawn preflight", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "depleted", [GPT4O]: "depleted" });
		const result = await preflight(
			{ "retry.fallbackChains": { [SONNET]: [GPT4O] } },
			{ modelPatterns: [SONNET, MINI] },
		);
		expect(result.ok).toBe(false);
		// Exact `SONNET -> [GPT4O]` outranks the `subagent:<id>` role chain `[MINI]`.
		expect(probed).toEqual([SONNET, GPT4O]);
	});

	it("selects a healthy exact model-keyed fallback over a depleted multi-pattern tail", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "depleted", [MINI]: "depleted" });
		const result = await preflight(
			{ "retry.fallbackChains": { [SONNET]: [GPT4O] } },
			{ modelPatterns: [SONNET, MINI] },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error("expected ok");
		expect(result.selectedModel && sel(result.selectedModel)).toBe(GPT4O);
		expect(probed).toEqual([SONNET, GPT4O]);
	});

	it("falls back to the second pattern as primary when the first lacks auth", async () => {
		vi.spyOn(h.registry, "hasConfiguredAuth").mockImplementation(model => sel(model) !== SONNET);
		const { probed } = stubUsage(h, { [SONNET]: "depleted", [GPT4O]: "depleted" });
		const result = await preflight(
			{ "retry.fallbackChains": { [SONNET]: [GPT4O] } },
			{ modelPatterns: [SONNET, MINI] },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error("expected ok");
		expect(result.selectedModel && sel(result.selectedModel)).toBe(MINI);
		expect(probed).toEqual([MINI]);
	});

	it("walks the multi-pattern tail ahead of default when no exact chain shadows it", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "depleted", [MINI]: "depleted" });
		const result = await preflight(
			{ "retry.fallbackChains": { default: [GPT4O] } },
			{ modelPatterns: [SONNET, MINI] },
		);
		expect(result.ok).toBe(false);
		expect(probed).toEqual([SONNET, MINI]);
	});

	it("resolves default fallback when a multi-pattern collapses to its last candidate", async () => {
		const { probed } = stubUsage(h, { [MINI]: "depleted" });
		const result = await preflight(
			{ "retry.fallbackChains": { default: [GPT4O] } },
			{ modelPatterns: ["missing/provider", MINI] },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error("expected ok");
		expect(result.selectedModel && sel(result.selectedModel)).toBe(GPT4O);
		expect(probed).toEqual([MINI, GPT4O]);
	});

	it("scopes usage health to the agent's OAuth account pool", async () => {
		const { spy } = stubUsage(h, {});
		await checkSubagentSpawnQuotaPreflight({
			settings: Settings.isolated(HANDBACK),
			modelRegistry: h.registry,
			modelPatterns: [SONNET],
			oauthAccountPools: { anthropic: ["work"] },
		});
		expect(spy.mock.calls[0]?.[1].allowedIdentityKeys).toEqual(["work"]);
	});

	it("does not refuse under task.quotaExhaustedPolicy continue", async () => {
		stubUsage(h, { [SONNET]: "depleted", [MINI]: "depleted" });
		const result = await preflight({ "task.quotaExhaustedPolicy": "continue" });
		expect(result).toEqual({ ok: true, skipped: [] });
	});
});

describe("spawn preflight", () => {
	const WORKER: AgentDefinition = {
		name: "worker",
		description: "Test worker",
		systemPrompt: "Do the assigned work.",
		source: "bundled",
		tools: ["read"],
		model: [SONNET],
	};

	function spawnRequest(overrides: Partial<StructuredSubagentRequest> = {}): StructuredSubagentRequest {
		const session = {
			cwd: h.tempDir.path(),
			hasUI: false,
			settings: Settings.isolated({
				...HANDBACK,
				"retry.fallbackChains": { default: [MINI] },
				"task.maxRecursionDepth": 2,
				"task.isolation.enabled": true,
				"isolation.backend": "rcopy",
			}),
			modelRegistry: h.registry,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [],
			getPlanModeState: () => undefined,
		} as unknown as ToolSession;
		return { session, invocationKind: "task", assignment: "Inspect the target.", agent: "worker", ...overrides };
	}

	it("refuses with the hand-back directive before any isolation or child run when every model is exhausted", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [WORKER], projectAgentsDir: null });
		stubUsage(h, { [SONNET]: "reserve", [MINI]: "depleted" });
		const prepareIsolation = vi.spyOn(isolationRunner, "prepareIsolationContext");
		const runIsolated = vi.spyOn(isolationRunner, "runIsolatedSubprocess");
		const runSubprocess = vi.spyOn(executorModule, "runSubprocess");

		const policyError = await resolveEffectiveSubagentPolicy(spawnRequest()).catch((error: unknown) => error);
		expect(policyError).toBeInstanceOf(StructuredSubagentError);
		expect((policyError as StructuredSubagentError).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);

		const runError = await runStructuredSubagent(spawnRequest({ isolation: { requested: true } })).catch(
			(error: unknown) => error,
		);
		expect(runError).toBeInstanceOf(StructuredSubagentError);
		expect((runError as StructuredSubagentError).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(prepareIsolation).not.toHaveBeenCalled();
		expect(runIsolated).not.toHaveBeenCalled();
		expect(runSubprocess).not.toHaveBeenCalled();
	});

	it("re-checks quota after a before_subagent_spawn reroute onto an exhausted model", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [WORKER], projectAgentsDir: null });
		const { probed } = stubUsage(h, { [GPT4O]: "depleted", [MINI]: "depleted" });
		const prepareIsolation = vi
			.spyOn(isolationRunner, "prepareIsolationContext")
			.mockRejectedValue(new Error("unexpected isolation"));
		const runSubprocess = vi.spyOn(executorModule, "runSubprocess").mockRejectedValue(new Error("unexpected run"));
		const request = spawnRequest({ isolation: { requested: true } });
		request.session.emitBeforeSubagentSpawn = async () => ({ model: GPT4O });

		const error = await runStructuredSubagent(request).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(StructuredSubagentError);
		expect((error as StructuredSubagentError).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(probed).toEqual([SONNET, GPT4O, MINI]);
		expect(prepareIsolation).not.toHaveBeenCalled();
		expect(runSubprocess).not.toHaveBeenCalled();
	});

	it("resolves the spawn when a fallback still has quota", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [WORKER], projectAgentsDir: null });
		stubUsage(h, { [SONNET]: "reserve" });
		const policy = await resolveEffectiveSubagentPolicy(spawnRequest());
		expect(policy.agentName).toBe("worker");
	});
});

describe("runtime usage preflight", () => {
	const SUBAGENT_USAGE = { ...HANDBACK, "retry.usageAwareFallback": true };

	it("switches a subagent off a reserve primary onto the first healthy, dispatch-allowed fallback", async () => {
		stubUsage(h, { [SONNET]: "reserve", [HAIKU]: "reserve" });
		const { session, requested } = h.fallback({
			chains: [MINI, HAIKU, GPT4O],
			settings: SUBAGENT_USAGE,
			session: { blockWhenAllUsageFallbacksExhausted: true, assertDispatchModel: rejectDispatchOf(MINI) },
		});
		await turn(session, "Work on the task");
		expect(requested).toEqual([GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
	});

	it("blocks a subagent with the hand-back directive when every fallback is at reserve or depleted", async () => {
		stubUsage(h, { [SONNET]: "reserve", [MINI]: "depleted", [GPT4O]: "reserve" });
		const { session, requested } = h.fallback({
			chains: [MINI, GPT4O],
			settings: SUBAGENT_USAGE,
			session: { blockWhenAllUsageFallbacksExhausted: true },
		});
		const error = await session.prompt("Work on the task").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(UsagePreflightBlockedError);
		expect((error as Error).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(requested).toEqual([]);
	});

	it("keeps the hand-back directive under the fail-closed reserve policy", async () => {
		stubUsage(h, { [SONNET]: "reserve" });
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...SUBAGENT_USAGE, "retry.usageReservePolicy": "fail-closed" },
			session: { blockWhenAllUsageFallbacksExhausted: true },
		});
		const error = await session.prompt("Work on the task").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(UsagePreflightBlockedError);
		expect((error as Error).message).toContain("fail-closed");
		expect((error as Error).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(requested).toEqual([]);
	});

	it("keeps a main session on its primary under the auto reserve policy when no fallback is healthy", async () => {
		stubUsage(h, { [SONNET]: "reserve", [MINI]: "reserve" });
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "auto" },
		});
		await turn(session, "Keep working");
		expect(requested).toEqual([SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
	});

	it("walks a mid-turn usage limit only onto fallbacks above the reserve that dispatch allows", async () => {
		mockSchedulerWaitWithClock();
		vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		stubUsage(h, { [HAIKU]: "reserve" });
		const { session, requested } = h.fallback({
			chains: { [SONNET]: [MINI, HAIKU, GPT4O] },
			roles: {},
			settings: { ...SUBAGENT_USAGE, "retry.maxRetries": 2 },
			respond: { [SONNET]: { throw: "429 usage_limit_reached" } },
			session: { blockWhenAllUsageFallbacksExhausted: true, assertDispatchModel: rejectDispatchOf(MINI) },
		});
		await turn(session);
		expect(requested).toEqual([SONNET, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
	});

	it.each([
		{ owner: "a subagent ends the turn", handback: true, requests: [SONNET], stop: "error" },
		{ owner: "a main session spends the reserve fallback", handback: false, requests: [SONNET, HAIKU], stop: "stop" },
	])("on a mid-turn usage limit with only a reserve fallback left, $owner", async ({ handback, requests, stop }) => {
		mockSchedulerWaitWithClock();
		vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		stubUsage(h, { [HAIKU]: "reserve" });
		const { session, requested } = h.fallback({
			chains: { [SONNET]: [MINI, HAIKU] },
			roles: {},
			settings: { ...SUBAGENT_USAGE, "retry.maxRetries": 2 },
			respond: { [SONNET]: { throw: "429 usage_limit_reached" } },
			session: { blockWhenAllUsageFallbacksExhausted: handback, assertDispatchModel: rejectDispatchOf(MINI) },
		});
		await turn(session);
		expect(requested).toEqual([...requests]);
		expect(lastAssistant(session).stopReason).toBe(stop);
	});
});

describe("subagent startup model selection", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		resetSettingsForTest();
		AgentStorage.close();
	});

	/** A direct subagent session (`taskDepth: 1`) resolving deferred `modelPattern`s at startup. */
	function startSubagent(options: Partial<CreateAgentSessionOptions>) {
		return createAgentSession({
			sessionManager: SessionManager.inMemory(),
			...bareSessionOptions(),
			cwd: h.tempDir.path(),
			agentDir: h.tempDir.path(),
			extensions: [],
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			authStorage: h.authStorage,
			modelRegistry: h.registry,
			settings: Settings.isolated(HANDBACK),
			hasUI: false,
			taskDepth: 1,
			...options,
		}).then(result => {
			sessions.push(result.session);
			return result;
		});
	}

	it("hands back instead of falling back to the parent model when every candidate is exhausted", async () => {
		stubUsage(h, { [SONNET]: "reserve", [MINI]: "depleted" });
		const start = startSubagent({ modelPattern: [SONNET, MINI], modelPatternParentFallback: GPT4O });
		const error = await start.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(UsagePreflightBlockedError);
		expect((error as Error).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect((error as Error).message).toContain(SONNET);
		expect((error as Error).message).toContain(MINI);
	});

	it("starts a reserve singleton on its healthy inherited fallback and keeps it as the role primary", async () => {
		const { spy } = stubUsage(h, { [SONNET]: "reserve" });
		const sessionManager = SessionManager.inMemory();
		const { session } = await startSubagent({
			sessionManager,
			modelPattern: [SONNET],
			modelPatternFallbackRole: "subagent:worker",
			modelPatternDefaultFallbackChain: [MINI],
		});
		expect(sel(session.model!)).toBe(MINI);
		expect(session.settings.getModelRole("subagent:worker")).toBe(SONNET);
		// Startup probes run under the session's account-pool scope.
		expect(spy.mock.calls[0]?.[1].sessionId).toBe(sessionManager.getSessionId());
	});

	it("keeps the hand-back directive under the fail-closed reserve policy", async () => {
		stubUsage(h, { [SONNET]: "reserve" });
		const start = startSubagent({
			settings: Settings.isolated({ ...HANDBACK, "retry.usageReservePolicy": "fail-closed" }),
			modelPattern: [SONNET],
		});
		const error = await start.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(UsagePreflightBlockedError);
		expect((error as Error).message).toContain("fail-closed");
		expect((error as Error).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
	});

	it("enforces task.usageReservePct on later turns when retry.usageAwareFallback is off", async () => {
		const states: Record<string, UsageState> = {};
		const { spy } = stubUsage(h, states);
		const { session } = await startSubagent({
			settings: Settings.isolated({ ...HANDBACK, "retry.usageAwareFallback": false }),
			modelPattern: [SONNET],
		});
		expect(sel(session.model!)).toBe(SONNET);
		states[SONNET] = "reserve";
		const startupProbes = spy.mock.calls.length;
		const error = await session.prompt("Work on the task").catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(UsagePreflightBlockedError);
		expect((error as Error).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(spy.mock.calls.slice(startupProbes).map(call => call[1].reserveFraction)).toContain(0.1);
	});

	it("lets an exact model-keyed chain shadow a healthy multi-pattern tail at deferred startup", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "depleted", [GPT4O]: "depleted" });
		const start = startSubagent({
			settings: Settings.isolated({ ...HANDBACK, "retry.fallbackChains": { [SONNET]: [GPT4O] } }),
			modelPattern: [SONNET, MINI],
			modelPatternFallbackRole: "subagent:multi-shadow",
		});
		const error = await start.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(UsagePreflightBlockedError);
		expect((error as Error).message).toContain(SUBAGENT_QUOTA_HANDBACK_DIRECTIVE);
		expect(probed).toEqual([SONNET, GPT4O]);
	});

	it("lands a depleted multi-pattern spawn on its healthy exact model-keyed fallback while preserving the role tail", async () => {
		const { probed } = stubUsage(h, { [SONNET]: "depleted", [MINI]: "depleted" });
		const { session } = await startSubagent({
			settings: Settings.isolated({ ...HANDBACK, "retry.fallbackChains": { [SONNET]: [GPT4O] } }),
			modelPattern: [SONNET, MINI],
			modelPatternFallbackRole: "subagent:multi-exact",
		});
		expect(sel(session.model!)).toBe(GPT4O);
		expect(probed).toEqual([SONNET, GPT4O]);
		expect(session.settings.getModelRole("subagent:multi-exact")).toBe(SONNET);
		expect(cfgRetryFallbackChains.get(session.settings)["subagent:multi-exact"]).toEqual([MINI]);
	});

	it("picks the second multi-pattern candidate at deferred startup when the first is unavailable", async () => {
		const available = h.registry.getAvailable().filter(model => sel(model) !== SONNET);
		vi.spyOn(h.registry, "getAvailable").mockReturnValue(available);
		const { probed } = stubUsage(h, { [SONNET]: "depleted", [GPT4O]: "depleted" });
		const { session } = await startSubagent({
			settings: Settings.isolated({ ...HANDBACK, "retry.fallbackChains": { [SONNET]: [GPT4O] } }),
			modelPattern: [SONNET, MINI],
			modelPatternFallbackRole: "subagent:multi-unavail",
		});
		expect(sel(session.model!)).toBe(MINI);
		expect(probed).toEqual([MINI]);
	});

	it("falls through to default at both preflight and deferred startup when the multi-pattern tail is unauthenticated", async () => {
		// `resolveModelOverride` (used by `executor.ts` and `quota-preflight.ts`) resolves against
		// `modelRegistry.getAvailable()`, so an unauthenticated tail collapses like a missing model.
		const available = h.registry.getAvailable().filter(model => sel(model) !== MINI);
		vi.spyOn(h.registry, "getAvailable").mockReturnValue(available);
		vi.spyOn(h.registry, "hasConfiguredAuth").mockImplementation(model => sel(model) !== MINI);
		const settings = Settings.isolated({ ...HANDBACK, "retry.fallbackChains": { default: [GPT4O] } });

		const preflightStub = stubUsage(h, { [SONNET]: "depleted" });
		const preflightResult = await checkSubagentSpawnQuotaPreflight({
			settings,
			modelRegistry: h.registry,
			modelPatterns: [SONNET, MINI],
		});
		expect(preflightResult.ok).toBe(true);
		if (!preflightResult.ok) throw new Error("expected ok");
		expect(preflightResult.selectedModel && sel(preflightResult.selectedModel)).toBe(GPT4O);
		expect(preflightStub.probed).toEqual([SONNET, GPT4O]);

		preflightStub.probed.length = 0;
		const { session } = await startSubagent({
			settings,
			modelPattern: [SONNET, MINI],
			modelPatternFallbackRole: "subagent:multi-tail-unauth",
		});
		expect(sel(session.model!)).toBe(GPT4O);
		expect(preflightStub.probed).toEqual([SONNET, GPT4O]);
	});
});
