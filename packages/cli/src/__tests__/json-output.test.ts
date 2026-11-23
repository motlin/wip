import {describe, it, expect, vi, beforeEach, afterEach} from "vite-plus/test";
import {loadTestConfig} from "./test-config.js";
import path from "node:path";
import * as util from "node:util";

import type {ChildCommit, ProjectInfo} from "@wip/shared";

type Shared = typeof import("@wip/shared");
type Fs = typeof import("node:fs");

// Mock @wip/shared before importing commands
vi.mock("@wip/shared", async () =>
{
	// wip push's PR target and fallback are pure: the real ones decide them.
	const {compareUrl, prRepository, prTokenShortfall} = await vi.importActual<Shared>("@wip/shared");
	return {
		prRepository,
		prTokenShortfall,
		compareUrl,
		createPullRequest: vi.fn<Shared["createPullRequest"]>(),
		getViewerPermission: vi.fn<Shared["getViewerPermission"]>(),
		getProjectsDirs: vi.fn<Shared["getProjectsDirs"]>((flag?: string) => [flag ?? "/tmp/fake-projects"]),
		discoverAllProjects: vi.fn<Shared["discoverAllProjects"]>(),
		getChildCommits: vi.fn<Shared["getChildCommits"]>(),
		getChildren: vi.fn<Shared["getChildren"]>(),
		getPrStatuses: vi
			.fn<
				() => Promise<
				{
					review: Map<string, string>;
					checks: Map<string, string>;
				}>
			>()
			.mockResolvedValue(
				{
					review: new Map(),
					checks: new Map(),
				},
			),
		isDirty: vi.fn<Shared["isDirty"]>(),
		readConfig: vi.fn<Shared["readConfig"]>(),
		getConfigValue: vi.fn<Shared["getConfigValue"]>(),
		setConfigValue: vi.fn<Shared["setConfigValue"]>(),
		unsetConfigValue: vi.fn<Shared["unsetConfigValue"]>(),
		getTestLogDir: vi.fn<Shared["getTestLogDir"]>(() => "/tmp/fake-test-logs"),
		getMiseEnv: vi.fn<Shared["getMiseEnv"]>().mockResolvedValue({}),
		createBranchForChild: vi.fn<Shared["createBranchForChild"]>(
			async (
				_dir: string,
				child:
				{
					branch?: string;
					subject: string;
				},
				_project: string,
			) =>
				await Promise.resolve(
					child.branch ??
						child.subject
							.toLowerCase()
							.replaceAll(/[^a-z0-9]+/g, "-")
							.replace(/^-|-$/g, ""),
				),
		),
		testBranch: vi.fn<Shared["testBranch"]>().mockResolvedValue(
			{
				exitCode: 0,
				logContent: "",
			},
		),
		testFix: vi.fn<Shared["testFix"]>().mockResolvedValue(
			{
				ok: true,
				message: "fixed",
			},
		),
		hasLocalModifications: vi.fn<Shared["hasLocalModifications"]>().mockResolvedValue(false),
		suggestBranchNames: vi.fn<Shared["suggestBranchNames"]>().mockResolvedValue(new Map<string, string>()),
		getBranchName: vi.fn<Shared["getBranchName"]>(() => "mock-branch-name"),
		getDb: vi.fn<Shared["getDb"]>(),
		snoozeItem: vi.fn<Shared["snoozeItem"]>(),
		unsnoozeItem: vi.fn<Shared["unsnoozeItem"]>(),
		clearExpiredSnoozes: vi.fn<Shared["clearExpiredSnoozes"]>(() => 0),
		log:
		{
			subprocess:
			{
				debug: vi.fn<(...args: unknown[]) => void>(),
			},
		},
	};
});

// Mock execa to prevent real process execution
vi.mock("execa", () => (
{
	execa: vi
		.fn<
			() => Promise<
			{
				exitCode: number;
				stdout: string;
				stderr: string;
			}>
		>()
		.mockResolvedValue(
			{
				exitCode: 0,
				stdout: "",
				stderr: "",
			},
		),
}));

// Run queued repo work inline: the real queue probes this machine's load
vi.mock("../lib/repo-queue.js", () => (
{
	runInRepoQueue: async <T>(_project: string, _kind: string, _costClass: string, fn: () => Promise<T>) => await fn(),
	runQueuedGit: async (
		project:
		{
			dir: string;
		},
		_kind: string,
		_costClass: string,
		args: string[],
		env?: NodeJS.ProcessEnv,
	) =>
		await execa(
			"git",
			["-C", project.dir, ...args],
			{
				reject: false,
				...(env
					?
						{
							env,
						}
					: {}),
			},
		),
}));

// Mock fs for test command
vi.mock("node:fs", async () =>
{
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
	return {
		...actual,
		mkdirSync: vi.fn<Fs["mkdirSync"]>(),
		writeFileSync: vi.fn<Fs["writeFileSync"]>(),
		existsSync: vi.fn<Fs["existsSync"]>(actual.existsSync),
	};
});

import
{
	createPullRequest,
	discoverAllProjects,
	getChildCommits,
	getChildren,
	getConfigValue,
	getViewerPermission,
	hasLocalModifications,
	isDirty,
	readConfig,
	testBranch,
	testFix,
} from "@wip/shared";
import {execa} from "execa";
import * as fs from "node:fs";

const fakeProject: ProjectInfo =
{
	name: "test-project",
	dir: "/tmp/fake-projects/test-project",
	remote: "user/test-project",
	originRemote: "origin",
	upstreamRemote: "origin",
	upstreamBranch: "main",
	upstreamRef: "origin/main",
	dirty: false,
	detachedHead: false,
	branchCount: 1,
	hasTestConfigured: true,
	rebaseInProgress: false,
};

const fakeChild: ChildCommit =
{
	sha: "abc123def456789012345678901234567890abcd",
	shortSha: "abc123d",
	subject: "Add feature X",
	date: "2025-01-15",
	branch: "feature-x",
	testStatus: "passed",
	checkStatus: "none",
	skippable: false,
	pushedToRemote: false,
	reviewStatus: "no_pr",
};

const fakeChildFailed: ChildCommit =
{
	sha: "def456789012345678901234567890abcdef1234",
	shortSha: "def4567",
	subject: "Fix bug Y",
	date: "2025-01-16",
	branch: undefined,
	testStatus: "failed",
	checkStatus: "none",
	skippable: false,
	pushedToRemote: false,
	reviewStatus: "no_pr",
};

function stripAnsi(text: string): string
{
	// eslint-disable-next-line no-control-regex
	return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function stageChild(digit: string, subject: string, overrides: Partial<ChildCommit>): ChildCommit
{
	return {
		sha: digit.repeat(40),
		shortSha: digit.repeat(7),
		subject,
		date: "2025-02-01",
		testStatus: "unknown",
		checkStatus: "none",
		skippable: false,
		pushedToRemote: false,
		reviewStatus: "no_pr",
		...overrides,
	};
}

function prChild(digit: string, subject: string, overrides: Partial<ChildCommit>): ChildCommit
{
	return stageChild(
		digit,
		subject,
		{
			branch: `pr-${digit}`,
			prUrl: `https://github.com/user/test-project/pull/${digit}`,
			prNumber: Number(digit),
			pushedToRemote: true,
			testStatus: "passed",
			...overrides,
		},
	);
}

/**
 * Capture all console.log output during command execution.
 * oclif's ux.stdout uses console.log internally.
 */
function captureConsoleLog():
{
	getOutput: () => string;
	restore: () => void;
}
{
	const lines: string[] = [];
	const originalLog = console.log;
	console.log = (...args: unknown[]) =>
	{
		lines.push(args.map(String).join(" "));
	};
	return {
		getOutput: () => lines.join("\n"),
		restore: () =>
		{
			console.log = originalLog;
		},
	};
}

function parseJsonOutput(output: string): unknown
{
	// eslint-disable-next-line no-control-regex
	const stripped = output.replace(/\u001b\[[0-9;]*m/g, "");
	return JSON.parse(stripped);
}

const expectedChildrenJson =
{
	projects: [
		{
			name: "test-project",
			dir: "/tmp/fake-projects/test-project",
			children: [
				{
					sha: "abc123def456789012345678901234567890abcd",
					shortSha: "abc123d",
					subject: "Add feature X",
					date: "2025-01-15",
					branch: "feature-x",
					testStatus: "passed",
					checkStatus: "none",
					skippable: false,
					pushedToRemote: false,
					reviewStatus: "no_pr",
				},
				{
					sha: "def456789012345678901234567890abcdef1234",
					shortSha: "def4567",
					subject: "Fix bug Y",
					date: "2025-01-16",
					testStatus: "failed",
					checkStatus: "none",
					skippable: false,
					pushedToRemote: false,
					reviewStatus: "no_pr",
				},
			],
		},
	],
	summary:
	{
		total: 2,
		passed: 1,
		failed: 1,
		unknown: 0,
	},
};

const expectedChildrenRunResult =
{
	projects: [
		{
			name: "test-project",
			dir: "/tmp/fake-projects/test-project",
			children: [
				{
					sha: "abc123def456789012345678901234567890abcd",
					shortSha: "abc123d",
					subject: "Add feature X",
					date: "2025-01-15",
					branch: "feature-x",
					testStatus: "passed",
					checkStatus: "none",
					skippable: false,
					pushedToRemote: false,
					reviewStatus: "no_pr",
				},
				{
					sha: "def456789012345678901234567890abcdef1234",
					shortSha: "def4567",
					subject: "Fix bug Y",
					date: "2025-01-16",
					branch: undefined,
					testStatus: "failed",
					checkStatus: "none",
					skippable: false,
					pushedToRemote: false,
					reviewStatus: "no_pr",
				},
			],
		},
	],
	summary:
	{
		total: 2,
		passed: 1,
		failed: 1,
		unknown: 0,
	},
};

const expectedReportJson =
{
	summary:
	{
		projects: 1,
		children: 2,
		readyToPush: 1,
		readyToTest: 0,
		testRunning: 0,
		testFailed: 1,
		needsRebase: 0,
		rebaseUnknown: 0,
		rebaseConflicts: 0,
		rebaseStuck: 0,
		localChanges: 0,
		detachedHead: 0,
		noTest: 0,
		triaged: 0,
		untriaged: 0,
		pushedNoPr: 0,
		checksUnknown: 0,
		checksRunning: 0,
		checksFailed: 0,
		checksPassed: 0,
		reviewComments: 0,
		changesRequested: 0,
		approved: 0,
		skippable: 0,
		snoozed: 0,
	},
	readyToPush: [
		{
			project: "test-project",
			sha: "abc123def456789012345678901234567890abcd",
			shortSha: "abc123d",
			subject: "Add feature X",
			date: "2025-01-15",
			category: "ready_to_push",
		},
	],
	testFailed: [
		{
			project: "test-project",
			sha: "def456789012345678901234567890abcdef1234",
			shortSha: "def4567",
			subject: "Fix bug Y",
			date: "2025-01-16",
			category: "test_failed",
		},
	],
	needsRebase: [],
	rebaseUnknown: [],
	rebaseConflicts: [],
	rebaseStuck: [],
	readyToTest: [],
	testRunning: [],
	localChanges: [],
	detachedHead: [],
	noTest: [],
	triaged: [],
	untriaged: [],
	pushedNoPr: [],
	checksUnknown: [],
	checksRunning: [],
	checksFailed: [],
	checksPassed: [],
	reviewComments: [],
	changesRequested: [],
	approved: [],
	skippable: [],
	snoozed: [],
	nextSteps: [
		"wip push                    # push 1 green children",
		"wip results --status failed # investigate 1 local test failures",
	],
};

const expectedPushJson =
{
	dryRun: true,
	pushed: [
		{
			sha: "abc123def456789012345678901234567890abcd",
			shortSha: "abc123d",
			subject: "Add feature X",
			branch: "feature-x",
			status: "planned",
		},
	],
	skippedProjects: [],
	summary:
	{
		pushed: 0,
		planned: 1,
		failed: 0,
		skipped: 0,
	},
};

const expectedTestJson =
{
	dryRun: true,
	results: [
		{
			sha: "abc123def456789012345678901234567890abcd",
			shortSha: "abc123d",
			project: "test-project",
			branch: "feature-x",
			exitCode: 0,
			status: "planned",
		},
		{
			sha: "def456789012345678901234567890abcdef1234",
			shortSha: "def4567",
			project: "test-project",
			branch: "mock-branch-name",
			exitCode: 0,
			status: "planned",
		},
	],
	skippedProjects: [],
	summary:
	{
		tested: 0,
		passed: 0,
		failed: 0,
		fixed: 0,
		skipped: 0,
	},
};

const expectedTestFastJson =
{
	dryRun: true,
	results: [
		{
			sha: "abc123def456789012345678901234567890abcd",
			shortSha: "abc123d",
			project: "test-project",
			exitCode: 0,
			status: "planned",
		},
		{
			sha: "def456789012345678901234567890abcdef1234",
			shortSha: "def4567",
			project: "test-project",
			exitCode: 0,
			status: "planned",
		},
	],
	skippedProjects: [],
	summary:
	{
		tested: 0,
		passed: 0,
		failed: 0,
		fixed: 0,
		skipped: 0,
	},
};

describe("JSON output mode", () =>
{
	let capture: ReturnType<typeof captureConsoleLog>;

	beforeEach(() =>
	{
		vi.mocked(discoverAllProjects).mockResolvedValue([fakeProject]);
		vi.mocked(getChildCommits).mockResolvedValue([fakeChild, fakeChildFailed]);
		vi.mocked(getChildren).mockResolvedValue([fakeChild.sha, fakeChildFailed.sha]);
		vi.mocked(isDirty).mockResolvedValue(false);
		vi.mocked(readConfig).mockReturnValue(
			{
				projectsDir: "/tmp/fake-projects",
			},
		);
		vi.mocked(getConfigValue).mockReturnValue("/tmp/fake-projects");
		capture = captureConsoleLog();
	});

	afterEach(() =>
	{
		capture.restore();
		vi.clearAllMocks();
	});

	describe("children --json", () =>
	{
		it("outputs structured JSON with project children and summary", async () =>
		{
			const {default: Children} = await import("../commands/children.js");
			await Children.run(["--json", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(expectedChildrenJson);
		});

		it("returns structured data from run()", async () =>
		{
			const {default: Children} = await import("../commands/children.js");
			const result = await Children.run(
				["--json", "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);

			expect(result).toStrictEqual(expectedChildrenRunResult);
		});

		it("counts a running test as unknown, as results does", async () =>
		{
			vi.mocked(getChildCommits).mockResolvedValue([
				{
					...fakeChild,
					testStatus: "running",
				},
			]);
			const {default: Children} = await import("../commands/children.js");
			const result = await Children.run(
				["--json", "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);

			expect(result.summary).toStrictEqual(
				{
					total: 1,
					passed: 0,
					failed: 0,
					unknown: 1,
				},
			);
		});
	});

	describe("results --json", () =>
	{
		it("outputs structured JSON with test results and summary", async () =>
		{
			const {default: Results} = await import("../commands/results.js");
			await Results.run(["--json", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(
				{
					results: [
						{
							project: "test-project",
							sha: "abc123def456789012345678901234567890abcd",
							shortSha: "abc123d",
							subject: "Add feature X",
							testStatus: "passed",
						},
						{
							project: "test-project",
							sha: "def456789012345678901234567890abcdef1234",
							shortSha: "def4567",
							subject: "Fix bug Y",
							testStatus: "failed",
						},
					],
					summary:
					{
						total: 2,
						passed: 1,
						failed: 1,
						unknown: 0,
					},
				},
			);
		});
	});

	describe("report --json", () =>
	{
		it("outputs structured JSON with report data", async () =>
		{
			const {default: Report} = await import("../commands/report.js");
			await Report.run(["--json", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(expectedReportJson);
		});

		it("scopes local changes to the child checked out at HEAD, like the web classifier", async () =>
		{
			vi.mocked(discoverAllProjects).mockResolvedValue([
				{
					...fakeProject,
					dirty: true,
				},
			]);
			vi.mocked(execa).mockResolvedValueOnce(
				{
					exitCode: 0,
					stdout: `${fakeChild.sha}\n`,
					stderr: "",
				} as never,
			);
			const {default: Report} = await import("../commands/report.js");
			const result = await Report.run(["--json", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(
				{
					localChanges: result.localChanges,
					testFailed: result.testFailed,
					readyToPush: result.readyToPush,
				},
			).toStrictEqual(
				{
					localChanges: [
						{
							project: "test-project",
							sha: "abc123def456789012345678901234567890abcd",
							shortSha: "abc123d",
							subject: "Add feature X",
							date: "2025-01-15",
							category: "local_changes",
						},
					],
					testFailed: [
						{
							project: "test-project",
							sha: "def456789012345678901234567890abcdef1234",
							shortSha: "def4567",
							subject: "Fix bug Y",
							date: "2025-01-16",
							category: "test_failed",
						},
					],
					readyToPush: [],
				},
			);
		});
	});

	describe("report", () =>
	{
		it("lists categories in the canonical CATEGORY_ORDER", async () =>
		{
			vi.mocked(discoverAllProjects).mockResolvedValue([
				{
					...fakeProject,
					dirty: true,
					hasTestConfigured: false,
				},
			]);
			vi.mocked(getChildCommits).mockResolvedValue([
				{
					...fakeChild,
					testStatus: "unknown",
				},
				{
					...fakeChildFailed,
					testStatus: "unknown",
				},
			]);
			vi.mocked(execa).mockResolvedValueOnce(
				{
					exitCode: 0,
					stdout: `${fakeChild.sha}\n`,
					stderr: "",
				} as never,
			);
			const {default: Report} = await import("../commands/report.js");
			await Report.run(["--summary", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(util.stripVTControlCharacters(capture.getOutput())).toBe(
				[
					"WIP Report — 1 projects, 2 children\n",
					"Local changes — dirty worktree (1)",
					"",
					"No test configured (1)",
					"",
					"Next steps:",
					"  cd ~/projects/test-project  # clean worktree, unblock 1",
				].join("\n"),
			);
		});
	});

	describe("report text output", () =>
	{
		it("lists every stage in kanban order with the next step for each", async () =>
		{
			const detached = stageChild("1", "Detached work", {});
			vi.mocked(discoverAllProjects).mockResolvedValue([
				{
					...fakeProject,
					detachedHead: true,
				},
			]);
			vi.mocked(getChildCommits).mockResolvedValue([
				prChild(
					"2",
					"Approved PR",
					{
						reviewStatus: "approved",
						checkStatus: "passed",
					},
				),
				prChild(
					"3",
					"Passed PR",
					{
						reviewStatus: "clean",
						checkStatus: "passed",
					},
				),
				stageChild(
					"4",
					"Pushed branch",
					{
						branch: "pushed-4",
						testStatus: "passed",
						pushedToRemote: true,
					},
				),
				prChild(
					"5",
					"Changes PR",
					{
						reviewStatus: "changes_requested",
					},
				),
				prChild(
					"6",
					"Commented PR",
					{
						reviewStatus: "commented",
					},
				),
				stageChild(
					"7",
					"Conflicting branch",
					{
						branch: "conflict-7",
						needsRebase: true,
						rebaseable: false,
					},
				),
				stageChild(
					"8",
					"Behind commit",
					{
						commitsBehind: 2,
					},
				),
				detached,
				prChild(
					"9",
					"Failing PR",
					{
						checkStatus: "failed",
					},
				),
				stageChild("a", "Untested commit", {}),
				prChild(
					"b",
					"Running PR",
					{
						checkStatus: "running",
					},
				),
				prChild(
					"c",
					"Unknown PR",
					{
						reviewStatus: "clean",
					},
				),
			]);
			vi.mocked(execa).mockResolvedValueOnce(
				{
					exitCode: 0,
					stdout: `${detached.sha}\n`,
					stderr: "",
				} as never,
			);

			const {default: Report} = await import("../commands/report.js");
			await Report.run(["--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(stripAnsi(capture.getOutput()).split("\n")).toStrictEqual([
				"WIP Report — 1 projects, 12 children",
				"",
				"Detached HEAD (1)",
				"  test-project         1111111  Detached work",
				"",
				"Ready to test (1)",
				"  test-project         aaaaaaa  Untested commit",
				"",
				"Needs rebase (1)",
				"  test-project         8888888  Behind commit",
				"",
				"Rebase conflicts (1)",
				"  test-project         7777777  Conflicting branch",
				"",
				"Needs PR (1)",
				"  test-project         4444444  Pushed branch",
				"",
				"Checks unknown (1)",
				"  test-project         ccccccc  Unknown PR",
				"",
				"Checks running (1)",
				"  test-project         bbbbbbb  Running PR",
				"",
				"Checks failed (1)",
				"  test-project         9999999  Failing PR",
				"",
				"Checks passed (1)",
				"  test-project         3333333  Passed PR",
				"",
				"Review comments (1)",
				"  test-project         6666666  Commented PR",
				"",
				"Changes requested (1)",
				"  test-project         5555555  Changes PR",
				"",
				"Approved (1)",
				"  test-project         2222222  Approved PR",
				"",
				"Next steps:",
				"  gh pr merge                 # merge 1 approved PRs",
				"  gh pr view                  # merge 1 passed checks (waiting on review)",
				"  gh pr create                # create 1 PRs",
				"  gh pr view                  # address 1 PRs with changes requested",
				"  gh pr view                  # respond to 1 PRs with review comments",
				"  # 1 branches have rebase conflicts — manual resolution needed",
				"  git rebase upstream/main    # rebase 1 branches",
				"  wip branch                  # create branches for 1 detached HEADs",
				"  wip results --status failed # investigate 1 PR check failures",
				"  wip test                    # test 1 untested children",
				"  # Waiting for 1 check runs to complete...",
				"  # 1 check statuses unknown, may need refresh",
			]);
		});

		it("prints only counts with --summary", async () =>
		{
			const {default: Report} = await import("../commands/report.js");
			await Report.run(["--summary", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(stripAnsi(capture.getOutput()).split("\n")).toStrictEqual([
				"WIP Report — 1 projects, 2 children",
				"",
				"Test failed (1)",
				"",
				"Ready to push (1)",
				"",
				"Next steps:",
				"  wip push                    # push 1 green children",
				"  wip results --status failed # investigate 1 local test failures",
			]);
		});

		it("prints SHAs grouped by category with --quiet", async () =>
		{
			const {default: Report} = await import("../commands/report.js");
			await Report.run(["--quiet", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(capture.getOutput().split("\n")).toStrictEqual([
				"# test_failed",
				"def456789012345678901234567890abcdef1234",
				"# ready_to_push",
				"abc123def456789012345678901234567890abcd",
			]);
		});
	});

	describe("push --json", () =>
	{
		it("outputs structured JSON with push results in dry-run mode", async () =>
		{
			const {default: Push} = await import("../commands/push.js");
			await Push.run(["--json", "--dry-run", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(expectedPushJson);
		});

		it("returns structured data from run()", async () =>
		{
			const {default: Push} = await import("../commands/push.js");
			const result = await Push.run(
				["--json", "--dry-run", "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);

			expect(result).toStrictEqual(expectedPushJson);
		});

		it("pushes green children to origin and opens their PRs in the upstream repo", async () =>
		{
			// A fork: origin is me/test-project, the upstream remote is user/test-project, where PRs open.
			const forkProject: ProjectInfo =
			{
				...fakeProject,
				name: "fork-project",
				dir: "/tmp/fake-projects/fork-project",
				originRemote: "me/test-project",
				upstreamRemote: "upstream",
				upstreamRef: "upstream/main",
			};
			// No fork: origin is the upstream remote, and the token can only read it.
			const readOnlyProject: ProjectInfo =
			{
				...fakeProject,
				name: "read-only-project",
				dir: "/tmp/fake-projects/read-only-project",
				originRemote: "acme/read-only",
				upstreamRef: "origin/main",
			};
			vi.mocked(discoverAllProjects).mockResolvedValue([forkProject, readOnlyProject]);
			vi.mocked(getViewerPermission).mockResolvedValue("READ");
			vi.mocked(createPullRequest).mockResolvedValue(
				{
					ok: true,
					prUrl: "https://github.com/user/test-project/pull/7",
				},
			);

			const {default: Push} = await import("../commands/push.js");
			const result = await Push.run(
				["--json", "--pr", "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);

			expect(vi.mocked(execa).mock.calls).toStrictEqual([
				[
					"git",
					[
						"-C",
						"/tmp/fake-projects/fork-project",
						"push",
						"-u",
						"origin",
						`${fakeChild.sha}:refs/heads/feature-x`,
					],
					{
						reject: false,
					},
				],
				[
					"git",
					[
						"-C",
						"/tmp/fake-projects/read-only-project",
						"push",
						"-u",
						"origin",
						`${fakeChild.sha}:refs/heads/feature-x`,
					],
					{
						reject: false,
					},
				],
			]);
			expect(vi.mocked(getViewerPermission).mock.calls).toStrictEqual([
				["user/test-project"],
				["acme/read-only"],
			]);
			expect(vi.mocked(createPullRequest).mock.calls).toStrictEqual([
				[
					{
						owner: "user",
						name: "test-project",
						baseRefName: "main",
						headRefName: "me:feature-x",
						title: "Add feature X",
						body: "",
						draft: true,
					},
				],
			]);
			const pushed =
			{
				sha: fakeChild.sha,
				shortSha: "abc123d",
				branch: "feature-x",
				subject: "Add feature X",
				status: "pushed",
			};
			expect(result).toStrictEqual(
				{
					dryRun: false,
					pushed: [
						{
							...pushed,
							prUrl: "https://github.com/user/test-project/pull/7",
						},
						{
							...pushed,
							compareUrl:
								"https://github.com/acme/read-only/compare/main...feature-x?quick_pull=1&title=Add+feature+X",
						},
					],
					skippedProjects: [],
					summary:
					{
						pushed: 2,
						planned: 0,
						failed: 0,
						skipped: 0,
					},
				},
			);
		});

		it("names a branchless child the way wip test does: cached name in dry-run, createBranchForChild when pushing", async () =>
		{
			const {createBranchForChild, suggestBranchNames} = await import("@wip/shared");
			const branchless: ChildCommit =
			{
				...fakeChildFailed,
				testStatus: "passed",
			};
			vi.mocked(getChildCommits).mockResolvedValue([branchless]);
			vi.mocked(createBranchForChild).mockResolvedValueOnce("fix-bug-y-in-parser");
			const {default: Push} = await import("../commands/push.js");

			const planned = await Push.run(
				["--json", "--dry-run", "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);
			const pushed = await Push.run(["--json", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(
				{
					planned: planned.pushed,
					pushed: pushed.pushed,
					suggestBranchNames: vi.mocked(suggestBranchNames).mock.calls,
					createBranchForChild: vi.mocked(createBranchForChild).mock.calls,
					execa: vi.mocked(execa).mock.calls,
				},
			).toStrictEqual(
				{
					planned: [
						{
							sha: "def456789012345678901234567890abcdef1234",
							shortSha: "def4567",
							subject: "Fix bug Y",
							branch: "mock-branch-name",
							status: "planned",
						},
					],
					pushed: [
						{
							sha: "def456789012345678901234567890abcdef1234",
							shortSha: "def4567",
							subject: "Fix bug Y",
							branch: "fix-bug-y-in-parser",
							status: "pushed",
						},
					],
					suggestBranchNames: Array.from(
						{
							length: 2,
						},
						() => [
							[
								{
									sha: "def456789012345678901234567890abcdef1234",
									project: "test-project",
									subject: "Fix bug Y",
									dir: "/tmp/fake-projects/test-project",
								},
							],
						],
					),
					createBranchForChild: [["/tmp/fake-projects/test-project", branchless, "test-project"]],
					execa: [
						[
							"git",
							[
								"-C",
								"/tmp/fake-projects/test-project",
								"push",
								"-u",
								"origin",
								"def456789012345678901234567890abcdef1234:refs/heads/fix-bug-y-in-parser",
							],
							{
								reject: false,
							},
						],
					],
				},
			);
		});
	});

	describe("test --json", () =>
	{
		it("outputs structured JSON with test results in dry-run mode", async () =>
		{
			const {default: Test} = await import("../commands/test.js");
			await Test.run(["--json", "--dry-run", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(expectedTestJson);
		});

		it("returns structured data from run()", async () =>
		{
			const {default: Test} = await import("../commands/test.js");
			const result = await Test.run(
				["--json", "--dry-run", "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);

			expect(result).toStrictEqual(expectedTestJson);
		});

		it("returns structured data from run() in fast mode", async () =>
		{
			const {default: Test} = await import("../commands/test.js");
			const result = await Test.run(
				["--json", "--dry-run", "--fast", "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);

			expect(result).toStrictEqual(expectedTestFastJson);
		});
	});

	describe("test runs", () =>
	{
		const passLog = `/tmp/fake-test-logs/${fakeChild.sha}.log`;
		const failLog = `/tmp/fake-test-logs/${fakeChildFailed.sha}.log`;
		// The command writes each SHA's progress straight to stdout before its result line
		let progress: ReturnType<typeof vi.spyOn>;
		beforeEach(() =>
		{
			progress = vi.spyOn(process.stdout, "write").mockReturnValue(true);
		});
		afterEach(() =>
		{
			progress.mockRestore();
		});

		it("records a pass and an auto-fixed failure on each child's branch", async () =>
		{
			vi.mocked(testBranch)
				.mockResolvedValueOnce(
					{
						exitCode: 0,
						logContent: "green log",
					},
				)
				.mockResolvedValueOnce(
					{
						exitCode: 1,
						logContent: "red log",
					},
				);
			vi.mocked(hasLocalModifications).mockResolvedValueOnce(true);

			const {default: Test} = await import("../commands/test.js");
			const result = await Test.run(["--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(
				{
					result,
					output: stripAnsi(capture.getOutput()).split("\n"),
					logs: vi.mocked(fs.writeFileSync).mock.calls,
					testBranch: vi.mocked(testBranch).mock.calls,
					testFix: vi.mocked(testFix).mock.calls,
				},
			).toStrictEqual(
				{
					result:
					{
						dryRun: false,
						results: [
							{
								project: "test-project",
								sha: fakeChild.sha,
								shortSha: "abc123d",
								branch: "feature-x",
								status: "passed",
								exitCode: 0,
								logPath: passLog,
							},
							{
								project: "test-project",
								sha: fakeChildFailed.sha,
								shortSha: "def4567",
								branch: "fix-bug-y",
								status: "fixed",
								exitCode: 0,
								logPath: failLog,
								message: "fixed",
							},
						],
						skippedProjects: [],
						summary:
						{
							tested: 1,
							passed: 1,
							failed: 0,
							fixed: 1,
							skipped: 0,
						},
					},
					output: [
						"",
						"Testing test-project (2 children, branch-based)",
						"  abc123d feature-x passed",
						"  def4567 fix-bug-y failed with modifications, attempting fix...",
						"  def4567 fix-bug-y fixed ✓",
						"  All tests passed",
						"",
						"Tested 1 projects, skipped 0 dirty",
						"Auto-fixed 1 commits",
					],
					logs: [
						[passLog, "green log\n"],
						[failLog, "red log\n"],
					],
					testBranch: [
						[
							fakeProject.dir,
							"feature-x",
							"origin/main",
							{},
							{
								force: false,
								retest: true,
							},
						],
						[
							fakeProject.dir,
							"fix-bug-y",
							"origin/main",
							{},
							{
								force: false,
								retest: true,
							},
						],
					],
					testFix: [
						[
							fakeProject.dir,
							"fix-bug-y",
							"origin/main",
							{},
							{
								force: false,
							},
						],
					],
				},
			);
		});

		it("records a clean failure and a failed auto-fix with --force", async () =>
		{
			vi.mocked(testBranch)
				.mockResolvedValueOnce(
					{
						exitCode: 2,
						logContent: "first red",
					},
				)
				.mockResolvedValueOnce(
					{
						exitCode: 2,
						logContent: "second red",
					},
				);
			vi.mocked(hasLocalModifications).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
			vi.mocked(testFix).mockResolvedValueOnce(
				{
					ok: false,
					message: "still red",
				},
			);

			const {default: Test} = await import("../commands/test.js");
			const result = await Test.run(["--force", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(
				{
					result,
					output: stripAnsi(capture.getOutput()).split("\n"),
					testBranchOptions: vi.mocked(testBranch).mock.calls.map((call) => call[4]),
					testFixOptions: vi.mocked(testFix).mock.calls.map((call) => call[4]),
				},
			).toStrictEqual(
				{
					result:
					{
						dryRun: false,
						results: [
							{
								project: "test-project",
								sha: fakeChild.sha,
								shortSha: "abc123d",
								branch: "feature-x",
								status: "failed",
								exitCode: 2,
								logPath: passLog,
							},
							{
								project: "test-project",
								sha: fakeChildFailed.sha,
								shortSha: "def4567",
								branch: "fix-bug-y",
								status: "failed",
								exitCode: 2,
								logPath: failLog,
								message: "still red",
							},
						],
						skippedProjects: [],
						summary:
						{
							tested: 1,
							passed: 0,
							failed: 2,
							fixed: 0,
							skipped: 0,
						},
					},
					output: [
						"",
						"Testing test-project (2 children, branch-based)",
						"  abc123d feature-x failed (exit 2)",
						`  Log: ${passLog}`,
						"  def4567 fix-bug-y failed with modifications, attempting fix...",
						"  def4567 fix-bug-y fix failed: still red",
						`  Log: ${failLog}`,
						"  2 failed, 0 passed",
						"",
						"Tested 1 projects, skipped 0 dirty",
					],
					testBranchOptions: [
						{
							force: true,
							retest: true,
						},
						{
							force: true,
							retest: true,
						},
					],
					testFixOptions: [
						{
							force: true,
						},
					],
				},
			);
		});

		it("runs git test per SHA in fast mode, forcing a retest with --force", async () =>
		{
			vi.mocked(execa)
				.mockResolvedValueOnce(
					{
						exitCode: 0,
						stdout: "green out",
						stderr: "",
					} as never,
				)
				.mockResolvedValueOnce(
					{
						exitCode: 1,
						stdout: "",
						stderr: "red err",
					} as never,
				);

			const {default: Test} = await import("../commands/test.js");
			const result = await Test.run(
				["--fast", "--force", "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);

			expect(
				{
					result,
					output: stripAnsi(capture.getOutput()).split("\n"),
					logs: vi.mocked(fs.writeFileSync).mock.calls,
					execa: vi.mocked(execa).mock.calls,
				},
			).toStrictEqual(
				{
					result:
					{
						dryRun: false,
						results: [
							{
								project: "test-project",
								sha: fakeChild.sha,
								shortSha: "abc123d",
								status: "passed",
								exitCode: 0,
								logPath: passLog,
							},
							{
								project: "test-project",
								sha: fakeChildFailed.sha,
								shortSha: "def4567",
								status: "failed",
								exitCode: 1,
								logPath: failLog,
							},
						],
						skippedProjects: [],
						summary:
						{
							tested: 1,
							passed: 1,
							failed: 1,
							fixed: 0,
							skipped: 0,
						},
					},
					output: [
						"",
						"Testing test-project (2 children, fast)",
						"  abc123d passed",
						"  def4567 failed (exit 1)",
						`  Log: ${failLog}`,
						"  Some tests failed",
						"",
						"Tested 1 projects, skipped 0 dirty",
					],
					logs: [
						[passLog, "green out\n"],
						[failLog, "red err\n"],
					],
					execa: [
						[
							"git",
							["-C", fakeProject.dir, "test", "run", "--force", fakeChild.sha],
							{
								reject: false,
								env: {},
							},
						],
						[
							"git",
							["-C", fakeProject.dir, "test", "run", "--force", fakeChildFailed.sha],
							{
								reject: false,
								env: {},
							},
						],
					],
				},
			);
		});

		it.each([[[]], [["--fast"]]])("skips a dirty project (extra args %j)", async (extraArgs: string[]) =>
		{
			vi.mocked(isDirty).mockResolvedValue(true);

			const {default: Test} = await import("../commands/test.js");
			const result = await Test.run(
				[...extraArgs, "--projects-dir", "/tmp/fake-projects"],
				await loadTestConfig(),
			);

			expect(
				{
					result,
					output: stripAnsi(capture.getOutput()).split("\n"),
				},
			).toStrictEqual(
				{
					result:
					{
						dryRun: false,
						results: [],
						skippedProjects: ["test-project"],
						summary:
						{
							tested: 0,
							passed: 0,
							failed: 0,
							fixed: 0,
							skipped: 1,
						},
					},
					output: ["Skipping test-project (dirty)", "", "Tested 0 projects, skipped 1 dirty"],
				},
			);
		});
	});

	describe("push runs", () =>
	{
		const branchlessChild: ChildCommit =
		{
			...fakeChild,
			sha: "0123456789abcdef0123456789abcdef01234567",
			shortSha: "0123456",
			subject: "Add widget Z!",
			branch: undefined,
		};

		it("reports a rejected push and a failed PR creation", async () =>
		{
			const {createBranchForChild} = await import("@wip/shared");
			vi.mocked(getChildCommits).mockResolvedValue([fakeChild, branchlessChild]);
			vi.mocked(discoverAllProjects).mockResolvedValue([
				{
					...fakeProject,
					originRemote: "user/test-project",
				},
			]);
			vi.mocked(createBranchForChild).mockImplementation(
				async (_dir, child) => await Promise.resolve(child.branch ?? "add-widget-z"),
			);
			vi.mocked(getViewerPermission).mockResolvedValue("WRITE");
			vi.mocked(createPullRequest).mockResolvedValue(
				{
					ok: false,
					message: "no permission",
				},
			);
			vi.mocked(execa)
				.mockResolvedValueOnce(
					{
						exitCode: 1,
						stdout: "",
						stderr: "rejected",
					} as never,
				)
				.mockResolvedValueOnce(
					{
						exitCode: 0,
						stdout: "",
						stderr: "",
					} as never,
				);

			const {default: Push} = await import("../commands/push.js");
			const result = await Push.run(["--pr", "--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(
				{
					result,
					output: stripAnsi(capture.getOutput()).split("\n"),
				},
			).toStrictEqual(
				{
					result:
					{
						dryRun: false,
						pushed: [
							{
								sha: fakeChild.sha,
								shortSha: "abc123d",
								branch: "feature-x",
								subject: "Add feature X",
								status: "failed",
								error: "rejected",
							},
							{
								sha: branchlessChild.sha,
								shortSha: "0123456",
								branch: "add-widget-z",
								subject: "Add widget Z!",
								status: "pushed",
							},
						],
						skippedProjects: [],
						summary:
						{
							pushed: 1,
							planned: 0,
							failed: 1,
							skipped: 0,
						},
					},
					output: [
						"",
						"test-project (2 green children)",
						"  \u2717 failed to push abc123d: rejected",
						"  \u2713 pushed 0123456 \u2192 add-widget-z",
						"    Failed to create PR: no permission",
						"",
						"Pushed 1 branches, skipped 0 dirty projects",
					],
				},
			);
		});

		it("skips a dirty project", async () =>
		{
			vi.mocked(isDirty).mockResolvedValue(true);

			const {default: Push} = await import("../commands/push.js");
			const result = await Push.run(["--projects-dir", "/tmp/fake-projects"], await loadTestConfig());

			expect(
				{
					result,
					output: stripAnsi(capture.getOutput()).split("\n"),
				},
			).toStrictEqual(
				{
					result:
					{
						dryRun: false,
						pushed: [],
						skippedProjects: ["test-project"],
						summary:
						{
							pushed: 0,
							planned: 0,
							failed: 0,
							skipped: 1,
						},
					},
					output: ["Skipping test-project (dirty)", "", "Pushed 0 branches, skipped 1 dirty projects"],
				},
			);
		});
	});

	describe("config set --json --dry-run", () =>
	{
		it("outputs structured JSON showing what would be set", async () =>
		{
			const {default: ConfigSet} = await import("../commands/config/set.js");
			await ConfigSet.run(["myKey", "myValue", "--dry-run", "--json"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(
				{
					key: "myKey",
					value: "myValue",
					dryRun: true,
				},
			);
		});

		it("does not mutate config in dry-run mode", async () =>
		{
			const {setConfigValue} = await import("@wip/shared");
			vi.mocked(setConfigValue).mockClear();

			const {default: ConfigSet} = await import("../commands/config/set.js");
			await ConfigSet.run(["myKey", "myValue", "--dry-run"], await loadTestConfig());

			expect(setConfigValue).not.toHaveBeenCalled();
		});
	});

	describe("config unset --json --dry-run", () =>
	{
		it("outputs structured JSON showing what would be unset", async () =>
		{
			const {unsetConfigValue} = await import("@wip/shared");
			vi.mocked(unsetConfigValue).mockReturnValue(true);

			const {default: ConfigUnset} = await import("../commands/config/unset.js");
			await ConfigUnset.run(["myKey", "--dry-run", "--json"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(
				{
					key: "myKey",
					dryRun: true,
					found: true,
				},
			);
		});

		it("does not mutate config in dry-run mode", async () =>
		{
			const {unsetConfigValue, getConfigValue: getConfigValueMock} = await import("@wip/shared");
			vi.mocked(unsetConfigValue).mockClear();
			vi.mocked(getConfigValueMock).mockReturnValue("someValue");

			const {default: ConfigUnset} = await import("../commands/config/unset.js");
			await ConfigUnset.run(["myKey", "--dry-run"], await loadTestConfig());

			expect(unsetConfigValue).not.toHaveBeenCalled();
		});

		it("removes a set key", async () =>
		{
			const {unsetConfigValue} = await import("@wip/shared");
			vi.mocked(unsetConfigValue).mockReturnValue(true);

			const {default: ConfigUnset} = await import("../commands/config/unset.js");
			const result = await ConfigUnset.run(["myKey"], await loadTestConfig());

			expect(
				{
					result,
					calls: vi.mocked(unsetConfigValue).mock.calls,
				},
			).toStrictEqual(
				{
					result:
					{
						key: "myKey",
						dryRun: false,
						found: true,
					},
					calls: [["myKey"]],
				},
			);
		});

		it("fails on a key that is not set", async () =>
		{
			const {unsetConfigValue} = await import("@wip/shared");
			vi.mocked(unsetConfigValue).mockReturnValue(false);

			const {default: ConfigUnset} = await import("../commands/config/unset.js");
			await expect(ConfigUnset.run(["missingKey"], await loadTestConfig())).rejects.toThrow(
				"Key 'missingKey' is not set",
			);
		});
	});

	describe("serve --json", () =>
	{
		it("outputs structured JSON with server info in dry-run mode", async () =>
		{
			const {default: Serve} = await import("../commands/serve.js");
			await Serve.run(["--json", "--dry-run"], await loadTestConfig());

			const parsed = parseJsonOutput(capture.getOutput());
			const {webDir, ...rest} = parsed as
			{
				webDir: string;
				port: number;
				dryRun: boolean;
			};
			expect(webDir).toBe(path.resolve(__dirname, "../../../web"));
			expect(rest).toStrictEqual(
				{
					port: 3456,
					dryRun: true,
				},
			);
		});

		describe("without --dry-run", () =>
		{
			const webDir = path.resolve(__dirname, "../../../web");
			const serverBuild = path.join(webDir, "dist", "server", "server.js");

			/** Whether the web package's production build exists, whatever this checkout holds. */
			function productionBuild(exists: boolean): void
			{
				const actual = vi.mocked(fs.existsSync).getMockImplementation();
				vi.mocked(fs.existsSync).mockImplementation((file) =>
					file === serverBuild ? exists : (actual?.(file) ?? false),
				);
			}

			afterEach(() =>
			{
				vi.mocked(fs.existsSync).mockReset();
			});

			it("refuses to start without a production build and launches nothing", async () =>
			{
				productionBuild(false);
				const {default: Serve} = await import("../commands/serve.js");

				await expect(Serve.run([], await loadTestConfig())).rejects.toThrow(
					`No production build at ${serverBuild} — run \`just build\` first.`,
				);
				expect(vi.mocked(execa).mock.calls).toStrictEqual([]);
			});

			it("launches serve.mjs on the requested port from the web package", async () =>
			{
				productionBuild(true);
				const {default: Serve} = await import("../commands/serve.js");
				const result = await Serve.run(["--json", "--port", "4000"], await loadTestConfig());

				expect(
					{
						calls: vi.mocked(execa).mock.calls,
						result,
					},
				).toStrictEqual(
					{
						calls: [
							[
								"node",
								["serve.mjs", "--port", "4000"],
								{
									cwd: webDir,
									stdio: "inherit",
								},
							],
						],
						result:
						{
							port: 4000,
							webDir,
							dryRun: false,
						},
					},
				);
			});
		});
	});

	describe("config get --json", () =>
	{
		it("outputs structured JSON when listing all config", async () =>
		{
			const {default: ConfigGet} = await import("../commands/config/get.js");
			await ConfigGet.run(["--json"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(
				{
					projectsDir: "/tmp/fake-projects",
				},
			);
		});

		it("outputs structured JSON for a single key", async () =>
		{
			const {default: ConfigGet} = await import("../commands/config/get.js");
			await ConfigGet.run(["projectsDir", "--json"], await loadTestConfig());

			expect(parseJsonOutput(capture.getOutput())).toStrictEqual(
				{
					projectsDir: "/tmp/fake-projects",
				},
			);
		});
	});
});
