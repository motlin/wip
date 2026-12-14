import {Args, Command, Flags} from "@oclif/core";
import chalk from "chalk";

import {runInRepoQueue, runQueuedGit} from "../lib/repo-queue.js";
import
{
	compareUrl,
	createBranchForChild,
	createPullRequest,
	discoverAllProjects,
	getBranchName,
	getChildCommits,
	getProjectsDirs,
	getViewerPermission,
	isDirty,
	prRepository,
	prTokenShortfall,
	suggestBranchNames,
	type ProjectInfo,
} from "@wip/shared";

interface PushResult
{
	sha: string;
	shortSha: string;
	branch: string;
	subject: string;
	status: "pushed" | "failed" | "planned";
	error?: string;
	prUrl?: string;
	compareUrl?: string;
}

interface PushJson
{
	dryRun: boolean;
	pushed: PushResult[];
	skippedProjects: string[];
	summary:
	{
		pushed: number;
		planned: number;
		failed: number;
		skipped: number;
	};
}

export default class Push extends Command
{
	static override args =
	{
		project: Args.string(
			{
				description: "Filter to a specific project name",
			},
		),
	};

	static override description =
		"Push green children: create branches, push them to origin, and optionally open draft PRs into the upstream repo";

	static override enableJsonFlag = true;

	static override examples = [
		"<%= config.bin %> push",
		"<%= config.bin %> push liftwizard",
		"<%= config.bin %> push --dry-run",
		"<%= config.bin %> push --json",
	];

	static override flags =
	{
		"dry-run": Flags.boolean(
			{
				char: "n",
				default: false,
				description: "Show what would be pushed without pushing",
			},
		),
		pr: Flags.boolean(
			{
				default: false,
				description: "Also create draft PRs for new branches",
			},
		),
		"projects-dir": Flags.string(
			{
				description: "Override projects directory",
			},
		),
	};

	async run(): Promise<PushJson>
	{
		const {args, flags} = await this.parse(Push);
		const projectsDirs = getProjectsDirs(flags["projects-dir"]);
		const projects = await discoverAllProjects(projectsDirs);

		const pushResults: PushResult[] = [];
		const skippedProjects: string[] = [];

		/* oxlint-disable no-await-in-loop -- pushes run sequentially: ordered console output and per-project git state */
		for (const p of projects)
		{
			if (args.project && p.name !== args.project) continue;

			const dirty = await isDirty(p.dir);
			if (dirty)
			{
				this.log(chalk.dim(`Skipping ${p.name} (dirty)`));
				skippedProjects.push(p.name);
				continue;
			}

			const children = await getChildCommits(p.dir, p.upstreamRef, p.hasTestConfigured);
			const green = children.filter((c) => c.testStatus === "passed" && !c.skippable);

			if (green.length === 0) continue;

			this.log(chalk.bold(`\n${p.name}`) + chalk.dim(` (${green.length} green children)`));

			// Name branchless commits in one parallel batch, as `wip test` does; createBranchForChild reuses the cached names.
			const branchless = green.filter((c) => !c.branch);
			if (branchless.length > 0)
			{
				await suggestBranchNames(
					branchless.map((c) => (
					{
						sha: c.sha,
						project: p.name,
						subject: c.subject,
						dir: p.dir,
					})),
				);
			}

			for (const child of green)
			{
				if (flags["dry-run"])
				{
					const plannedBranch = child.branch ?? getBranchName(child.sha, p.name) ?? "(pending)";
					this.log(`  would push ${child.shortSha} ${child.subject} \u2192 ${plannedBranch}`);
					pushResults.push(
						{
							sha: child.sha,
							shortSha: child.shortSha,
							branch: plannedBranch,
							subject: child.subject,
							status: "planned",
						},
					);
					continue;
				}

				let branchName: string;
				try
				{
					branchName = await runInRepoQueue(p.name, "branch", "git-write", async () =>
						createBranchForChild(p.dir, child, p.name),
					);
				}
				catch (error)
				{
					const message = error instanceof Error ? error.message : String(error);
					this.log(chalk.red(`  \u2717 failed to name a branch for ${child.shortSha}: ${message}`));
					pushResults.push(
						{
							sha: child.sha,
							shortSha: child.shortSha,
							branch: "(unnamed)",
							subject: child.subject,
							status: "failed",
							error: message,
						},
					);
					continue;
				}

				const candidate =
				{
					sha: child.sha,
					shortSha: child.shortSha,
					branch: branchName,
					subject: child.subject,
				};

				// Branches go to origin (the fork, or the repo itself when origin is the upstream remote), as
				// the web's Open PR pushes them; the PR then asks to merge them into the upstream repo.
				const pushResult = await runQueuedGit(p, "push", "git-write", [
					"push",
					"-u",
					"origin",
					`${child.sha}:refs/heads/${branchName}`,
				]);

				if (pushResult.exitCode === 0)
				{
					this.log(chalk.green(`  \u2713 pushed ${child.shortSha} \u2192 ${branchName}`));
					const result: PushResult =
					{
						...candidate,
						status: "pushed",
					};

					if (flags.pr)
					{
						Object.assign(result, await this.openPR(p, branchName, child.subject));
					}

					pushResults.push(result);
				}
				else
				{
					this.log(chalk.red(`  \u2717 failed to push ${child.shortSha}: ${pushResult.stderr}`));
					pushResults.push(
						{
							...candidate,
							status: "failed",
							error: pushResult.stderr,
						},
					);
				}
			}
		}
		/* oxlint-enable no-await-in-loop */

		const pushedCount = pushResults.filter((r) => r.status === "pushed").length;
		const plannedCount = pushResults.filter((r) => r.status === "planned").length;
		const failedCount = pushResults.filter((r) => r.status === "failed").length;

		if (flags["dry-run"])
		{
			this.log(`\nWould push ${plannedCount} branches, skipped ${skippedProjects.length} dirty projects`);
		}
		else
		{
			this.log(`\nPushed ${pushedCount} branches, skipped ${skippedProjects.length} dirty projects`);
		}

		return {
			dryRun: flags["dry-run"],
			pushed: pushResults,
			skippedProjects,
			summary:
			{
				pushed: pushedCount,
				planned: plannedCount,
				failed: failedCount,
				skipped: skippedProjects.length,
			},
		};
	}

	/**
	 * Opens a draft PR for the pushed branch in the project's PR repo, through the GitHub API like the
	 * web's Open PR: a fork's branch is named `<fork owner>:<branch>`. When the token can't open a PR
	 * from a branch in the PR repo itself, it prints GitHub's prefilled new-PR page instead. An existing
	 * PR for the branch comes back as GitHub's error.
	 */
	private async openPR(
		p: ProjectInfo,
		branch: string,
		title: string,
	): Promise<Pick<PushResult, "prUrl" | "compareUrl">>
	{
		const repository = prRepository(p);
		const [owner, name] = repository.split("/");
		if (!owner || !name)
		{
			this.log(chalk.red(`    Failed to create PR: could not parse owner/repo from ${repository}`));
			return {};
		}

		const headInFork = p.upstreamRemote !== "origin";
		const shortfall = prTokenShortfall(await getViewerPermission(repository), headInFork);
		if (shortfall !== null)
		{
			const url = compareUrl(
				{
					repository,
					baseRefName: p.upstreamBranch,
					headRefName: branch,
					title,
				},
			);
			this.log(
				chalk.yellow(`    Your GitHub token has ${shortfall} access to ${repository}; create the PR at ${url}`),
			);
			return {
				compareUrl: url,
			};
		}

		const [originOwner] = p.originRemote.split("/");
		const result = await createPullRequest(
			{
				owner,
				name,
				baseRefName: p.upstreamBranch,
				headRefName: headInFork ? `${originOwner}:${branch}` : branch,
				title,
				body: "",
				draft: true,
			},
		);

		if (result.ok)
		{
			this.log(chalk.green(`    Created draft PR: ${result.prUrl}`));
			return {
				prUrl: result.prUrl,
			};
		}

		this.log(chalk.red(`    Failed to create PR: ${result.message}`));
		return {};
	}
}
