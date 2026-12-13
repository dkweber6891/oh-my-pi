/**
 * Read-only CredentialSource adapters for existing host CLI token files:
 *   - Claude Code:     ~/.claude/.credentials.json   -> provider "anthropic"
 *   - OpenAI Codex:    ~/.codex/auth.json            -> provider "openai-codex"
 *   - Antigravity CLI: ~/.gemini/antigravity-cli/antigravity-oauth-token -> provider "antigravity-cli"
 *
 * Credentials are lent in-memory only via `authStorage.credentials.setSource`:
 * omp never persists them to agent.db, never sends them to a broker, never
 * modifies the host token files, and never consumes their refresh tokens.
 * Re-reads automatically on `pollMs` and whenever a lent token nears expiry.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { CredentialSource, SourcedCredential, SourcedOAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import {
	cfgOperatorTokenFileAntigravity,
	cfgOperatorTokenFileClaude,
	cfgOperatorTokenFileCodex,
	cfgOperatorTokenFilesEnabled,
} from "../config/model-settings";
import type { Settings } from "../config/settings";
import type { AuthStorage } from "./auth-storage";

const POLL_MS = 30_000;
const MAX_TOKEN_FILE_BYTES = 1024 * 1024;
const CODEX_FALLBACK_TTL_MS = 8 * 60 * 60 * 1000;
const CODEX_AUTH_CLAIM = "https://api.openai.com/auth";
const CODEX_PROFILE_CLAIM = "https://api.openai.com/profile";

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function expandUserPath(raw: string, homeDir: string = os.homedir()): string {
	const trimmed = raw.trim();
	if (trimmed === "~") return homeDir;
	if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
	return trimmed;
}

function decodeJwtClaims(token: unknown): Record<string, unknown> | undefined {
	if (!nonEmpty(token)) return undefined;
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) return undefined;
	try {
		const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
		const parsed: unknown = JSON.parse(decoded);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function normalizeEpochMs(raw: unknown): number {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return Number.NaN;
	// Values below 1e12 are Unix seconds; convert to milliseconds.
	return raw < 1e12 ? raw * 1000 : raw;
}

/** Parse `~/.claude/.credentials.json` into a lent Anthropic OAuth credential. */
export function parseClaudeCredentialsFile(value: unknown): SourcedOAuthCredential | null {
	if (!isRecord(value)) return null;
	const oauth = isRecord(value.claudeAiOauth) ? value.claudeAiOauth : undefined;
	if (!oauth || !nonEmpty(oauth.accessToken)) return null;
	const expires = normalizeEpochMs(oauth.expiresAt);
	if (!Number.isFinite(expires) || expires <= 0) return null;
	const scopes = Array.isArray(oauth.scopes)
		? oauth.scopes.filter((s): s is string => typeof s === "string" && s.length > 0).join(" ")
		: nonEmpty(oauth.scope)
			? oauth.scope
			: undefined;
	return {
		access: oauth.accessToken,
		expires,
		...(nonEmpty(oauth.accountUuid) ? { accountId: oauth.accountUuid } : {}),
		...(nonEmpty(oauth.organizationUuid) ? { orgId: oauth.organizationUuid } : {}),
		...(nonEmpty(oauth.email) ? { email: oauth.email } : {}),
		...(scopes ? { scope: scopes } : {}),
	};
}

/** Parse `~/.codex/auth.json` into a lent OpenAI Codex OAuth credential. */
export function parseCodexAuthFile(value: unknown): SourcedOAuthCredential | null {
	if (!isRecord(value)) return null;
	const tokens = isRecord(value.tokens) ? value.tokens : undefined;
	if (!tokens || !nonEmpty(tokens.access_token)) return null;

	const accessClaims = decodeJwtClaims(tokens.access_token);
	const idClaims = decodeJwtClaims(tokens.id_token);

	let expires = normalizeEpochMs(accessClaims?.exp);
	if (!Number.isFinite(expires) && nonEmpty(value.last_refresh)) {
		const lastRefresh = Date.parse(value.last_refresh);
		if (Number.isFinite(lastRefresh)) expires = lastRefresh + CODEX_FALLBACK_TTL_MS;
	}
	if (!Number.isFinite(expires) || expires <= 0) return null;

	const accessAuth = isRecord(accessClaims?.[CODEX_AUTH_CLAIM]) ? accessClaims[CODEX_AUTH_CLAIM] : undefined;
	const idAuth = isRecord(idClaims?.[CODEX_AUTH_CLAIM]) ? idClaims[CODEX_AUTH_CLAIM] : undefined;
	const accessProfile = isRecord(accessClaims?.[CODEX_PROFILE_CLAIM])
		? accessClaims[CODEX_PROFILE_CLAIM]
		: undefined;
	const idProfile = isRecord(idClaims?.[CODEX_PROFILE_CLAIM]) ? idClaims[CODEX_PROFILE_CLAIM] : undefined;

	const accountId =
		(nonEmpty(accessAuth?.chatgpt_account_id) ? accessAuth.chatgpt_account_id : undefined) ??
		(nonEmpty(idAuth?.chatgpt_account_id) ? idAuth.chatgpt_account_id : undefined) ??
		(nonEmpty(tokens.account_id) ? tokens.account_id : undefined);
	const emailRaw =
		(nonEmpty(accessProfile?.email) ? accessProfile.email : undefined) ??
		(nonEmpty(idProfile?.email) ? idProfile.email : undefined) ??
		(nonEmpty(idClaims?.email) ? idClaims.email : undefined);
	const email = emailRaw?.trim().toLowerCase();
	const planType =
		(nonEmpty(accessAuth?.chatgpt_plan_type) ? accessAuth.chatgpt_plan_type : undefined) ??
		(nonEmpty(idAuth?.chatgpt_plan_type) ? idAuth.chatgpt_plan_type : undefined);

	return {
		access: tokens.access_token,
		expires,
		...(accountId ? { accountId, orgId: accountId } : {}),
		...(email ? { email } : {}),
		...(planType ? { orgName: planType.trim().toLowerCase() } : {}),
	};
}

/** Parse `~/.gemini/antigravity-cli/antigravity-oauth-token` into a lent Antigravity CLI credential. */
export function parseAntigravityTokenFile(value: unknown): SourcedOAuthCredential | null {
	if (!isRecord(value)) return null;
	if (value.auth_method !== "consumer") return null;
	const token = isRecord(value.token) ? value.token : undefined;
	if (!token || !nonEmpty(token.access_token)) return null;
	const expires = typeof token.expiry === "string" ? Date.parse(token.expiry) : Number.NaN;
	if (!Number.isFinite(expires) || expires <= 0) return null;

	const idClaims = decodeJwtClaims(value.id_token);
	const email =
		(nonEmpty(idClaims?.email) ? idClaims.email : undefined) ??
		(nonEmpty(value.id_token_email) ? value.id_token_email : undefined);
	const accountId = nonEmpty(idClaims?.sub) ? idClaims.sub : undefined;

	return {
		access: token.access_token,
		expires,
		...(email ? { email } : {}),
		...(accountId ? { accountId } : {}),
	};
}

async function readJsonFile(filePath: string): Promise<unknown> {
	try {
		const stat = await fs.stat(filePath);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TOKEN_FILE_BYTES) return null;
		const text = await fs.readFile(filePath, "utf8");
		return JSON.parse(text);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT" && code !== "EACCES") {
			logger.debug("External token file could not be read", { path: filePath, error: String(error) });
		}
		return null;
	}
}

export function createTokenFileSource(
	filePath: string,
	parse: (value: unknown) => SourcedOAuthCredential | null,
	pollMs = POLL_MS,
): CredentialSource {
	const resolved = expandUserPath(filePath);
	const readCurrent = async (): Promise<SourcedOAuthCredential | null> => {
		const raw = await readJsonFile(resolved);
		return raw === null ? null : parse(raw);
	};
	return {
		pollMs,
		async list(): Promise<SourcedCredential[]> {
			const credential = await readCurrent();
			return credential ? [{ key: resolved, credential }] : [];
		},
		async fetch(key: string): Promise<SourcedOAuthCredential | null> {
			if (key !== resolved) return null;
			return readCurrent();
		},
	};
}

export interface ExternalTokenFilePaths {
	claude?: string;
	codex?: string;
	antigravity?: string;
}

/** Register read-only host token-file sources on `authStorage` and await their initial load. */
export async function attachExternalTokenFileSources(
	authStorage: AuthStorage,
	paths: ExternalTokenFilePaths,
): Promise<void> {
	let attached = false;
	const entries: Array<[string, string | undefined, (v: unknown) => SourcedOAuthCredential | null]> = [
		["anthropic", paths.claude, parseClaudeCredentialsFile],
		["openai-codex", paths.codex, parseCodexAuthFile],
		["antigravity-cli", paths.antigravity, parseAntigravityTokenFile],
	];
	for (const [provider, filePath, parser] of entries) {
		if (!nonEmpty(filePath)) continue;
		authStorage.credentials.setSource(provider, createTokenFileSource(filePath, parser));
		attached = true;
	}
	if (attached) {
		await authStorage.credentials.revalidate();
	}
}

/** Resolve operator-layer `auth.tokenFiles.*` settings and attach any configured token files. */
export async function attachConfiguredTokenFiles(authStorage: AuthStorage, settings: Settings): Promise<void> {
	if (!cfgOperatorTokenFilesEnabled.get(settings)) return;
	await attachExternalTokenFileSources(authStorage, {
		claude: cfgOperatorTokenFileClaude.get(settings),
		codex: cfgOperatorTokenFileCodex.get(settings),
		antigravity: cfgOperatorTokenFileAntigravity.get(settings),
	});
}
