import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import {
	attachExternalTokenFileSources,
	expandUserPath,
	parseAntigravityTokenFile,
	parseClaudeCredentialsFile,
	parseCodexAuthFile,
} from "../src/session/external-token-files";

function makeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.sig`;
}

describe("external-token-files parsers", () => {
	test("expandUserPath expands ~ and ~/", () => {
		expect(expandUserPath("~", "/home/alice")).toBe("/home/alice");
		expect(expandUserPath("~/.codex/auth.json", "/home/alice")).toBe("/home/alice/.codex/auth.json");
		expect(expandUserPath("/etc/tokens.json", "/home/alice")).toBe("/etc/tokens.json");
	});

	test("parseClaudeCredentialsFile extracts OAuth token and identity", () => {
		const futureMs = Date.now() + 3600_000;
		const parsed = parseClaudeCredentialsFile({
			claudeAiOauth: {
				accessToken: "sk-ant-oat-test",
				expiresAt: futureMs,
				accountUuid: "acc-1",
				organizationUuid: "org-1",
				scopes: ["user:inference", "user:profile"],
			},
		});
		expect(parsed).toEqual({
			access: "sk-ant-oat-test",
			expires: futureMs,
			accountId: "acc-1",
			orgId: "org-1",
			scope: "user:inference user:profile",
		});
		expect(parseClaudeCredentialsFile({})).toBeNull();
	});

	test("parseCodexAuthFile decodes JWT claims and expiry", () => {
		const expSec = Math.floor(Date.now() / 1000) + 7200;
		const accessJwt = makeJwt({
			exp: expSec,
			"https://api.openai.com/auth": {
				chatgpt_account_id: "acct-codex",
				chatgpt_plan_type: "Pro",
			},
			"https://api.openai.com/profile": {
				email: "User@Example.COM",
			},
		});
		const parsed = parseCodexAuthFile({
			auth_mode: "chatgpt",
			tokens: {
				access_token: accessJwt,
				account_id: "acct-fallback",
			},
			last_refresh: new Date().toISOString(),
		});
		expect(parsed).toEqual({
			access: accessJwt,
			expires: expSec * 1000,
			accountId: "acct-codex",
			orgId: "acct-codex",
			email: "user@example.com",
			orgName: "pro",
		});
	});

	test("parseAntigravityTokenFile extracts consumer OAuth grant", () => {
		const expiry = new Date(Date.now() + 3600_000).toISOString();
		const parsed = parseAntigravityTokenFile({
			auth_method: "consumer",
			id_token_email: "dev@example.com",
			token: {
				access_token: "ya29.test",
				expiry,
				token_type: "Bearer",
			},
		});
		expect(parsed).toEqual({
			access: "ya29.test",
			expires: Date.parse(expiry),
			email: "dev@example.com",
		});
		expect(parseAntigravityTokenFile({ auth_method: "other", token: { access_token: "x", expiry } })).toBeNull();
	});

	test("attachExternalTokenFileSources lends credentials in memory without persisting", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-tokens-"));
		try {
			const futureMs = Date.now() + 3600_000;
			const claudePath = path.join(dir, "claude.json");
			const codexPath = path.join(dir, "codex.json");
			const agyPath = path.join(dir, "agy.json");

			await fs.writeFile(
				claudePath,
				JSON.stringify({
					claudeAiOauth: { accessToken: "sk-ant-oat-1", expiresAt: futureMs, accountUuid: "c1" },
				}),
			);
			const codexJwt = makeJwt({
				exp: Math.floor(futureMs / 1000),
				"https://api.openai.com/auth": { chatgpt_account_id: "x1" },
			});
			await fs.writeFile(codexPath, JSON.stringify({ tokens: { access_token: codexJwt } }));
			await fs.writeFile(
				agyPath,
				JSON.stringify({
					auth_method: "consumer",
					id_token_email: "a@example.com",
					token: { access_token: "ya29.a", expiry: new Date(futureMs).toISOString() },
				}),
			);

			const storage = await AuthStorage.create(":memory:");
			try {
				await attachExternalTokenFileSources(storage, {
					claude: claudePath,
					codex: codexPath,
					antigravity: agyPath,
				});
				expect(await storage.getApiKey("anthropic")).toBe("sk-ant-oat-1");
				expect(await storage.getApiKey("openai-codex")).toBe(codexJwt);
				const agyKey = await storage.getApiKey("antigravity-cli");
				expect(agyKey).toBeDefined();
				expect(JSON.parse(agyKey!).token).toBe("ya29.a");
			} finally {
				storage.close();
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
