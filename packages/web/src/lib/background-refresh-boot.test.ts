import {describe, expect, it, vi} from "vite-plus/test";

const {startGitWatcher, startReadyBuffer, logError, startPeriodicSweep, onProjects, enqueueRefresh, projects} =
	vi.hoisted(() => (
	{
		projects: [] as Array<
		{
			name: string;
		}>,
		enqueueRefresh: vi.fn<(job: {kind: string; project: string; force?: boolean}) => void>(),
		startPeriodicSweep: vi.fn<() => void>(),
		onProjects: vi.fn<() => void>(),
		startGitWatcher: vi.fn<() => Promise<void>>(),
		startReadyBuffer: vi.fn<() => Promise<void>>(async () => Promise.resolve()),
		logError: vi.fn<(...args: unknown[]) => void>(),
	}));

vi.mock("./resource-probe.js", () => (
{
	installResourceProbe: async () => Promise.resolve(),
}));
vi.mock("./git-watcher.js", () => (
{
	startGitWatcher,
}));
vi.mock("./ready-buffer-server.js", () => (
{
	startReadyBuffer,
}));
vi.mock("./refresh-scheduler.js", () => (
{
	enqueueRefresh,
	startPeriodicSweep,
}));
vi.mock("./server-fns.js", () => (
{
	listProjects: async () => Promise.resolve(projects),
}));
vi.mock("./project-events.js", () => (
{
	projectEmitter:
	{
		on: onProjects,
	},
}));
vi.mock("@wip/shared/services/logger-pino.js", () => (
{
	log:
	{
		general:
		{
			error: logError,
			warn: vi.fn<() => void>(),
			info: vi.fn<() => void>(),
		},
	},
}));

const {ensureBackgroundRefresh} = await import("./background-refresh.js");
const {backgroundFailureState} = await import("./ready-buffer-instance.js");
const {readyBufferEmitter} = await import("./ready-buffer-events.js");

describe("ensureBackgroundRefresh", () =>
{
	it("leaves a failed bootstrap failed, logged once and named in the Ready to Land state, with no retry timer", async () =>
	{
		vi.useFakeTimers();
		const emitted: unknown[] = [];
		const onState = (state: unknown) =>
		{
			emitted.push(state);
		};
		readyBufferEmitter.on("state", onState);
		try
		{
			startReadyBuffer.mockRejectedValueOnce(new Error("EACCES: permission denied, open 'ready-buffer.lock'"));

			ensureBackgroundRefresh();
			await vi.advanceTimersByTimeAsync(0);
			const failed =
			{
				slots: 0,
				ready: [],
				inFlight: [],
				next: [],
				stoppedProjects: [],
				backgroundFailure: "EACCES: permission denied, open 'ready-buffer.lock'",
			};
			expect(
				{
					timers: vi.getTimerCount(),
					emitted,
					state: backgroundFailureState(),
				},
			).toStrictEqual(
				{
					timers: 0,
					emitted: [failed],
					state: failed,
				},
			);

			// Later calls and time start nothing again.
			ensureBackgroundRefresh();
			await vi.advanceTimersByTimeAsync(10 * 60_000);
			expect(
				{
					watcherCalls: startGitWatcher.mock.calls.length,
					readyBufferCalls: startReadyBuffer.mock.calls.length,
					sweeps: startPeriodicSweep.mock.calls.length,
					projectListeners: onProjects.mock.calls.length,
					errors: logError.mock.calls.map(([, message]) => message),
				},
			).toStrictEqual(
				{
					watcherCalls: 1,
					readyBufferCalls: 1,
					sweeps: 1,
					projectListeners: 1,
					errors: ["Background refresh bootstrap failed"],
				},
			);
		}
		finally
		{
			readyBufferEmitter.off("state", onState);
			vi.useRealTimers();
		}
	});

	it("enqueues every project's refresh at boot, unforced, so a cache invalidated before a restart is reread right away", async () =>
	{
		vi.useFakeTimers();
		try
		{
			vi.resetModules();
			startReadyBuffer.mockClear();
			enqueueRefresh.mockClear();
			projects.splice(
				0,
				projects.length,
				{
					name: "gadgets",
				},
				{
					name: "sprockets",
				},
			);
			const fresh = await import("./background-refresh.js");

			fresh.ensureBackgroundRefresh();
			await vi.advanceTimersByTimeAsync(0);
			expect(enqueueRefresh.mock.calls.map(([job]) => [job.kind, job.project, job.force])).toStrictEqual([
				["children", "gadgets", false],
				["todos", "gadgets", false],
				["merge-status", "gadgets", false],
				["children", "sprockets", false],
				["todos", "sprockets", false],
				["merge-status", "sprockets", false],
			]);
		}
		finally
		{
			projects.splice(0, projects.length);
			vi.useRealTimers();
		}
	});
});
