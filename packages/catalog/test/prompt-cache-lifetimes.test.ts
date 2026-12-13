import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelPromptCache } from "@oh-my-pi/pi-catalog/types";
import { modelSpec } from "./helpers/tcatalog2";

const BASE_URLS: Record<string, string> = {
	openai: "https://api.openai.com/v1",
	"google-vertex": "https://aiplatform.googleapis.com",
	google: "https://generativelanguage.googleapis.com/v1beta",
	"antigravity-cli": "https://example.com",
	openrouter: "https://openrouter.ai/api/v1",
};

function promptCacheOf(provider: string, api: string, id: string): ModelPromptCache | undefined {
	const spec = modelSpec(id, api, provider, { baseUrl: BASE_URLS[provider] });
	return buildModel(spec).promptCache;
}

describe("publicly documented prompt-cache lifetimes", () => {
	test.each<[string, string, string, ModelPromptCache | undefined]>([
		// GPT-5.6+ `prompt_cache_options.ttl`: 30m default, 12h long retention on Responses.
		["openai", "openai-responses", "gpt-5.6-sol", { short: 1800, long: 43200 }],
		["openai", "openai-responses", "gpt-5.6-cyber", { short: 1800, long: 43200 }],
		["openai", "openai-responses", "gpt-6.3-astra", { short: 1800, long: 43200 }],
		// Chat Completions takes only the 30m default.
		["openai", "openai-completions", "gpt-5.6-sol", { short: 1800 }],
		["openai", "openai-completions", "gpt-6-luna", { short: 1800 }],
		// GPT-5.5/Pro (including dated snapshots) only support `24h` mode (typically ~30m, not a 24h minimum).
		["openai", "openai-responses", "gpt-5.5", { short: 1800, long: 1800 }],
		["openai", "openai-responses", "gpt-5.5-2026-04-23", { short: 1800, long: 1800 }],
		["openai", "openai-responses", "gpt-5.5-pro", { short: 1800, long: 1800 }],
		["openai", "openai-responses", "gpt-5.5-pro-2026-04-23", { short: 1800, long: 1800 }],
		["openai", "openai-completions", "gpt-5.5", { short: 1800 }],
		["openai", "openai-completions", "gpt-5.5-2026-04-23", { short: 1800 }],
		// Extended-retention allowlist (including dated snapshots): `in_memory` 5m lower bound, `24h` typically ~30m.
		["openai", "openai-responses", "gpt-5.4", { short: 300, long: 1800 }],
		["openai", "openai-responses", "gpt-5.4-2026-03-05", { short: 300, long: 1800 }],
		["openai", "openai-responses", "gpt-4.1", { short: 300, long: 1800 }],
		// Earlier models outside the extended-retention allowlist: `in_memory` 5m only.
		["openai", "openai-responses", "gpt-4o", { short: 300 }],
		["openai", "openai-responses", "o3", { short: 300 }],
		["openai", "openai-completions", "gpt-5.2", { short: 300 }],
		["openai", "openai-completions", "gpt-4o", { short: 300 }],
		// Daybreak aliases ride the 5.6-gen wire contract.
		["openai", "openai-responses", "daybreak-blue-latest", { short: 1800, long: 43200 }],
		["openai", "openai-responses", "daybreak-red-latest", { short: 1800, long: 43200 }],
		["openai", "openai-completions", "daybreak-blue-latest", { short: 1800 }],
		// Non-chat OpenAI transports carry no prompt cache.
		["openai", "openai-embeddings", "text-embedding-3-small", undefined],
		["openai", "openai-transcriptions", "gpt-transcribe", undefined],
		["openai", "openai-decisions", "gpt-6-luna-decisions", undefined],
		// Vertex rawPredict Claude: 5m default, 1h `ttl: "1h"`.
		["google-vertex", "anthropic-messages", "claude-opus-4-8@default", { short: 300, long: 3600 }],
		["google-vertex", "anthropic-messages", "claude-sonnet-5@default", { short: 300, long: 3600 }],
		// Gemini 2.5+ implicit caching (~3–5m) on Vertex and the Developer API; earlier 1.5/2.0 lines carry none.
		["google-vertex", "google-vertex", "gemini-2.5-pro", { short: 300 }],
		["google-vertex", "google-vertex", "gemini-4-neon", { short: 300 }],
		["google-vertex", "google-vertex", "gemini-2.0-flash", undefined],
		["google-vertex", "openai-completions", "xai/grok-4.7", undefined],
		["google", "google-generative-ai", "gemini-2.5-flash", { short: 300 }],
		["google", "google-generative-ai", "gemini-3.5-flash", { short: 300 }],
		["google", "google-generative-ai", "gemini-1.5-pro", undefined],
		["google", "google-generative-ai", "gemini-2.0-flash", undefined],
		["google", "google-generative-ai", "gemma-4-31b-it", undefined],
		["google", "google-decisions", "gemini-decision-1", undefined],
		// Providers without a publicly documented window stay undeclared.
		["antigravity-cli", "antigravity-acp", "claude-opus-5-5", undefined],
		["antigravity-cli", "antigravity-acp", "gemini-4-neon", undefined],
		["openrouter", "openai-completions", "openai/gpt-5.6-sol", undefined],
		["openrouter", "openai-completions", "anthropic/claude-opus-4.8", undefined],
	])("%s %s %s → %o", (provider, api, id, expected) => {
		expect(promptCacheOf(provider, api, id)).toEqual(expected);
	});

	test("does not leak first-party OpenAI cache lifetimes onto custom endpoints, while preserving explicit overrides", () => {
		const proxy = buildModel(
			modelSpec("gpt-6.3-astra", "openai-responses", "openai", { baseUrl: "https://proxy.example.com/v1" }),
		);
		expect(proxy.promptCache).toBeUndefined();

		const explicit = buildModel(
			modelSpec("gpt-6.3-astra", "openai-responses", "openai", {
				baseUrl: "https://proxy.example.com/v1",
				promptCacheConfig: { short: 600 },
			}),
		);
		expect(explicit.promptCache).toEqual({ short: 600 });
	});
});
