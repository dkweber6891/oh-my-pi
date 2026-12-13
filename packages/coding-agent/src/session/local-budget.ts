import type { FetchImpl, UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { HOUR_MS, parseIsoTimestamp, percentUsageAmount, usageStatus, WEEK_MS } from "@oh-my-pi/pi-ai/usage/shared";
import { nativeCliFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { isRecord, readBoundedJson } from "@oh-my-pi/pi-utils";

const STATUS_URL = "http://localhost:20000/autobuilder.v1.AdminService/GetBudgetStatus";
// Match foundation's budgetclient freshness limit and route client deadline.
const MAX_AGE = 45 * 60_000;
const TIMEOUT = 2_000;

function readLimit(provider: string, raw: unknown): UsageLimit | undefined {
	if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name) return undefined;
	// Connect JSON omits zero-valued protobuf scalars.
	const used = raw.utilization === undefined ? 0 : raw.utilization;
	if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 1) return undefined;
	const weekly = raw.window === "weekly" || raw.name.startsWith("weekly");
	const session = raw.window === "5h" || raw.name === "session";
	const windowId = weekly ? "7d" : session ? "5h" : raw.name;
	const tier = raw.name.startsWith("weekly-") ? raw.name.slice("weekly-".length) : undefined;
	const group = typeof raw.quotaGroup === "string" ? raw.quotaGroup : undefined;
	const key = group || tier ? raw.name : weekly ? "secondary" : session ? "primary" : raw.name;
	return {
		id: `${provider}:${key}`,
		label: raw.name,
		scope: { provider, windowId, shared: !tier && !group, tier, sharedGroup: group },
		window: {
			id: windowId,
			label: raw.name,
			durationMs: weekly ? WEEK_MS : session ? 5 * HOUR_MS : undefined,
			resetsAt: parseIsoTimestamp(raw.resetsAt),
		},
		amount: percentUsageAmount(used * 100),
		status: usageStatus(used),
	};
}

/** The admin service owns the recommendation. Never send it the prompt or account credentials. */
export async function readLocalBudget(
	provider: string,
	model?: string,
	fetchImpl: FetchImpl = fetch,
	signal?: AbortSignal,
): Promise<UsageReport | null> {
	const route = nativeCliFor(provider);
	if (!route) return null;
	const timeout = AbortSignal.timeout(TIMEOUT);
	try {
		const response = await fetchImpl(STATUS_URL, {
			method: "POST",
			redirect: "error",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ provider: route.budgetProvider, model: route.modelScoped ? model : undefined }),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!response.ok) {
			await response.body?.cancel();
			return null;
		}
		const data = await readBoundedJson(response, 2 << 20);
		const snapshot = isRecord(data) ? data.snapshot : undefined;
		if (!isRecord(snapshot) || snapshot.error || snapshot.provider !== route.budgetProvider) return null;
		const fetchedAt = parseIsoTimestamp(snapshot.timestamp);
		if (!fetchedAt || Math.abs(Date.now() - fetchedAt) > MAX_AGE) return null;
		const recommendation =
			typeof snapshot.recommendation === "string" ? snapshot.recommendation.toLowerCase() : undefined;
		// Autobuilder may deny a launch without returning individual quota windows.
		const windows = snapshot.limits ?? [];
		if (!Array.isArray(windows) || (!windows.length && recommendation !== "stop")) return null;
		const limits: UsageLimit[] = [];
		for (const raw of windows) {
			const limit = readLimit(provider, raw);
			if (!limit) return null;
			limits.push(limit);
		}
		return {
			provider,
			fetchedAt,
			limits,
			metadata: { source: "autobuilder", recommendation },
		};
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

export function localBudgetUsageProvider(id: string): UsageProvider {
	return {
		id,
		providerWide: true,
		// Keep local snapshots separate from the built-in per-account adapter caches.
		cacheVersion: 1001,
		retainLastGoodOnFailure: false,
		fetchUsage: (params, ctx) => readLocalBudget(id, undefined, ctx.fetch, params.signal),
	};
}
