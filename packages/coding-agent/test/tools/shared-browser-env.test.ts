import { describe, expect, it } from "bun:test";
import { sharedBrowserEnv } from "@oh-my-pi/pi-coding-agent/tools/browser/shared-daemon";

describe("sharedBrowserEnv", () => {
	it("removes credentials from the daemon's browser environment without mutating the input", () => {
		const base = {
			ANTHROPIC_API_KEY: "synthetic",
			OPENAI_API_KEY: "synthetic",
			GITHUB_TOKEN: "synthetic",
			AWS_SECRET_ACCESS_KEY: "synthetic",
			SSH_AUTH_SOCK: "/tmp/test-ssh.sock",
			DB_PASSWORD: "synthetic",
			DATABASE_URL: "postgresql://user:pass@database.example/db",
			REDIS_URL: "redis://:pass@cache.example/0",
			INTERNAL_URL: "https://internal.example/",
		};
		const original = { ...base };

		expect(sharedBrowserEnv(base)).toEqual({ INTERNAL_URL: "https://internal.example/" });
		expect(base).toEqual(original);
	});

	it("keeps display, system, and proxy settings needed by Chromium, including proxy authentication", () => {
		const browserEnv = {
			DISPLAY: ":0",
			WAYLAND_DISPLAY: "wayland-0",
			XAUTHORITY: "/home/browser/.Xauthority",
			XDG_RUNTIME_DIR: "/run/user/1000",
			DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
			HOME: "/home/browser",
			PATH: "/usr/bin:/bin",
			LANG: "en_US.UTF-8",
			TMPDIR: "/tmp/browser",
			HTTP_PROXY: "http://user:pass@proxy.example:8080",
			https_proxy: "https://user:pass@proxy.example:8443",
			ALL_PROXY: "socks5://user:pass@proxy.example:1080",
			FTP_PROXY: "http://user:pass@proxy.example:8080",
			NO_PROXY: "localhost,127.0.0.1",
		};

		expect(sharedBrowserEnv({ ...browserEnv, OTHER_PROXY: "http://user:pass@proxy.example" })).toEqual(browserEnv);
	});
});
