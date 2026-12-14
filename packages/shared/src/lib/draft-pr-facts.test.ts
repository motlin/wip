import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {execa} from "execa";
import {afterEach, beforeEach, describe, expect, it} from "vite-plus/test";

import {readDraftPrRepoFacts, resetDraftPrRepoFactsCache} from "./draft-pr-facts.js";
import {getViewerPermission, resetViewerPermissionCache} from "./github-viewer-permission.js";
import {resetGitHubRateLimit} from "./rate-limit.js";
import {resetGitHubClient, setGitHubClient} from "../services/github-client.js";

async function gitIn(dir: string, ...args: string[]): Promise<string>
{
	return (await execa("git", ["-C", dir, ...args])).stdout.trim();
}

/** A repo with one commit per ref, each holding only README.md and the given `.github/workflows` files; the last ref stays checked out. */
async function repoWithRefs(refs: Record<string, Record<string, string>>): Promise<string>
{
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wip-draft-pr-facts-"));
	await gitIn(dir, "init", "-q");
	await gitIn(dir, "config", "user.email", "test@example.com");
	await gitIn(dir, "config", "user.name", "Test");
	/* oxlint-disable no-await-in-loop -- each ref's commit builds on the shared working tree */
	for (const [ref, files] of Object.entries(refs))
	{
		await gitIn(dir, "checkout", "-q", "--orphan", ref);
		await gitIn(dir, "rm", "-rfq", "--ignore-unmatch", ".");
		fs.writeFileSync(path.join(dir, "README.md"), "x\n");
		for (const [name, text] of Object.entries(files))
		{
			fs.mkdirSync(
				path.join(dir, ".github", "workflows"),
				{
					recursive: true,
				},
			);
			fs.writeFileSync(path.join(dir, ".github", "workflows", name), text);
		}
		await gitIn(dir, "add", "-A");
		await gitIn(dir, "commit", "-q", "-m", ref);
	}
	/* oxlint-enable no-await-in-loop */
	return dir;
}

async function repoWithWorkflows(files: Record<string, string>): Promise<string>
{
	return repoWithRefs(
		{
			main: files,
		},
	);
}

async function workflowsOn(dir: string, refs: readonly string[]): Promise<Record<string, boolean | undefined>>
{
	const entries = await Promise.all(
		refs.map(
			async (ref) =>
				[ref, (await readDraftPrRepoFacts(dir, ref, "alice/repo", false))?.hasPullRequestWorkflows] as const,
		),
	);
	return Object.fromEntries(entries);
}

describe("readDraftPrRepoFacts", () =>
{
	const dirs: string[] = [];
	let queries = 0;
	let isPrivate: boolean | Error = false;
	let viewerPermission: string | null = "WRITE";

	beforeEach(() =>
	{
		resetGitHubRateLimit();
		resetDraftPrRepoFactsCache();
		queries = 0;
		isPrivate = false;
		viewerPermission = "WRITE";
		resetViewerPermissionCache();
		setGitHubClient(
			{
				graphql: async () =>
				{
					queries += 1;
					if (isPrivate instanceof Error) throw isPrivate;
					return Promise.resolve(
						{
							data:
							{
								repository:
								{
									isPrivate,
									viewerPermission,
								},
							},
						},
					);
				},
			},
		);
	});

	afterEach(() =>
	{
		resetGitHubClient();
		for (const dir of dirs.splice(0))
			fs.rmSync(
				dir,
				{
					recursive: true,
					force: true,
				},
			);
	});

	it("finds a pull_request trigger in each YAML spelling of on:, and ignores expressions, comments and pull_request_target", async () =>
	{
		const dir = await repoWithRefs(
			{
				scalar:
				{
					"ci.yml": "on: pull_request\njobs: {}\n",
				},
				list:
				{
					"ci.yml": "on: [push, pull_request]\n",
				},
				map:
				{
					"ci.yml": "on:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n",
				},
				typed:
				{
					"ci.yml": "on:\n  pull_request:\n    types: [opened, synchronize]\n",
				},
				expression:
				{
					"ci.yml": "on: push\njobs:\n  a:\n    if: github.event.pull_request.draft == false\n",
				},
				eventName:
				{
					"ci.yml": "on: push\njobs:\n  a:\n    if: github.event_name == 'pull_request'\n",
				},
				comment:
				{
					"ci.yml": "on: push # not pull_request\n",
				},
				target:
				{
					"ci.yml": "on: pull_request_target\n",
				},
			},
		);
		dirs.push(dir);
		expect(
			await workflowsOn(dir, ["scalar", "list", "map", "typed", "expression", "eventName", "comment", "target"]),
		).toStrictEqual(
			{
				scalar: true,
				list: true,
				map: true,
				typed: true,
				expression: false,
				eventName: false,
				comment: false,
				target: false,
			},
		);
	});

	it("reads the workflows committed on the ref, not the working tree", async () =>
	{
		const dir = await repoWithRefs(
			{
				withPr:
				{
					"ci.yml": "on: [push, pull_request]\n",
					"notes.md": "pull_request",
				},
				none: {},
				pushOnly:
				{
					"ci.yaml": "on: push\n",
				},
			},
		);
		dirs.push(dir);
		fs.writeFileSync(path.join(dir, ".github", "workflows", "ci.yaml"), "on: pull_request\n");
		expect(await workflowsOn(dir, ["withPr", "pushOnly", "none"])).toStrictEqual(
			{
				withPr: true,
				pushOnly: false,
				none: false,
			},
		);
	});

	it("combines the repo's visibility with its pull_request workflows, asking GitHub once per repo", async () =>
	{
		const dir = await repoWithWorkflows(
			{
				"ci.yml": "on: pull_request\n",
			},
		);
		dirs.push(dir);
		isPrivate = false;
		const first = await readDraftPrRepoFacts(dir, "main", "alice/repo", false);
		const second = await readDraftPrRepoFacts(dir, "main", "alice/repo", false);
		expect(
			{
				first,
				second,
				queries,
			},
		).toStrictEqual(
			{
				first:
				{
					repository: "alice/repo",
					isPrivate: false,
					hasPullRequestWorkflows: true,
					tokenShortfall: null,
				},
				second:
				{
					repository: "alice/repo",
					isPrivate: false,
					hasPullRequestWorkflows: true,
					tokenShortfall: null,
				},
				queries: 1,
			},
		);
	});

	it("is unknown (null, not cached) when GitHub can't say", async () =>
	{
		const dir = await repoWithWorkflows(
			{
				"ci.yml": "on: pull_request\n",
			},
		);
		dirs.push(dir);
		isPrivate = new Error("boom");
		const failed = await readDraftPrRepoFacts(dir, "main", "alice/repo", false);
		isPrivate = true;
		const retried = await readDraftPrRepoFacts(dir, "main", "alice/repo", false);
		expect(
			{
				failed,
				retried,
				queries,
			},
		).toStrictEqual(
			{
				failed: null,
				retried:
				{
					repository: "alice/repo",
					isPrivate: true,
					hasPullRequestWorkflows: true,
					tokenShortfall: null,
				},
				queries: 2,
			},
		);
	});

	it("reads whether the token can open PRs with a head branch in the repo, and seeds Open PR's permission cache", async () =>
	{
		const dir = await repoWithWorkflows(
			{
				"ci.yml": "on: pull_request\n",
			},
		);
		dirs.push(dir);
		viewerPermission = "READ";
		const sameRepo = await readDraftPrRepoFacts(dir, "main", "org/repo", false);
		const fromFork = await readDraftPrRepoFacts(dir, "main", "org/repo", true);
		const permission = await getViewerPermission("org/repo");
		expect(
			{
				sameRepo,
				fromFork,
				permission,
				queries,
			},
		).toStrictEqual(
			{
				sameRepo:
				{
					repository: "org/repo",
					isPrivate: false,
					hasPullRequestWorkflows: true,
					tokenShortfall: "read-only",
				},
				fromFork:
				{
					repository: "org/repo",
					isPrivate: false,
					hasPullRequestWorkflows: true,
					tokenShortfall: null,
				},
				permission: "READ",
				queries: 2,
			},
		);
	});
});
