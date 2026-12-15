/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Terminal host mouse and focus reporting.
 */
import { expect, it, vi } from "bun:test";
import { createSurface, type PresentedFrame, signal } from "@oh-my-pi/pi-tui";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { memoryHost } from "../helpers/ttui1";

/** A canvas role drawing rows `a` and `b`, each one hit carrying its letter; `>` marks the hovered row. */
defineRolePainter("canvas", "test.history-hits", (node, cx) => {
	const hover = cx.hovered(node)?.item;
	return {
		rows: ["a", "b"].map(item => (item === hover ? `> ${item}` : item)),
		hits: ["a", "b"].map((item, row) => ({ row, col: 0, width: cx.width, height: 1, node, item })),
	};
});

it("routes clicks and hover below visible history and ignores reports over that history", async () => {
	const memory = memoryTerminal({ columns: 20, rows: 6, driver: { resizeScrollback: "preserve" } });
	const driver = createTerminalDriver(memory.options);
	const selected: string[] = [];
	const surface = createSurface(() => ({
		main: <rows lines={["1", "2", "3", "4", "5"]} />,
		dock: <canvas role="test.history-hits" paint={() => []} onSelect={item => selected.push(item)} />,
	}));
	const backend = new TermBackend({ surface, driver, theme: () => loadThemeSync("dark") });
	await driver.start();
	try {
		backend.start();
		settle(surface.main()[0]!);
		backend.renderNow();
		expect(backend.retired(surface.main()[0]!)).toBe(true);
		// The whole settled block retired; the last four history rows remain above the two live rows.
		memory.feed("\x1b[<35;1;6M");
		expect(backend.environment.hover?.()?.item).toBe("b");
		memory.feed("\x1b[<0;1;5M");
		memory.feed("\x1b[<0;1;1M");
		expect(selected).toEqual(["a"]);
		expect(backend.environment.hover?.()).toBeNull();
	} finally {
		backend.stop();
		await driver.stop();
		surface.dispose();
	}
});

it("forgets the hovered hit when pointer tracking turns off", async () => {
	const seen: (string | undefined)[] = [];
	defineRolePainter("canvas", "test.host-hover", (node, cx) => {
		seen.push(cx.hovered(node)?.item);
		return {
			rows: ["a", "b"],
			hits: [0, 1].map(i => ({ row: i, col: 0, width: cx.width, height: 1, node, item: `r${i}` })),
		};
	});
	await using s = await memoryHost(() => ({ main: <canvas role="test.host-hover" paint={() => []} /> }));
	s.host.setMouse("any");
	const lastSeen = async (): Promise<string | undefined> => {
		await Bun.sleep(40);
		return seen.at(-1);
	};
	// SGR motion (no button) over the second row of the canvas, wherever it is on screen.
	for (let row = 1; row <= 6 && (await lastSeen()) === undefined; row++) s.term.feed(`\x1b[<35;1;${row}M`);
	expect(seen.at(-1)).toMatch(/^r[01]$/);
	s.host.setMouse("off");
	expect(await lastSeen()).toBeUndefined();
});

it("keeps inline focus reporting across mouse changes and suspend, and releases it on stop", async () => {
	const focusOn = "\x1b[?1004h";
	const focusOff = "\x1b[?1004l";
	await using s = await memoryHost(() => ({ main: <rows lines={["inline"]} /> }));
	const startup = s.term.output.join("");
	expect(startup).toContain(focusOn);
	for (const mode of [1000, 1002, 1003, 1006]) expect(startup).not.toContain(`\x1b[?${mode}h`);

	s.host.setMouse("any");
	s.host.setMouse("off");
	expect(s.term.output.join("")).not.toContain(focusOff);

	const beforeSuspend = s.term.output.length;
	const beforeResume = await s.host.suspend(async () => {
		expect(s.term.output.slice(beforeSuspend).join("")).toContain(focusOff);
		return s.term.output.length;
	});
	expect(s.term.output.slice(beforeResume).join("")).toContain(focusOn);

	const beforeStop = s.term.output.length;
	await s.host.stop();
	expect(s.term.output.slice(beforeStop).join("")).toContain(focusOff);
});

it("does not restart or re-enable focus reporting when stopped during suspend", async () => {
	await using s = await memoryHost(() => ({ main: <rows lines={["inline"]} /> }));
	let afterStop = 0;
	await s.host.suspend(async () => {
		await s.host.stop();
		afterStop = s.term.output.length;
	});
	expect(s.term.output.slice(afterStop).join("")).not.toContain("\x1b[?1004h");
});

it.each(["regular", "smooth"])("pauses %s animation but not transcript updates on focus-out", async cadence => {
	const animating = signal(false);
	const showElapsed = signal(false);
	const role = `test.focus-${cadence}`;
	defineRolePainter("rows", role, (_node, cx) => ({
		rows: [animating() ? `animation ${cx.now(cadence === "smooth")}` : "idle"],
	}));
	const live = signal(["initial"]);
	await using s = await memoryHost(
		() => ({
			main: [
				<rows key="old" lines={["retiring"]} />,
				<col key="live">
					<rows lines={live} />
					{() => (showElapsed() ? <elapsed age={0} /> : null)}
				</col>,
			],
			dock: <rows role={role} lines={[]} />,
		}),
		{ host: { frameInterval: 0, separator: () => 0, spinnerInterval: 80 } },
	);
	// Keep the terminal driver's asynchronous startup and handback on real timers.
	vi.useFakeTimers({ now: 0 });
	try {
		animating.set(true);
		s.host.presentNow();
		const frames: PresentedFrame[] = [];
		s.host.onFrame(frame => frames.push(frame));
		const viewport = () => frames.at(-1)?.viewport.map(row => Bun.stripANSI(row).trimEnd());

		const interval = cadence === "smooth" ? 50 : 80;
		vi.advanceTimersByTime(interval);
		expect(viewport()).toContain(`animation ${interval}`);

		s.term.feed("\x1b[O\x1b[O");
		const beforePause = frames.length;
		vi.advanceTimersByTime(5000);
		expect(frames).toHaveLength(beforePause);

		settle(s.surface.main()[0]!);
		live.set(["new transcript", "two", "three", "four"]);
		showElapsed.set(true);
		vi.advanceTimersByTime(2);
		expect(viewport()).toContain("new transcript");
		expect(viewport()).toContain("0ms");
		expect(viewport()).toContain(`animation ${interval}`);
		expect(frames.slice(beforePause).flatMap(frame => frame.history)).toContain("retiring");

		const afterContent = frames.length;
		vi.advanceTimersByTime(1000);
		expect(frames).toHaveLength(afterContent);

		s.term.feed("\x1b[I");
		s.host.presentNow();
		const resumed = Date.now();
		expect(viewport()).toContain(`animation ${resumed}`);
		// Hidden elapsed node revealed 5s after focus-out and refocused 1s later: 1.0s, not 6.0s.
		expect(viewport()).toContain("1.0s");

		const afterResume = frames.length;
		s.term.feed("\x1b[I");
		vi.advanceTimersByTime(1);
		expect(frames).toHaveLength(afterResume);
		vi.advanceTimersByTime(interval - 1);
		expect(viewport()).toContain(`animation ${resumed + interval}`);
	} finally {
		vi.useRealTimers();
	}
});
