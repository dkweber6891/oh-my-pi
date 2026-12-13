import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { isNativePrint, resolveNativePrintTarget, runNativePrint } from "@oh-my-pi/pi-coding-agent/cli/native-print";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as budget from "@oh-my-pi/pi-coding-agent/session/local-budget";
import * as utils from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

afterEach(() => vi.restoreAllMocks());

const models = [
	getBundledModel("openai-codex", "gpt-6.1-sol")!,
	getBundledModel("anthropic", "claude-haiku-4-5")!,
	getBundledModel("antigravity-cli", "gemini-4-neon")!,
];
const registry = {
	getAvailable: () => models,
	getAll: () => models,
	getProviderModels: (provider: string) => models.filter(m => m.provider === provider),
};
const args = parseArgs(["-p", "hello"]);
const settings = Settings.isolated({
	modelRoles: { default: "openai-codex/gpt-6.1-sol:high" },
	"task.blockedRoutes": ["antigravity-cli"],
});

it("routes ordinary print and piped prompts while retaining OMP protocols and tool restrictions", () => {
	expect(isNativePrint(args, false)).toBe(true);
	expect(isNativePrint(parseArgs([]), false)).toBe(true);
	expect(isNativePrint(parseArgs([]), true)).toBe(false);
	for (const flags of [
		["--mode", "json"],
		["--mode", "text"],
		["--no-tools"],
		["--continue"],
		["--output-schema", "schema.json"],
	]) {
		expect(isNativePrint(parseArgs(["-p", ...flags, "hello"]), false)).toBe(false);
	}
});

it("uses the session model before the default and permits native launches from child shells", () => {
	expect(resolveNativePrintTarget(args, settings, registry, {})).toMatchObject({
		backend: "codex",
		id: "gpt-6.1-sol",
	});
	const env = { OMP_SESSION_MODEL: "anthropic/claude-haiku-4-5" };
	expect(resolveNativePrintTarget(args, settings, registry, env).backend).toBe("claude-code");
	const agy = parseArgs(["-p", "--model", "antigravity-cli/gemini-4-neon", "hello"]);
	expect(resolveNativePrintTarget(agy, settings, registry, env).backend).toBe("antigravity");
	expect(
		resolveNativePrintTarget(args, settings, registry, {
			OMP_SESSION_MODEL: "antigravity-cli/gemini-4-neon",
			OMP_SUBAGENT: "1",
		}).backend,
	).toBe("antigravity");
	expect(() => resolveNativePrintTarget(args, settings, registry, { OMP_NATIVE_PRINT_ACTIVE: "1" })).toThrow(
		/Recursive/,
	);
	expect(() => resolveNativePrintTarget(args, settings, registry, { OMP_SESSION_MODEL: "" })).toThrow(/default model/);
	expect(() => resolveNativePrintTarget(args, Settings.isolated(), registry, {})).toThrow(/default model/);
});

function snapshot(overrides: Record<string, unknown> = {}) {
	return Response.json({
		snapshot: {
			provider: "BUDGET_PROVIDER_CODEX",
			timestamp: new Date().toISOString(),
			limits: [{ name: "session" }, { name: "weekly", utilization: 0.75 }],
			recommendation: "moderate",
			...overrides,
		},
	});
}

it("fetches one shared budget without credentials for the usage list and background checks", async () => {
	const storage = createInMemoryAuthStorage();
	try {
		const provider = "openai-codex";
		const requests: Request[] = [];
		const adapter = budget.localBudgetUsageProvider(provider);
		storage.usage.setProvider(provider, {
			...adapter,
			fetchUsage: (params, ctx) =>
				adapter.fetchUsage(params, {
					...ctx,
					fetch: async (url, init) => {
						requests.push(new Request(String(url), init));
						return snapshot();
					},
				}),
		});
		const reports = await storage.usage.reports({ provider });
		expect(reports?.[0]?.limits.map(limit => limit.amount?.remaining)).toEqual([100, 25]);
		const [report] = (await storage.usage.reports({ provider, background: true })) ?? [];
		expect(report?.limits[1]?.amount?.usedFraction).toBe(0.75);
		expect(requests).toHaveLength(1);
		expect(requests[0].headers.has("Authorization")).toBe(false);
		expect(await requests[0].json()).toEqual({ provider: "BUDGET_PROVIDER_CODEX" });
	} finally {
		storage.close();
	}
});

it("ignores stale, failed and malformed stop decisions", async () => {
	for (const invalid of [
		{ timestamp: new Date(0).toISOString() },
		{ error: "429" },
		{ limits: [{ name: "weekly", utilization: -1 }] },
		{ provider: "BUDGET_PROVIDER_CLAUDE" },
	]) {
		expect(
			await budget.readLocalBudget("openai-codex", undefined, async () =>
				snapshot({ recommendation: "stop", ...invalid }),
			),
		).toBeNull();
	}
	expect(
		await budget.readLocalBudget("openai-codex", undefined, async () => {
			throw new Error("offline");
		}),
	).toBeNull();
});

it.skipIf(process.platform === "win32")(
	"stops before launching on a fresh denial and prints only the answer when budget is unavailable",
	async () => {
		await using dir = await utils.TempDir.create("native-print-test-");
		const exe = dir.join("llm-launch");
		await Bun.write(
			exe,
			`#!/bin/sh
test "$OMP_NATIVE_PRINT_ACTIVE" = 1 || exit 91
test "$1" = --codex || exit 92
test "$3" = --model=gpt-6.1-sol || exit 93
cat "\${4#--prompt-file=}" > received || exit 94
echo private-banner >&2
echo '{"type":"llm_launch.result","response":"answer"}'
`,
		);
		await fs.chmod(exe, 0o700);
		const denied = await budget.readLocalBudget("antigravity-cli", "gemini-4-neon", async (_, init) => {
			expect(JSON.parse(String(init?.body))).toEqual({
				provider: "BUDGET_PROVIDER_ANTIGRAVITY",
				model: "gemini-4-neon",
			});
			return snapshot({ provider: "BUDGET_PROVIDER_ANTIGRAVITY", recommendation: "stop", limits: undefined });
		});
		expect(denied?.metadata?.recommendation).toBe("stop");
		vi.spyOn(utils, "$which").mockReturnValue(exe);
		vi.spyOn(budget, "readLocalBudget").mockResolvedValueOnce(denied).mockResolvedValue(null);
		const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const target = resolveNativePrintTarget(args, settings, registry, {});
		expect(await runNativePrint(target, "blocked", dir.path())).toBe(3);
		const received = Bun.file(dir.join("received"));
		expect(await received.exists()).toBe(false);
		expect(await runNativePrint(target, "private input", dir.path())).toBe(0);
		expect(await Bun.file(dir.join("received")).text()).toBe("private input");
		expect(out.mock.calls.flat()).toEqual(["answer\n"]);
		expect(err.mock.calls.flat().join("")).not.toContain("private");
	},
);
