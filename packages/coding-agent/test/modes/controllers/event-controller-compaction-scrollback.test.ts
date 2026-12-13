/**
 * When `display.collapseCompacted` is off (the default), both compaction paths append the
 * summary divider in place without wiping scrollback or replaying the welcome banner; when
 * collapsing is enabled, both fall back to rebuilding the transcript (#12140).
 */
import { describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { compactionLabel } from "@oh-my-pi/pi-coding-agent/session/compaction/labels";
import { setCompactionPresentation } from "@oh-my-pi/pi-coding-agent/session/compaction/presentation";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

describe.each([false, true])("compaction scrollback pairing (collapseCompacted=%p)", collapseCompacted => {
	async function initSettings() {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": collapseCompacted } });
	}

	it("appends inline or rebuilds at auto_compaction_end per collapseCompacted", async () => {
		await initSettings();
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		await controller.handleEvent({
			type: "auto_compaction_end",
			action: "snapcompact",
			result: { summary: "compacted summary", firstKeptEntryId: "entry-1", tokensBefore: 100_000 },
			aborted: false,
			willRetry: false,
		});
		controller.dispose();
		expect(ctx.appendCompactionDivider).toHaveBeenCalledTimes(1);
		expect(ctx.rebuildChatFromMessages).toHaveBeenCalledTimes(collapseCompacted ? 1 : 0);
		expect(ctx.statusLine.refresh).toHaveBeenCalled();
	});

	it.each([
		{ action: "shake" as const, errorMessage: undefined },
		{ action: "spotlight" as const, errorMessage: undefined },
		{ action: "spotlight" as const, errorMessage: "Context still exceeds the limit" },
	])("keeps scrollback after $action ($errorMessage)", async ({ action, errorMessage }) => {
		await initSettings();
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		await controller.handleEvent({
			type: "auto_compaction_end",
			action,
			result: undefined,
			errorMessage,
			aborted: false,
			willRetry: false,
		});
		controller.dispose();
		expect(ctx.rebuildChatFromMessages).not.toHaveBeenCalled();
		expect(ctx.statusLine.refresh).toHaveBeenCalled();
		if (errorMessage !== undefined) {
			expect(ctx.showWarning).toHaveBeenCalledWith(errorMessage);
			expect(ctx.showStatus).not.toHaveBeenCalled();
		} else expect(ctx.showWarning).not.toHaveBeenCalled();
	});

	it("distinguishes known cold compaction from a skipped handoff", async () => {
		await initSettings();
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		const start = { type: "auto_compaction_start", action: "handoff", reason: "idle" } as const;
		setCompactionPresentation(start, { method: "handoff", trigger: "cold-resume" });
		await controller.handleEvent(start);
		expect(ctx.showWorking).toHaveBeenCalledWith(
			"compaction",
			expect.objectContaining({
				label: `${compactionLabel("handoff", "running", currentTheme().symbols, "cold-resume")}…`,
			}),
		);
		await controller.handleEvent({
			type: "auto_compaction_end",
			action: "handoff",
			skipped: true,
			aborted: false,
			willRetry: false,
			result: undefined,
		});
		expect(ctx.showStatus).not.toHaveBeenCalled();
		expect(ctx.renderInitialMessages).not.toHaveBeenCalled();
		controller.dispose();
	});

	it("appends inline or rebuilds after /compact per collapseCompacted", async () => {
		await initSettings();
		const replayHistory = vi.fn();
		const ctx = createInteractiveModeContext({
			session: { compact: vi.fn(async () => ({ summary: "s", firstKeptEntryId: "e", tokensBefore: 1 })) },
			eventController: {
				compactionWorkingSpec: () => undefined,
				setManualCompactionSpec: () => {},
				clearManualCompactionSpec: () => {},
			},
			shell: { host: { replayHistory } } as unknown as InteractiveModeContext["shell"],
		});
		await new CommandController(ctx).executeCompaction();
		expect(ctx.showWorking).toHaveBeenCalledWith(
			"maintenance",
			expect.objectContaining({ label: expect.stringMatching(/Compacting…$/) }),
		);
		expect(ctx.working).toBeUndefined();
		expect(ctx.appendCompactionDivider).toHaveBeenCalledTimes(1);
		expect(ctx.rebuildChatFromMessages).toHaveBeenCalledTimes(collapseCompacted ? 1 : 0);
		expect(replayHistory).toHaveBeenCalledTimes(collapseCompacted ? 1 : 0);
	});
});

describe("overflow auto-compaction error banner dismissal", () => {
	it("clears the pinned overflow error banner when overflow compaction starts", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		const failed: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "antigravity-acp",
			provider: "antigravity-cli",
			model: "gemini-4-neon",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage:
				"Antigravity CLI conversation replay is 255757 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
			timestamp: Date.now(),
		};
		await controller.handleEvent({ type: "message_start", message: failed });
		await controller.handleEvent({ type: "message_end", message: failed });
		expect(ctx.showPinnedError).toHaveBeenCalledTimes(1);

		await controller.handleEvent({
			type: "auto_compaction_start",
			reason: "overflow",
			action: "snapcompact",
		});
		expect(ctx.clearPinnedError).toHaveBeenCalledTimes(1);
		controller.dispose();
	});
});
