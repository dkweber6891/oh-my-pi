import { nativeCliFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import type { NativeCliBackend } from "@oh-my-pi/pi-catalog/compat/types";
import { $which, isRecord, ptree, TempDir } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { getModelMatchPreferences, resolveCliModel, resolveConfiguredModelPatterns } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { readLocalBudget } from "../session/local-budget";
import { cfgSessionMaxCost } from "../session/settings";
import { createSubagentModelGuard, PerCallModelError } from "../task/model-approval";
import type { Args } from "./args";
import { CliUsageError } from "./usage-error";

/** Session continuations, structured output and protocols require omp's own runtime. */
export function isNativePrint(args: Args, interactive: boolean): boolean {
	return (
		!interactive &&
		!args.mode &&
		!args.help &&
		!args.outputSchema &&
		!args.printThoughts &&
		!args.waitAsync &&
		!args.extensions?.length &&
		!args.trustedExtensions?.length &&
		!args.hooks?.length &&
		!args.pluginDirs?.length &&
		!args.skillPaths?.length &&
		!args.addDir?.length &&
		!args.noTools &&
		!args.tools &&
		!args.onlyMcp &&
		!args.approvalMode &&
		!args.autoApprove &&
		args.systemPrompt === undefined &&
		args.systemPromptTemplate === undefined &&
		args.appendSystemPrompt === undefined &&
		args.maxCost === undefined &&
		args.warnCost === undefined &&
		!args.offline &&
		!args.models &&
		!args.apiKey &&
		!args.planYolo &&
		!args.continue &&
		!args.resume &&
		!args.fork &&
		!args.sessionId &&
		!args.fromClaude &&
		!args.fromCodex &&
		!args.fromAgy
	);
}

export function resolveNativePrintTarget(
	args: Args,
	settings: Settings,
	modelRegistry: Pick<ModelRegistry, "getAll" | "getAvailable" | "getProviderModels">,
	env: Record<string, string | undefined>,
) {
	if (env.OMP_NATIVE_PRINT_ACTIVE === "1") throw new CliUsageError("Recursive omp print launch refused.");
	if (cfgSessionMaxCost.get(settings) !== undefined) {
		throw new CliUsageError(
			"Native print cannot enforce the configured spend cap. Use --mode text for the omp runtime.",
		);
	}
	const selector = args.model ?? (args.preset ? undefined : env.OMP_SESSION_MODEL) ?? settings.getModelRole("default");
	if (!selector?.trim()) throw new CliUsageError("No session default model. Set modelRoles.default or pass --model.");
	const [cliModel] = resolveConfiguredModelPatterns(selector, settings);
	if (!cliModel) throw new CliUsageError("Cannot resolve the session default model.");
	const { model, error } = resolveCliModel({
		cliModel,
		cliProvider: args.provider,
		modelRegistry,
		settings,
		preferences: getModelMatchPreferences(settings),
	});
	if (!model || error) throw new CliUsageError(error ?? "Cannot resolve the session default model.");
	if (env.OMP_SUBAGENT === "1") {
		try {
			createSubagentModelGuard(settings)?.(model);
		} catch (error) {
			if (error instanceof PerCallModelError) throw new CliUsageError(error.message);
			throw error;
		}
	}
	const backend = nativeCliFor(model.provider);
	if (!backend) throw new CliUsageError(`No native llm-launch backend for provider "${model.provider}".`);
	return { backend: backend.backend, provider: model.provider, id: model.requestModelId ?? model.id };
}

export async function runNativePrint(
	target: { backend: NativeCliBackend["backend"]; provider: string; id: string },
	prompt: string,
	cwd: string,
	maxTime?: number,
): Promise<number> {
	const launcher = $which("llm-launch");
	if (!launcher) throw new CliUsageError("Native print requires llm-launch on PATH.");
	const budget = await readLocalBudget(target.provider, target.id);
	if (!budget) process.stderr.write("Local budget unavailable. Continuing without a quota check.\n");
	if (budget?.metadata?.recommendation === "stop") {
		process.stderr.write(`Local budget exhausted for ${target.provider}.\n`);
		return 3;
	}
	await using dir = await TempDir.create("omp-print-");
	const file = dir.join("prompt.txt");
	await Bun.write(file, prompt);
	// The launcher expands --prompt-file in its stderr banner. Never echo that banner,
	// including on failure. Its structured result carries the final answer on stdout.
	const result = await ptree.exec(
		[launcher, `--${target.backend}`, "--no-traces", `--model=${target.id}`, `--prompt-file=${file}`],
		{
			env: { ...process.env, OMP_NATIVE_PRINT_ACTIVE: "1" },
			cwd,
			timeout: maxTime === undefined ? undefined : maxTime * 1000,
			allowNonZero: true,
			allowAbort: true,
		},
	);
	if (result.exitError?.aborted) {
		process.stderr.write("Native print timed out.\n");
		return 124;
	}
	if (!result.ok) {
		process.stderr.write(`llm-launch failed for ${target.backend} (exit ${result.exitCode ?? "unknown"}).\n`);
		return result.exitCode ?? 1;
	}
	let data: unknown;
	try {
		data = JSON.parse(result.stdout);
	} catch {
		throw new CliUsageError("llm-launch returned invalid JSON.");
	}
	if (!isRecord(data) || data.type !== "llm_launch.result" || typeof data.response !== "string") {
		throw new CliUsageError("llm-launch returned no response field.");
	}
	process.stdout.write(data.response.endsWith("\n") ? data.response : data.response + "\n");
	return 0;
}
