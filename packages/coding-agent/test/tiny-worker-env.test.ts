import { describe, expect, it, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersTinyModelDevice } from "@oh-my-pi/pi-coding-agent/session/settings";
import { nativeLibraryPathOverlay, workerEnvFromParent } from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import { tinyWorkerEnvOverlay } from "@oh-my-pi/pi-coding-agent/tiny/title-client";

describe("workerEnvFromParent", () => {
	it("keeps project, agent, config, and home dotenv secrets out of the worker unless explicitly overlaid", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-worker-env-"));
		const cwd = path.join(root, "project");
		const home = path.join(root, "home");
		const agentDir = path.join(home, "agent");
		try {
			await Bun.write(
				path.join(cwd, ".env"),
				"WORKER_DOTENV_SECRET=from-project-dotenv\nWORKER_SHELL_EXPORT=from-project-dotenv\n",
			);
			await Bun.write(path.join(agentDir, ".env"), "WORKER_AGENT_SECRET=from-agent-dotenv\n");
			await Bun.write(path.join(home, ".omp", ".env"), "WORKER_CONFIG_SECRET=from-config-dotenv\n");
			await Bun.write(path.join(home, ".env"), "WORKER_HOME_SECRET=from-home-dotenv\n");
			const workerClient = path.resolve(import.meta.dir, "../src/subprocess/worker-client.ts");
			const script = `
				import { workerEnvFromParent } from ${JSON.stringify(workerClient)};
				const worker = workerEnvFromParent();
				const overlaid = workerEnvFromParent({ WORKER_DOTENV_SECRET: "from-overlay" });
				process.stdout.write(JSON.stringify({
					parentSecrets: [
						process.env.WORKER_DOTENV_SECRET,
						process.env.WORKER_AGENT_SECRET,
						process.env.WORKER_CONFIG_SECRET,
						process.env.WORKER_HOME_SECRET,
					],
					workerSecrets: [
						worker.WORKER_DOTENV_SECRET ?? null,
						worker.WORKER_AGENT_SECRET ?? null,
						worker.WORKER_CONFIG_SECRET ?? null,
						worker.WORKER_HOME_SECRET ?? null,
					],
					shellExport: worker.WORKER_SHELL_EXPORT,
					overlaidSecret: overlaid.WORKER_DOTENV_SECRET,
				}));
			`;
			const proc = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
				cwd,
				env: {
					HOME: home,
					USERPROFILE: home,
					PI_CODING_AGENT_DIR: agentDir,
					WORKER_SHELL_EXPORT: "from-shell",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({
				parentSecrets: ["from-project-dotenv", "from-agent-dotenv", "from-config-dotenv", "from-home-dotenv"],
				workerSecrets: [null, null, null, null],
				shellExport: "from-shell",
				overlaidSecret: "from-overlay",
			});
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("drops inherited git repo-location overrides but keeps an explicit overlay", () => {
		// Managed PTY daemons spawn from this snapshot; an inherited GIT_DIR targets the wrong worktree (#11082).
		const previous = process.env.GIT_DIR;
		process.env.GIT_DIR = "/primary/.git";
		try {
			const env = workerEnvFromParent({ GIT_WORK_TREE: "/secondary", OMP_WORKER_ENV_PROBE: "kept" });
			expect(env.GIT_DIR).toBeUndefined();
			expect(env.GIT_WORK_TREE).toBe("/secondary");
			expect(env.OMP_WORKER_ENV_PROBE).toBe("kept");
		} finally {
			if (previous === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = previous;
		}
	});
});

test.each([
	["cuda", "fp16", { PI_TINY_DEVICE: "cuda", PI_TINY_DTYPE: "fp16" }],
	["default", "default", {}],
	[undefined, undefined, {}],
])("tinyWorkerEnvOverlay(%p, %p) maps only non-default settings", (device, dtype, expected) => {
	expect(tinyWorkerEnvOverlay(device, dtype)).toEqual(expected);
});

describe("PI_TINY_DEVICE", () => {
	it("wins over the persisted setting case-insensitively and ignores unknown devices", () => {
		const previous = process.env.PI_TINY_DEVICE;
		const settings = Settings.isolated();
		cfgProvidersTinyModelDevice.set(settings, "cuda");
		try {
			process.env.PI_TINY_DEVICE = "CPU";
			expect(cfgProvidersTinyModelDevice.get(settings)).toBe("cpu");
			process.env.PI_TINY_DEVICE = "quantum";
			expect(cfgProvidersTinyModelDevice.get(settings)).toBe("cuda");
		} finally {
			if (previous === undefined) delete process.env.PI_TINY_DEVICE;
			else process.env.PI_TINY_DEVICE = previous;
		}
	});
});

test.each<[string, Record<string, string>, NodeJS.Platform, Record<string, string>]>([
	[
		"appends advertised dirs after an inherited LD_LIBRARY_PATH",
		{ LD_LIBRARY_PATH: "/inherited", OMP_NATIVE_LIBRARY_PATH: "/store/gcc/lib" },
		"linux",
		{ LD_LIBRARY_PATH: "/inherited:/store/gcc/lib" },
	],
	[
		"uses the advertised dirs alone when nothing is inherited",
		{ OMP_NATIVE_LIBRARY_PATH: "/store/gcc/lib:/store/libgcc/lib" },
		"linux",
		{ LD_LIBRARY_PATH: "/store/gcc/lib:/store/libgcc/lib" },
	],
	["stays out of the env on darwin", { OMP_NATIVE_LIBRARY_PATH: "/store/gcc/lib" }, "darwin", {}],
	["stays out of the env on win32", { OMP_NATIVE_LIBRARY_PATH: "/store/gcc/lib" }, "win32", {}],
	["stays out when no dirs are advertised", { LD_LIBRARY_PATH: "/inherited" }, "linux", {}],
	["stays out when the advertised dirs are empty", { OMP_NATIVE_LIBRARY_PATH: "" }, "linux", {}],
])("nativeLibraryPathOverlay %s", (_label, env, platform, expected) => {
	expect(nativeLibraryPathOverlay(env, platform)).toEqual(expected);
});
