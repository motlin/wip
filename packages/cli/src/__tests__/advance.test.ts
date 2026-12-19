import {afterEach, describe, expect, it, vi} from "vite-plus/test";
import {loadTestConfig} from "./test-config.js";

import type {AdvancePlan, ProjectInfo, ReportNode} from "@wip/shared";

type Shared = typeof import("@wip/shared");
// @wip/shared exports only what cli and web import, so the actions type comes from the factory that returns it.
type AdvanceActions = Awaited<ReturnType<Shared["createGitActions"]>>;

vi.mock("@wip/shared", async (importOriginal) => (
{
	admits: (await importOriginal<Shared>()).admits,
	DEFAULT_ADMISSION_THRESHOLDS: (await importOriginal<Shared>()).DEFAULT_ADMISSION_THRESHOLDS,
	getProjectsDirs: vi.fn<Shared["getProjectsDirs"]>((flag?: string) => [flag ?? "/tmp/fake-projects"]),
	discoverAllProjects: vi.fn<Shared["discoverAllProjects"]>(),
	matchesFilters: vi.fn<Shared["matchesFilters"]>((name: string) => name !== "excluded"),
	planProject: vi.fn<Shared["planProject"]>(),
	resolveAdvanceConcurrency: vi.fn<Shared["resolveAdvanceConcurrency"]>(() => 3),
	createGitActions: vi.fn<Shared["createGitActions"]>(),
	createRepoResourceLock: vi.fn<Shared["createRepoResourceLock"]>(() => async () => Promise.resolve(() => {})),
	createMachineBuildLock: vi.fn<Shared["createMachineBuildLock"]>(() => async () => Promise.resolve(() => {})),
	advanceProject: vi.fn<Shared["advanceProject"]>(),
	renderTree: vi.fn<Shared["renderTree"]>(() => "TREE"),
	createSystemProbe: vi.fn<Shared["createSystemProbe"]>(),
	getAllAdvanceConfig: vi.fn<Shared["getAllAdvanceConfig"]>(() => [
		{
			project: "alpha",
			concurrency: 4,
		},
		{
			project: "beta",
			concurrency: 1,
		},
	]),
	setAdvanceConfig: vi.fn<Shared["setAdvanceConfig"]>(),
}));

import
{
	advanceProject,
	createGitActions,
	createSystemProbe,
	discoverAllProjects,
	planProject,
	renderTree,
	resolveAdvanceConcurrency,
	setAdvanceConfig,
} from "@wip/shared";

function proj(name: string, overrides: Partial<ProjectInfo> = {}): ProjectInfo
{
	return {
		name,
		dir: `/tmp/fake-projects/${name}`,
		remote: `u/${name}`,
		originRemote: "origin",
		upstreamRemote: "upstream",
		upstreamBranch: "main",
		upstreamRef: "upstream/main",
		dirty: false,
		detachedHead: false,
		branchCount: 1,
		hasTestConfigured: true,
		rebaseInProgress: false,
		...overrides,
	};
}

function plan(project: string, unitCount: number, needsTest: boolean): AdvancePlan
{
	return {
		project,
		upstreamRef: "upstream/main",
		units: Array.from(
			{
				length: unitCount,
			},
			(_, index) => (
			{
				id: `${project}-unit-${index}`,
				project,
				branch: `${project}-branch-${index}`,
				tipSha: String(index).repeat(40),
				patchId: "",
				chain: [String(index).repeat(40)],
				dependsOn: [],
				worktreeRequired: false,
			}),
		),
		baseline:
		{
			sha: "f".repeat(40),
			needsTest,
		},
	};
}

const plans: Record<string, AdvancePlan> =
{
	alpha: plan("alpha", 2, false),
	idle: plan("idle", 0, false),
	beta: plan("beta", 0, true),
};

function stripAnsi(text: string): string
{
	// eslint-disable-next-line no-control-regex
	return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function capture()
{
	const lines: string[] = [];
	const errors: string[] = [];
	const originalLog = console.log;
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) =>
	{
		errors.push(String(chunk));
		return true;
	});
	console.log = (...args: unknown[]) =>
	{
		lines.push(args.map(String).join(" "));
	};
	return {
		lines,
		errors,
		restore: () =>
		{
			console.log = originalLog;
			stderr.mockRestore();
		},
	};
}

const projects = [
	proj(
		"dirty",
		{
			dirty: true,
		},
	),
	proj(
		"detached",
		{
			detachedHead: true,
		},
	),
	proj(
		"untested",
		{
			hasTestConfigured: false,
		},
	),
	proj("excluded"),
	proj("idle"),
	proj("alpha"),
	proj("beta"),
];

describe("wip advance", () =>
{
	const restores: Array<() => void> = [];
	afterEach(() =>
	{
		for (const r of restores.splice(0)) r();
		vi.clearAllMocks();
	});

	it("plans only clean, tested, matching projects with work to do", async () =>
	{
		vi.mocked(discoverAllProjects).mockResolvedValue(projects);
		vi.mocked(planProject).mockImplementation(async ({project}) => await Promise.resolve(plans[project]!));
		const c = capture();
		restores.push(c.restore);

		const {default: AdvancePlanCommand} = await import("../commands/advance/plan.js");
		const result = await AdvancePlanCommand.run(["--projects-dir", "/tmp/fake-projects"], await loadTestConfig());
		c.restore();

		expect(
			{
				result,
				output: c.lines,
				planned: vi.mocked(planProject).mock.calls,
			},
		).toStrictEqual(
			{
				result: [
					{
						...plans.alpha,
						dir: "/tmp/fake-projects/alpha",
						upstreamRemote: "upstream",
						upstreamBranch: "main",
						concurrency: 3,
					},
					{
						...plans.beta,
						dir: "/tmp/fake-projects/beta",
						upstreamRemote: "upstream",
						upstreamBranch: "main",
						concurrency: 3,
					},
				],
				output: ["alpha: 2 unit(s), concurrency 3", "beta: 0 unit(s), concurrency 3, baseline needs test"],
				planned: [
					[
						{
							project: "idle",
							dir: "/tmp/fake-projects/idle",
							upstreamRef: "upstream/main",
						},
					],
					[
						{
							project: "alpha",
							dir: "/tmp/fake-projects/alpha",
							upstreamRef: "upstream/main",
						},
					],
					[
						{
							project: "beta",
							dir: "/tmp/fake-projects/beta",
							upstreamRef: "upstream/main",
						},
					],
				],
			},
		);
	});

	it("plans a named project even when the filters exclude it", async () =>
	{
		vi.mocked(discoverAllProjects).mockResolvedValue(projects);
		vi.mocked(planProject).mockResolvedValue(plan("excluded", 1, false));
		const c = capture();
		restores.push(c.restore);

		const {default: AdvancePlanCommand} = await import("../commands/advance/plan.js");
		const result = await AdvancePlanCommand.run(["excluded"], await loadTestConfig());
		c.restore();

		expect(
			{
				projects: result.map((p) => p.project),
				output: c.lines,
			},
		).toStrictEqual(
			{
				projects: ["excluded"],
				output: ["excluded: 1 unit(s), concurrency 3"],
			},
		);
	});

	it("skips dirty, detached and untested projects, advances the rest, and goes red when one does", async () =>
	{
		const actions = {} as AdvanceActions;
		const alphaNode: ReportNode =
		{
			label: "alpha",
			status: "red",
			children: [],
		};
		vi.mocked(discoverAllProjects).mockResolvedValue(projects);
		vi.mocked(planProject).mockImplementation(async ({project}) => await Promise.resolve(plans[project]!));
		vi.mocked(createGitActions).mockResolvedValue(actions);
		vi.mocked(advanceProject).mockImplementation(async (advancePlan, _actions, options) =>
		{
			options?.onEvent?.(
				{
					project: advancePlan.project,
					branch: "topic",
					phase: "rebase",
					status: "start",
				},
			);
			options?.onEvent?.(
				{
					project: advancePlan.project,
					phase: "baseline",
					status: "start",
				},
			);
			options?.onEvent?.(
				{
					project: advancePlan.project,
					phase: "test",
					status: "green",
				},
			);
			options?.onEvent?.(
				{
					project: advancePlan.project,
					phase: "done",
					status: advancePlan.project === "alpha" ? "red" : "green",
				},
			);
			return await Promise.resolve(
				advancePlan.project === "alpha"
					? alphaNode
					:
						{
							label: "beta",
							status: "green",
							children: [],
						},
			);
		});
		const c = capture();
		restores.push(c.restore);

		const {default: Advance} = await import("../commands/advance/index.js");
		const result = await Advance.run(
			["--dry-run", "--global-concurrency", "2", "--load-threshold", "1.5", "--mem-floor", "0.25"],
			await loadTestConfig(),
		);
		c.restore();

		const expectedRoot: ReportNode =
		{
			label: "advance (dry-run)",
			status: "red",
			children: [
				{
					label: "dirty",
					status: "skipped",
					detail: "dirty",
					children: [],
				},
				{
					label: "detached",
					status: "skipped",
					detail: "detached head",
					children: [],
				},
				{
					label: "untested",
					status: "skipped",
					detail: "no test configured",
					children: [],
				},
				alphaNode,
				{
					label: "beta",
					status: "green",
					children: [],
				},
			],
		};
		expect(
			{
				result,
				output: c.lines.map(stripAnsi),
				progress: c.errors.map(stripAnsi),
				gitActions: vi.mocked(createGitActions).mock.calls,
				advanced: vi.mocked(advanceProject).mock.calls.map(([advancePlan, passedActions, options]) => (
				{
					project: advancePlan.project,
					sameActions: passedActions === actions,
					autonomy: options?.autonomy,
					globalConcurrency: options?.globalConcurrency,
					perRepoConcurrency: options?.perRepoConcurrency,
					loadThreshold: options?.loadThreshold,
					memFloor: options?.memFloor,
				})),
				rendered: vi.mocked(renderTree).mock.calls,
			},
		).toStrictEqual(
			{
				result: expectedRoot,
				output: ["✗ alpha", "✓ beta", "TREE"],
				progress: [
					"  alpha/topic rebase…\n",
					"  alpha/ baseline…\n",
					"  beta/topic rebase…\n",
					"  beta/ baseline…\n",
				],
				gitActions: [
					[
						{
							dir: "/tmp/fake-projects/alpha",
							upstreamRef: "upstream/main",
							autonomy: "dry-run",
							project: "alpha",
						},
					],
					[
						{
							dir: "/tmp/fake-projects/beta",
							upstreamRef: "upstream/main",
							autonomy: "dry-run",
							project: "beta",
						},
					],
				],
				advanced: [
					{
						project: "alpha",
						sameActions: true,
						autonomy: "dry-run",
						globalConcurrency: 2,
						perRepoConcurrency: 3,
						loadThreshold: 1.5,
						memFloor: 0.25,
					},
					{
						project: "beta",
						sameActions: true,
						autonomy: "dry-run",
						globalConcurrency: 2,
						perRepoConcurrency: 3,
						loadThreshold: 1.5,
						memFloor: 0.25,
					},
				],
				rendered: [[expectedRoot]],
			},
		);
	});

	it("stays green and prints only JSON with --json", async () =>
	{
		vi.mocked(discoverAllProjects).mockResolvedValue([proj("beta")]);
		vi.mocked(planProject).mockResolvedValue(plans.beta!);
		vi.mocked(createGitActions).mockResolvedValue({} as AdvanceActions);
		vi.mocked(advanceProject).mockImplementation(async (advancePlan, _actions, options) =>
		{
			options?.onEvent?.(
				{
					project: advancePlan.project,
					phase: "rebase",
					status: "start",
				},
			);
			options?.onEvent?.(
				{
					project: advancePlan.project,
					phase: "done",
					status: "green",
				},
			);
			return await Promise.resolve(
				{
					label: "beta",
					status: "green",
					children: [],
				},
			);
		});
		const c = capture();
		restores.push(c.restore);

		const {default: Advance} = await import("../commands/advance/index.js");
		const result = await Advance.run(["beta", "--json"], await loadTestConfig());
		c.restore();

		const expectedRoot: ReportNode =
		{
			label: "advance (run)",
			status: "green",
			children: [
				{
					label: "beta",
					status: "green",
					children: [],
				},
			],
		};
		expect(
			{
				result,
				json: JSON.parse(c.lines.join("\n")),
				progress: c.errors,
				autonomy: vi.mocked(advanceProject).mock.calls.map(([, , options]) => options?.autonomy),
				rendered: vi.mocked(renderTree).mock.calls,
			},
		).toStrictEqual(
			{
				result: expectedRoot,
				json: expectedRoot,
				progress: [],
				autonomy: ["run"],
				rendered: [],
			},
		);
	});

	it.each([
		{
			load: 0.5,
			freeMem: 0.5,
			verdict: "admit",
			ok: true,
		},
		{
			load: 1.5,
			freeMem: 0.5,
			verdict: "hold",
			ok: false,
		},
		{
			load: 0.5,
			freeMem: 0.05,
			verdict: "hold",
			ok: false,
		},
	])("admit says $verdict at load $load and free memory $freeMem", async ({load, freeMem, verdict, ok}) =>
	{
		vi.mocked(createSystemProbe).mockReturnValue(
			{
				loadPerCore: () => load,
				freeMemRatio: () => freeMem,
			},
		);
		const c = capture();
		restores.push(c.restore);

		const {default: AdvanceAdmitCommand} = await import("../commands/advance/admit.js");
		const result = await AdvanceAdmitCommand.run([], await loadTestConfig());
		c.restore();

		expect(
			{
				result,
				output: c.lines,
			},
		).toStrictEqual(
			{
				result:
				{
					loadPerCore: load,
					freeMemRatio: freeMem,
					loadThreshold: 1,
					memFloor: 0.1,
					ok,
				},
				output: [
					`load/core ${load.toFixed(2)} (< 1), free mem ${(freeMem * 100).toFixed(0)}% (> 10%) => ${verdict}`,
				],
			},
		);
	});

	it("config lists every override with no project", async () =>
	{
		const c = capture();
		restores.push(c.restore);

		const {default: AdvanceConfigCommand} = await import("../commands/advance/config.js");
		const result = await AdvanceConfigCommand.run([], await loadTestConfig());
		c.restore();

		expect(
			{
				result,
				output: c.lines,
			},
		).toStrictEqual(
			{
				result: [
					{
						project: "alpha",
						concurrency: 4,
					},
					{
						project: "beta",
						concurrency: 1,
					},
				],
				output: ["alpha=4", "beta=1"],
			},
		);
	});

	it("config sets a project's override when given a value", async () =>
	{
		const c = capture();
		restores.push(c.restore);

		const {default: AdvanceConfigCommand} = await import("../commands/advance/config.js");
		const result = await AdvanceConfigCommand.run(["alpha", "6"], await loadTestConfig());
		c.restore();

		expect(
			{
				result,
				output: c.lines,
				set: vi.mocked(setAdvanceConfig).mock.calls,
			},
		).toStrictEqual(
			{
				result: [
					{
						project: "alpha",
						concurrency: 6,
					},
				],
				output: ["Set alpha concurrency to 6"],
				set: [["alpha", 6]],
			},
		);
	});

	it("config prints a project's effective concurrency, resolved in its directory", async () =>
	{
		vi.mocked(discoverAllProjects).mockResolvedValue([proj("alpha"), proj("beta")]);
		const c = capture();
		restores.push(c.restore);

		const {default: AdvanceConfigCommand} = await import("../commands/advance/config.js");
		const known = await AdvanceConfigCommand.run(["beta"], await loadTestConfig());
		const unknown = await AdvanceConfigCommand.run(["gamma"], await loadTestConfig());
		c.restore();

		expect(
			{
				known,
				unknown,
				output: c.lines,
				resolved: vi.mocked(resolveAdvanceConcurrency).mock.calls,
				set: vi.mocked(setAdvanceConfig).mock.calls,
			},
		).toStrictEqual(
			{
				known: [
					{
						project: "beta",
						concurrency: 3,
					},
				],
				unknown: [
					{
						project: "gamma",
						concurrency: 3,
					},
				],
				output: ["beta=3", "gamma=3"],
				resolved: [
					["beta", "/tmp/fake-projects/beta"],
					["gamma", ""],
				],
				set: [],
			},
		);
	});
});
