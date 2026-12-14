import {describe, it, expect, beforeEach, afterEach, afterAll} from "vite-plus/test";
import {cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {execSync, execFileSync} from "node:child_process";

import
{
	getRepoOwnerAndName,
	isDirty,
	isDetachedHead,
	hasUpstreamRef,
	hasTestConfigured,
	isSkippable,
	parseBranch,
	parseRemoteBranchOutput,
	computeMergeStatus,
	getChildren,
	getChildCommits,
	getNeedsRebaseBranches,
	getBehindBranchTips,
	getRemoteBranchInfo,
	pruneRemote,
	testBranch,
	createBranchForChild,
} from "./git.js";
import {sorted} from "../test/sorted.js";
import {getPrStatuses} from "./github-pr-status.js";
import {getBranchName, initDb, resetDb, setBranchName} from "./db.js";
import {setGitHubClient, resetGitHubClient, createTestClient} from "../services/github-client.js";
import {setupPolly} from "../test/setup-polly.js";
import {resetGitHubRateLimit, markGitHubRateLimited} from "./rate-limit.js";
import {resolveRepositoryPolicy} from "./config.js";

/** One initialized repo per owner/repo pair; each test gets a copy instead of running git init again. */
const repoTemplates = new Map<string, string>();

afterAll(() =>
{
	for (const template of repoTemplates.values())
		rmSync(
			template,
			{
				recursive: true,
				force: true,
			},
		);
});

function createTestGitRepo(owner: string, repo: string): string
{
	const key = `${owner}/${repo}`;
	let template = repoTemplates.get(key);
	if (!template)
	{
		template = mkdtempSync(join(tmpdir(), "wip-test-template-"));
		execSync(
			"git init -b main",
			{
				cwd: template,
				stdio: "ignore",
			},
		);
		execSync(
			"git config user.email test@test.com",
			{
				cwd: template,
				stdio: "ignore",
			},
		);
		execSync(
			"git config user.name Test",
			{
				cwd: template,
				stdio: "ignore",
			},
		);
		execSync(
			`git remote add origin https://github.com/${owner}/${repo}.git`,
			{
				cwd: template,
				stdio: "ignore",
			},
		);
		repoTemplates.set(key, template);
	}
	const dir = mkdtempSync(join(tmpdir(), "wip-test-"));
	cpSync(
		template,
		dir,
		{
			recursive: true,
		},
	);
	return dir;
}

describe("getRepoOwnerAndName", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("parses HTTPS remote URL", async () =>
	{
		tempDir = createTestGitRepo("myorg", "myrepo");
		const result = await getRepoOwnerAndName(tempDir);
		expect(result).toStrictEqual(
			{
				owner: "myorg",
				name: "myrepo",
			},
		);
	});

	it("parses SSH remote URL", async () =>
	{
		tempDir = mkdtempSync(join(tmpdir(), "wip-test-"));
		execSync(
			"git init -b main",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execSync(
			"git remote add origin git@github.com:myorg/myrepo.git",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const result = await getRepoOwnerAndName(tempDir);
		expect(result).toStrictEqual(
			{
				owner: "myorg",
				name: "myrepo",
			},
		);
	});
});

describe("resolveRepositoryPolicy", () =>
{
	it("prefers an exact repository policy over an owner policy", () =>
	{
		const config =
		{
			"repositoryPolicy.alice/*": "managed",
			"repositoryPolicy.alice/example": "external",
		};

		expect(resolveRepositoryPolicy("Alice/Example", "ADMIN", "alice", config)).toBe("external");
	});

	it("uses an owner policy when no exact policy exists", () =>
	{
		const config =
		{
			"repositoryPolicy.alice/*": "ignored",
		};

		expect(resolveRepositoryPolicy("alice/example", "ADMIN", "alice", config)).toBe("ignored");
	});

	it("manages repositories with write permission", () =>
	{
		expect(resolveRepositoryPolicy("alice/example", "WRITE", "bob", {})).toBe("managed");
	});

	it("manages repositories owned by the authenticated user", () =>
	{
		expect(resolveRepositoryPolicy("alice/example", "READ", "Alice", {})).toBe("managed");
	});

	it("treats read-only repositories as external", () =>
	{
		expect(resolveRepositoryPolicy("alice/example", "READ", "bob", {})).toBe("external");
	});
});

describe("getPrStatuses", () =>
{
	let pollyStop: (() => Promise<void>) | undefined;
	let tempDir: string | undefined;

	beforeEach(() =>
	{
		initDb(":memory:");
		setGitHubClient(createTestClient());
		resetGitHubRateLimit();
	});

	afterEach(async () =>
	{
		if (pollyStop)
		{
			await pollyStop();
			pollyStop = undefined;
		}
		resetGitHubClient();
		resetDb();
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("fetches PR statuses from GraphQL and caches them", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		const {polly, stop} = setupPolly(
			{
				name: "getPrStatuses-basic",
			},
		);
		pollyStop = stop;

		let callCount = 0;
		polly.server.post("https://api.github.com/graphql").intercept((req, res) =>
		{
			callCount++;
			const body = JSON.parse(req.body!) as
			{
				query: string;
			};

			// Handle viewer login request
			if (body.query.includes("viewer { login }"))
			{
				res.status(200).json(
					{
						data:
						{
							viewer:
							{
								login: "testuser",
							},
						},
					},
				);
				return;
			}

			// Handle fork-parent check (getCanonicalRepo)
			if (body.query.includes("parent"))
			{
				res.status(200).json(
					{
						data:
						{
							repository:
							{
								parent: null,
							},
						},
					},
				);
				return;
			}

			// Handle PR statuses request
			res.status(200).json(
				{
					data:
					{
						repository:
						{
							url: "https://example.com/alice/repo",
							viewerPermission: "READ",
							ref:
							{
								target:
								{
									oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
									committedDate: "2000-01-01T00:00:00.000Z",
									statusCheckRollup:
									{
										state: "FAILURE",
										contexts:
										{
											nodes: [
												{
													__typename: "CheckRun",
													name: "build",
													conclusion: "FAILURE",
													detailsUrl: "https://example.com/actions/build",
												},
											],
										},
									},
								},
							},
							pullRequests:
							{
								nodes: [
									{
										headRefName: "feature-branch",
										baseRefName: "main",
										url: "https://github.com/owner/repo/pull/1",
										number: 1,
										author:
										{
											login: "testuser",
										},
										reviewDecision: "APPROVED",
										mergeStateStatus: "CLEAN",
										reviewThreads:
										{
											nodes: [],
										},
										commits:
										{
											nodes: [
												{
													commit:
													{
														statusCheckRollup:
														{
															state: "SUCCESS",
															contexts:
															{
																nodes: [],
															},
														},
													},
												},
											],
										},
									},
								],
							},
						},
					},
				},
			);
		});

		const statuses = await getPrStatuses(tempDir, "test-project");
		expect(statuses.review.get("feature-branch")).toBe("approved");
		expect(statuses.checks.get("feature-branch")).toBe("passed");
		expect(statuses.urls.get("feature-branch")).toBe("https://github.com/owner/repo/pull/1");
		expect(statuses.prNumbers.get("feature-branch")).toBe(1);
		expect(statuses.mergeStateStatuses.get("feature-branch")).toBe("CLEAN");
		expect(statuses.baseBranches).toStrictEqual([
			{
				remote: "origin",
				repository: "owner/repo",
				repositoryUrl: "https://example.com/alice/repo",
				branch: "main",
				sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				date: "2000-01-01",
				checkStatus: "failed",
				failedChecks: [
					{
						name: "build",
						url: "https://example.com/actions/build",
					},
				],
				policy: "external",
			},
		]);
		expect(statuses.externalCiBlockers).toStrictEqual(
			new Map([
				[
					"feature-branch",
					[
						{
							repository: "owner/repo",
							repositoryUrl: "https://example.com/alice/repo",
							branch: "main",
							failedChecks: [
								{
									name: "build",
									url: "https://example.com/actions/build",
								},
							],
						},
					],
				],
			]),
		);

		// Second call should use cache (no additional HTTP calls)
		const cached = await getPrStatuses(tempDir, "test-project");
		expect(cached.review.get("feature-branch")).toBe("approved");
		expect(cached.baseBranches).toStrictEqual(statuses.baseBranches);
		expect(callCount).toBe(3); // viewer login + fork-parent check + PR statuses, no fourth call
	});

	it("classifies changes_requested review status", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		const {polly, stop} = setupPolly(
			{
				name: "getPrStatuses-changes-requested",
			},
		);
		pollyStop = stop;

		polly.server.post("https://api.github.com/graphql").intercept((req, res) =>
		{
			const body = JSON.parse(req.body!) as
			{
				query: string;
			};

			if (body.query.includes("viewer { login }"))
			{
				res.status(200).json(
					{
						data:
						{
							viewer:
							{
								login: "testuser",
							},
						},
					},
				);
				return;
			}

			if (body.query.includes("parent"))
			{
				res.status(200).json(
					{
						data:
						{
							repository:
							{
								parent: null,
							},
						},
					},
				);
				return;
			}

			res.status(200).json(
				{
					data:
					{
						repository:
						{
							viewerPermission: "READ",
							pullRequests:
							{
								nodes: [
									{
										headRefName: "needs-changes",
										baseRefName: "main",
										url: "https://github.com/owner/repo/pull/2",
										number: 2,
										author:
										{
											login: "testuser",
										},
										reviewDecision: "CHANGES_REQUESTED",
										mergeStateStatus: "CLEAN",
										reviewThreads:
										{
											nodes: [],
										},
										commits:
										{
											nodes: [
												{
													commit:
													{
														statusCheckRollup:
														{
															state: "FAILURE",
															contexts:
															{
																nodes: [
																	{
																		__typename: "CheckRun",
																		name: "CI / build",
																		conclusion: "FAILURE",
																		detailsUrl:
																			"https://github.com/owner/repo/actions/runs/123",
																	},
																],
															},
														},
													},
												},
											],
										},
									},
								],
							},
						},
					},
				},
			);
		});

		const statuses = await getPrStatuses(tempDir, "test-project-cr");
		expect(statuses.review.get("needs-changes")).toBe("changes_requested");
		expect(statuses.checks.get("needs-changes")).toBe("failed");
		expect(statuses.failedChecks.get("needs-changes")).toStrictEqual([
			{
				name: "CI / build",
				url: "https://github.com/owner/repo/actions/runs/123",
			},
		]);
	});

	it("classifies commented only when unresolved review threads exist", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		const {polly, stop} = setupPolly(
			{
				name: "getPrStatuses-review-threads",
			},
		);
		pollyStop = stop;

		polly.server.post("https://api.github.com/graphql").intercept((req, res) =>
		{
			const body = JSON.parse(req.body!) as
			{
				query: string;
			};

			if (body.query.includes("viewer { login }"))
			{
				res.status(200).json(
					{
						data:
						{
							viewer:
							{
								login: "testuser",
							},
						},
					},
				);
				return;
			}

			if (body.query.includes("parent"))
			{
				res.status(200).json(
					{
						data:
						{
							repository:
							{
								parent: null,
							},
						},
					},
				);
				return;
			}

			res.status(200).json(
				{
					data:
					{
						repository:
						{
							viewerPermission: "READ",
							pullRequests:
							{
								nodes: [
									{
										headRefName: "has-threads",
										baseRefName: "main",
										url: "https://github.com/owner/repo/pull/10",
										number: 10,
										author:
										{
											login: "testuser",
										},
										reviewDecision: null,
										mergeStateStatus: "CLEAN",
										reviewThreads:
										{
											nodes: [
												{
													isResolved: false,
												},
											],
										},
										commits:
										{
											nodes: [
												{
													commit:
													{
														statusCheckRollup:
														{
															state: "SUCCESS",
															contexts:
															{
																nodes: [],
															},
														},
													},
												},
											],
										},
									},
									{
										headRefName: "no-threads",
										baseRefName: "main",
										url: "https://github.com/owner/repo/pull/11",
										number: 11,
										author:
										{
											login: "testuser",
										},
										reviewDecision: null,
										mergeStateStatus: "CLEAN",
										reviewThreads:
										{
											nodes: [],
										},
										commits:
										{
											nodes: [
												{
													commit:
													{
														statusCheckRollup:
														{
															state: "SUCCESS",
															contexts:
															{
																nodes: [],
															},
														},
													},
												},
											],
										},
									},
								],
							},
						},
					},
				},
			);
		});

		const statuses = await getPrStatuses(tempDir, "test-project-threads");
		expect(statuses.review.get("has-threads")).toBe("commented");
		expect(statuses.review.get("no-threads")).toBe("clean");
	});

	it("classifies behind merge state", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		const {polly, stop} = setupPolly(
			{
				name: "getPrStatuses-behind",
			},
		);
		pollyStop = stop;

		polly.server.post("https://api.github.com/graphql").intercept((req, res) =>
		{
			const body = JSON.parse(req.body!) as
			{
				query: string;
			};

			if (body.query.includes("viewer { login }"))
			{
				res.status(200).json(
					{
						data:
						{
							viewer:
							{
								login: "testuser",
							},
						},
					},
				);
				return;
			}

			if (body.query.includes("parent"))
			{
				res.status(200).json(
					{
						data:
						{
							repository:
							{
								parent: null,
							},
						},
					},
				);
				return;
			}

			res.status(200).json(
				{
					data:
					{
						repository:
						{
							viewerPermission: "READ",
							pullRequests:
							{
								nodes: [
									{
										headRefName: "behind-branch",
										baseRefName: "main",
										url: "https://github.com/owner/repo/pull/3",
										number: 3,
										author:
										{
											login: "testuser",
										},
										reviewDecision: null,
										mergeStateStatus: "BEHIND",
										reviewThreads:
										{
											nodes: [],
										},
										commits:
										{
											nodes: [
												{
													commit:
													{
														statusCheckRollup:
														{
															state: "PENDING",
															contexts:
															{
																nodes: [],
															},
														},
													},
												},
											],
										},
									},
								],
							},
						},
					},
				},
			);
		});

		const statuses = await getPrStatuses(tempDir, "test-project-behind");
		expect(statuses.review.get("behind-branch")).toBe("clean");
		expect(statuses.checks.get("behind-branch")).toBe("running");
		expect(statuses.behind.get("behind-branch")).toBe(true);
	});

	it("returns empty statuses when rate limited and no cache exists", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		const {stop} = setupPolly(
			{
				name: "getPrStatuses-rate-limited",
			},
		);
		pollyStop = stop;

		markGitHubRateLimited();

		const statuses = await getPrStatuses(tempDir, "test-project-rl");
		expect(statuses.review.size).toBe(0);
		expect(statuses.checks.size).toBe(0);
	});

	it("returns empty statuses when API returns 403", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		const {polly, stop} = setupPolly(
			{
				name: "getPrStatuses-403",
			},
		);
		pollyStop = stop;

		polly.server.post("https://api.github.com/graphql").intercept((req, res) =>
		{
			const body = JSON.parse(req.body!) as
			{
				query: string;
			};

			if (body.query.includes("viewer { login }"))
			{
				res.status(200).json(
					{
						data:
						{
							viewer:
							{
								login: "testuser",
							},
						},
					},
				);
				return;
			}

			if (body.query.includes("parent"))
			{
				res.status(200).json(
					{
						data:
						{
							repository:
							{
								parent: null,
							},
						},
					},
				);
				return;
			}

			res.status(403).json(
				{
					message: "API rate limit exceeded",
				},
			);
		});

		const statuses = await getPrStatuses(tempDir, "test-project-403");
		expect(statuses.review.size).toBe(0);
		expect(statuses.checks.size).toBe(0);
	});
});

describe("isSkippable", () =>
{
	it("returns true for messages containing [skip]", () =>
	{
		expect(isSkippable("Fix typo [skip]")).toBe(true);
	});

	it("returns true for messages containing [pass]", () =>
	{
		expect(isSkippable("Bump version [pass]")).toBe(true);
	});

	it("returns true for messages containing [stop]", () =>
	{
		expect(isSkippable("[stop] Do not process")).toBe(true);
	});

	it("returns true for messages containing [fail]", () =>
	{
		expect(isSkippable("Known failure [fail]")).toBe(true);
	});

	it("returns false for normal messages", () =>
	{
		expect(isSkippable("Add new feature")).toBe(false);
	});
});

describe("parseBranch", () =>
{
	it("extracts branch name from HEAD -> branch decoration", () =>
	{
		expect(parseBranch("HEAD -> feature-branch")).toBe("feature-branch");
	});

	it("extracts branch name from plain decoration", () =>
	{
		expect(parseBranch("my-branch")).toBe("my-branch");
	});

	it("returns undefined for HEAD-only decoration", () =>
	{
		expect(parseBranch("HEAD")).toBeUndefined();
	});

	it("returns undefined for empty decoration", () =>
	{
		expect(parseBranch("")).toBeUndefined();
	});

	it("extracts first non-HEAD branch from multiple decorations", () =>
	{
		expect(parseBranch("HEAD -> main, origin/main")).toBe("main");
	});
});

describe("parseRemoteBranchOutput", () =>
{
	it("parses remote branch list with default branch pointer", () =>
	{
		const output = [
			"  origin/HEAD -> origin/main",
			"  origin/main",
			"  origin/feature-a",
			"  origin/feature-b",
		].join("\n");

		const result = parseRemoteBranchOutput(output);
		expect(result.defaultBranch).toBe("main");
		expect(result.remoteBranches).toStrictEqual(new Set(["main", "feature-a", "feature-b"]));
		expect(result.remoteBranchRefs.get("main")).toBe("origin/main");
		expect(result.remoteBranchRefs.get("feature-a")).toBe("origin/feature-a");
	});

	it("returns empty sets for empty output", () =>
	{
		const result = parseRemoteBranchOutput("");
		expect(result.defaultBranch).toBeUndefined();
		expect(result.remoteBranches.size).toBe(0);
		expect(result.remoteBranchRefs.size).toBe(0);
	});

	it("parses output without a default branch pointer", () =>
	{
		const output = "  origin/feature-x\n  origin/feature-y";
		const result = parseRemoteBranchOutput(output);
		expect(result.defaultBranch).toBeUndefined();
		expect(result.remoteBranches).toStrictEqual(new Set(["feature-x", "feature-y"]));
	});
});

describe("pruneRemote", () =>
{
	let tempDir: string | undefined;
	let remoteDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
		if (remoteDir)
		{
			rmSync(
				remoteDir,
				{
					recursive: true,
					force: true,
				},
			);
			remoteDir = undefined;
		}
	});

	it("removes stale tracking refs for branches deleted on the remote", async () =>
	{
		// Bare repo acts as the remote
		remoteDir = mkdtempSync(join(tmpdir(), "wip-test-remote-"));
		execSync(
			"git init --bare",
			{
				cwd: remoteDir,
				stdio: "ignore",
			},
		);

		// Working repo pointing at the bare remote
		tempDir = mkdtempSync(join(tmpdir(), "wip-test-"));
		execSync(
			"git init -b main",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execSync(
			"git config user.email test@test.com",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execSync(
			"git config user.name Test",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execFileSync(
			"git",
			["remote", "add", "origin", remoteDir],
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// Push main to the bare remote so there's something for origin/HEAD to reference
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m initial",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execSync(
			"git push origin main",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execSync(
			"git fetch origin",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// Simulate a stale tracking ref: a branch that exists locally as
		// refs/remotes/origin/gone-branch but was never/no-longer on the remote.
		// update-ref bypasses the push path that would otherwise clean up.
		const commitSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();
		execSync(
			`git update-ref refs/remotes/origin/gone-branch ${commitSha}`,
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		const before = await getRemoteBranchInfo(tempDir);
		expect(before.remoteBranches.has("gone-branch")).toBe(true);

		await pruneRemote(tempDir, "origin");

		const after = await getRemoteBranchInfo(tempDir);
		expect(after.remoteBranches.has("gone-branch")).toBe(false);
		expect(after.remoteBranches.has("main")).toBe(true);
	});

	it("is a no-op when the remote does not exist", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		// Should not throw when the remote can't be contacted
		await expect(pruneRemote(tempDir, "nonexistent-remote")).resolves.toBeUndefined();
	});
});

describe("testBranch", () =>
{
	let tempDir: string | undefined;
	let counterDir: string | undefined;

	afterEach(() =>
	{
		for (const dir of [tempDir, counterDir])
		{
			if (dir)
				rmSync(
					dir,
					{
						recursive: true,
						force: true,
					},
				);
		}
		tempDir = undefined;
		counterDir = undefined;
	});

	function setupRedBranch():
	{
		dir: string;
		counter: string;
	}
	{
		const dir = createTestGitRepo("owner", "repo");
		tempDir = dir;
		counterDir = mkdtempSync(join(tmpdir(), "wip-counter-"));
		const counter = join(counterDir, "runs");
		execSync(
			"git commit --allow-empty -m base && git branch base",
			{
				cwd: dir,
				stdio: "ignore",
			},
		);
		execSync(
			"git checkout -b feature && git commit --allow-empty -m red",
			{
				cwd: dir,
				stdio: "ignore",
			},
		);
		execFileSync(
			"git",
			["test", "add", "--test", "default", `echo run >> ${counter}; false`],
			{
				cwd: dir,
				stdio: "ignore",
			},
		);
		return {
			dir,
			counter,
		};
	}

	it("reuses a cached bad result by default and re-runs it only when retest is asked", async () =>
	{
		const {dir, counter} = setupRedBranch();

		const first = await testBranch(dir, "feature", "base", {});
		const second = await testBranch(dir, "feature", "base", {});
		const runsAfterCachedRerun = readFileSync(counter, "utf8");
		const retested = await testBranch(
			dir,
			"feature",
			"base",
			{},
			{
				retest: true,
			},
		);

		expect([
			first.exitCode !== 0,
			second.exitCode !== 0,
			runsAfterCachedRerun,
			retested.exitCode !== 0,
			readFileSync(counter, "utf8"),
		]).toStrictEqual([true, true, "run\n", true, "run\nrun\n"]);
	});
});

describe("isDirty", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("returns false for a clean repo", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		expect(await isDirty(tempDir)).toBe(false);
	});

	it("returns true when a tracked file is modified", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "file.txt"), "changed");
		expect(await isDirty(tempDir)).toBe(true);
	});

	it("returns true when an untracked file exists", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "untracked.txt"), "new file");
		expect(await isDirty(tempDir)).toBe(true);
	});
});

describe("isDetachedHead", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("returns false when on a branch", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		expect(await isDetachedHead(tempDir)).toBe(false);
	});

	it("returns true when HEAD is detached", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const sha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();
		execSync(
			`git checkout ${sha}`,
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		expect(await isDetachedHead(tempDir)).toBe(true);
	});
});

describe("hasUpstreamRef", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("returns true for an existing ref", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		expect(await hasUpstreamRef(tempDir, "HEAD")).toBe(true);
	});

	it("returns false for a nonexistent ref", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		expect(await hasUpstreamRef(tempDir, "origin/nonexistent")).toBe(false);
	});
});

describe("hasTestConfigured", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("returns false when no test config exists", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		expect(await hasTestConfigured(tempDir)).toBe(false);
	});

	it("returns true when test config is set", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execSync(
			"git config test.cmd 'npm test'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		expect(await hasTestConfigured(tempDir)).toBe(true);
	});
});

describe("computeMergeStatus", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("returns zero ahead/behind for identical refs", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const sha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();
		const result = await computeMergeStatus(tempDir, sha, sha);
		expect(result.commitsAhead).toBe(0);
		expect(result.commitsBehind).toBe(0);
		expect(result.rebaseable).toBeNull();
	});

	it("returns correct ahead/behind counts for diverged branches", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// Create a branch with one commit ahead
		execSync(
			"git checkout -b feature",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "feature.txt"), "feature");
		execSync(
			"git add . && git commit -m 'feature commit'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const featureSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		// Go back to main and add a commit (so feature is 1 behind)
		execSync(
			"git checkout main",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "main.txt"), "main update");
		execSync(
			"git add . && git commit -m 'main commit'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const mainSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		const result = await computeMergeStatus(tempDir, featureSha, mainSha);
		expect(result.commitsAhead).toBe(1);
		expect(result.commitsBehind).toBe(1);
		expect(result.rebaseable).toBe(true);
	});

	it("detects non-rebaseable when there are conflicts", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "original");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// Create feature branch that modifies the same file
		execSync(
			"git checkout -b feature",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "file.txt"), "feature change");
		execSync(
			"git add . && git commit -m 'feature change'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const featureSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		// Go back to main and make a conflicting change
		execSync(
			"git checkout main",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "file.txt"), "main change");
		execSync(
			"git add . && git commit -m 'main change'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const mainSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		const result = await computeMergeStatus(tempDir, featureSha, mainSha);
		expect(result.commitsAhead).toBe(1);
		expect(result.commitsBehind).toBe(1);
		expect(result.rebaseable).toBe(false);
	});
});

function setupChildrenAlias(dir: string): void
{
	// Use execFileSync to avoid shell escaping issues with the awk script
	const aliasValue =
		"!PARENT=$(git rev-parse ${1:-HEAD}); git rev-list --all --parents" +
		" | awk -v p=\"$PARENT\" 'NF==2 && $2==p {print $1}'; :";
	execFileSync(
		"git",
		["config", "alias.children", aliasValue],
		{
			cwd: dir,
			stdio: "ignore",
		},
	);
}

describe("getChildren", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("returns empty array when there are no children", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		setupChildrenAlias(tempDir);
		const result = await getChildren(tempDir, "HEAD");
		expect(result).toStrictEqual([]);
	});

	it("returns child SHAs for commits ahead of upstream", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		setupChildrenAlias(tempDir);
		const parentSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		writeFileSync(join(tempDir, "child.txt"), "child");
		execSync(
			"git add . && git commit -m 'child commit'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const childSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		const result = await getChildren(tempDir, parentSha);
		expect(result).toStrictEqual([childSha]);
	});

	it("returns multiple children", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		setupChildrenAlias(tempDir);
		const parentSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		// Create first child on a branch
		execSync(
			"git checkout -b branch-a",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "a.txt"), "a");
		execSync(
			"git add . && git commit -m 'child a'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const childA = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		// Create second child on another branch from the same parent
		execSync(
			`git checkout ${parentSha}`,
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execSync(
			"git checkout -b branch-b",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "b.txt"), "b");
		execSync(
			"git add . && git commit -m 'child b'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const childB = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		const result = await getChildren(tempDir, parentSha);
		expect(sorted(result)).toStrictEqual(sorted([childA, childB]));
	});

	it("records the local branch containing an intermediate child commit, even with HEAD detached on it", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		setupChildrenAlias(tempDir);
		const upstreamSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		execSync(
			"git checkout -b feature-stack",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "first.txt"), "first");
		execSync(
			"git add . && git commit -m 'first stack commit'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const firstSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();
		writeFileSync(join(tempDir, "second.txt"), "second");
		execSync(
			"git add . && git commit -m 'second stack commit'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		// git branch --contains lists "(HEAD detached at <sha>)" too: no branch, and no valid branch name.
		execSync(
			`git checkout --detach ${firstSha}`,
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		const result = await getChildCommits(tempDir, upstreamSha, false);
		const firstChild = result.find((child) => child.sha === firstSha);
		expect(firstChild?.branch).toBeUndefined();
		expect(firstChild?.containingBranch).toBe("feature-stack");
	});

	it("records each child's parent sha from the same log call", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		setupChildrenAlias(tempDir);
		const upstreamSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();
		execSync(
			"git checkout -b parented",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "child.txt"), "child");
		execSync(
			"git add . && git commit -m 'child'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const childSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		const result = await getChildCommits(tempDir, upstreamSha, false);

		expect(
			result.map((c) => (
			{
				sha: c.sha,
				parentSha: c.parentSha,
			})),
		).toStrictEqual([
			{
				sha: childSha,
				parentSha: upstreamSha,
			},
		]);
	});
});

describe("getBehindBranchTips", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("lists the tip of every local branch upstream moved past, never main, nor a branch on upstream", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		const run = (command: string) =>
			execSync(
				command,
				{
					cwd: tempDir,
					stdio: "pipe",
				},
			)
				.toString()
				.trim();
		writeFileSync(join(tempDir, "file.txt"), "hello");
		run("git add . && git commit -m 'initial'");
		run("git checkout -b stale-branch");
		writeFileSync(join(tempDir, "stale.txt"), "stale");
		run("git add . && git commit -m 'stale'");
		const staleSha = run("git rev-parse HEAD");
		run("git checkout main");
		writeFileSync(join(tempDir, "upstream.txt"), "moved");
		run("git add . && git commit -m 'upstream moved'");
		run("git tag upstream-ref");
		run("git checkout -b fresh-branch");
		writeFileSync(join(tempDir, "fresh.txt"), "fresh");
		run("git add . && git commit -m 'fresh'");
		run("git checkout main");
		run("git branch master main~1");

		expect(await getBehindBranchTips(tempDir, "upstream-ref")).toStrictEqual([
			{
				sha: staleSha,
				branch: "stale-branch",
			},
		]);
	});
});

describe("getNeedsRebaseBranches", () =>
{
	let tempDir: string | undefined;

	afterEach(() =>
	{
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	it("does not flag a multi-commit branch as needing rebase when upstream is an ancestor", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const upstreamSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();

		// Simulate upstream ref
		execSync(
			`git tag upstream-ref ${upstreamSha}`,
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// Create a multi-commit branch (2 commits ahead of upstream)
		execSync(
			"git checkout -b feature-branch",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "a.txt"), "a");
		execSync(
			"git add . && git commit -m 'first commit on feature'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "b.txt"), "b");
		execSync(
			"git add . && git commit -m 'second commit on feature'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// upstream-ref IS an ancestor of feature-branch, so it should NOT need rebase
		const result = await getNeedsRebaseBranches(tempDir, "upstream-ref");
		const branchNames = result.map((c) => c.branch);
		expect(branchNames).not.toContain("feature-branch");
	});

	it("flags a branch as needing rebase when upstream is not an ancestor", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// Create a feature branch from initial commit
		execSync(
			"git checkout -b stale-branch",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "feature.txt"), "feature");
		execSync(
			"git add . && git commit -m 'feature work'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// Go back to main and advance it (simulating upstream moving forward)
		execSync(
			"git checkout main",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "main-update.txt"), "updated");
		execSync(
			"git add . && git commit -m 'main moves forward'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const newUpstream = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();
		execSync(
			`git tag upstream-ref ${newUpstream}`,
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		// upstream-ref is NOT an ancestor of stale-branch, so it SHOULD need rebase
		const result = await getNeedsRebaseBranches(tempDir, "upstream-ref");
		const branchNames = result.map((c) => c.branch);
		expect(branchNames).toContain("stale-branch");
	});

	it("records the stale branch tip's parent sha", async () =>
	{
		tempDir = createTestGitRepo("owner", "repo");
		writeFileSync(join(tempDir, "file.txt"), "hello");
		execSync(
			"git add . && git commit -m 'initial'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const base = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();
		execSync(
			"git checkout -b stale-branch",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "feature.txt"), "feature");
		execSync(
			"git add . && git commit -m 'feature work'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		const staleSha = execSync(
			"git rev-parse HEAD",
			{
				cwd: tempDir,
			},
		)
			.toString()
			.trim();
		execSync(
			"git checkout main",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		writeFileSync(join(tempDir, "main-update.txt"), "updated");
		execSync(
			"git add . && git commit -m 'main moves forward'",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);
		execSync(
			"git tag upstream-ref HEAD",
			{
				cwd: tempDir,
				stdio: "ignore",
			},
		);

		const result = await getNeedsRebaseBranches(tempDir, "upstream-ref");

		expect(
			result.map((c) => (
			{
				sha: c.sha,
				parentSha: c.parentSha,
			})),
		).toStrictEqual([
			{
				sha: staleSha,
				parentSha: base,
			},
		]);
	});
});

function branchTips(dir: string): string
{
	return execSync(
		"git for-each-ref --format='%(refname:short) %(objectname)' refs/heads",
		{
			cwd: dir,
		},
	)
		.toString()
		.trim();
}

describe("createBranchForChild", () =>
{
	let tempDir: string | undefined;

	beforeEach(() =>
	{
		initDb(":memory:");
	});

	afterEach(() =>
	{
		resetDb();
		if (tempDir)
		{
			rmSync(
				tempDir,
				{
					recursive: true,
					force: true,
				},
			);
			tempDir = undefined;
		}
	});

	function setupTwoCommits():
	{
		dir: string;
		base: string;
		child: string;
	}
	{
		const dir = createTestGitRepo("owner", "repo");
		tempDir = dir;
		execSync(
			"git commit --allow-empty -m base",
			{
				cwd: dir,
				stdio: "ignore",
			},
		);
		const base = execSync(
			"git rev-parse HEAD",
			{
				cwd: dir,
			},
		)
			.toString()
			.trim();
		execSync(
			"git commit --allow-empty -m child",
			{
				cwd: dir,
				stdio: "ignore",
			},
		);
		const child = execSync(
			"git rev-parse HEAD",
			{
				cwd: dir,
			},
		)
			.toString()
			.trim();
		return {
			dir,
			base,
			child,
		};
	}

	it("creates a local branch at the commit under its cached name", async () =>
	{
		const {dir, child} = setupTwoCommits();
		setBranchName(child, "proj", "add-the-child-commit");

		const name = await createBranchForChild(
			dir,
			{
				sha: child,
				shortSha: child.slice(0, 7),
				subject: "child",
			},
			"proj",
		);

		expect(
			{
				name,
				tips: branchTips(dir),
				cached: getBranchName(child, "proj"),
			},
		).toStrictEqual(
			{
				name: "add-the-child-commit",
				tips: [`add-the-child-commit ${child}`, `main ${child}`].join("\n"),
				cached: "add-the-child-commit",
			},
		);
	});

	it("never overwrites an existing branch at a different sha and picks the next name", async () =>
	{
		const {dir, base, child} = setupTwoCommits();
		execSync(
			`git branch add-the-child-commit ${base}`,
			{
				cwd: dir,
				stdio: "ignore",
			},
		);
		setBranchName(child, "proj", "add-the-child-commit");

		const name = await createBranchForChild(
			dir,
			{
				sha: child,
				shortSha: child.slice(0, 7),
				subject: "child",
			},
			"proj",
		);

		expect(
			{
				name,
				tips: branchTips(dir),
				cached: getBranchName(child, "proj"),
			},
		).toStrictEqual(
			{
				name: "add-the-child-commit-2",
				tips: [`add-the-child-commit ${base}`, `add-the-child-commit-2 ${child}`, `main ${child}`].join("\n"),
				cached: "add-the-child-commit-2",
			},
		);
	});
});
