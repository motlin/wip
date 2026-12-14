import {Args, Command, Flags} from "@oclif/core";
import chalk from "chalk";

import {summarizeTestStatuses, type TestStatusSummary} from "../lib/test-status-summary.js";
import {type ChildCommit, discoverAllProjects, getChildCommits, getProjectsDirs} from "@wip/shared";

interface ProjectChildren
{
	name: string;
	dir: string;
	children: ChildCommit[];
}

interface ChildrenJson
{
	projects: ProjectChildren[];
	summary: TestStatusSummary;
}

export default class Children extends Command
{
	static override args =
	{
		project: Args.string(
			{
				description: "Filter to a specific project name",
			},
		),
	};

	static override description = "List child commits across all projects with test status";

	static override enableJsonFlag = true;

	static override examples = [
		"<%= config.bin %> children",
		"<%= config.bin %> children liftwizard",
		"<%= config.bin %> children --json",
	];

	static override flags =
	{
		"projects-dir": Flags.string(
			{
				description: "Override projects directory",
			},
		),
	};

	async run(): Promise<ChildrenJson>
	{
		const {args, flags} = await this.parse(Children);
		const projectsDirs = getProjectsDirs(flags["projects-dir"]);
		const projects = await discoverAllProjects(projectsDirs);

		const results: ProjectChildren[] = [];

		/* oxlint-disable no-await-in-loop -- projects are processed sequentially to bound git subprocess load */
		for (const p of projects)
		{
			if (args.project && p.name !== args.project) continue;

			const children = await getChildCommits(p.dir, p.upstreamRef, p.hasTestConfigured);
			if (children.length === 0) continue;

			if (children.length > 0)
			{
				results.push(
					{
						name: p.name,
						dir: p.dir,
						children,
					},
				);
			}
		}
		/* oxlint-enable no-await-in-loop */

		const summary = summarizeTestStatuses(results.flatMap((r) => r.children));

		const output: ChildrenJson =
		{
			projects: results,
			summary,
		};

		if (results.length === 0)
		{
			this.log("No children found.");
			return output;
		}

		for (const proj of results)
		{
			this.log(chalk.bold(`\n${proj.name}`) + chalk.dim(` (${proj.children.length} children)`));

			for (const c of proj.children)
			{
				const statusIcon =
					c.testStatus === "passed"
						? chalk.green("\u2713")
						: c.testStatus === "failed"
							? chalk.red("\u2717")
							: chalk.yellow("?");

				const branch = c.branch ? chalk.cyan(c.branch) : chalk.dim("no branch");
				const skip = c.skippable ? chalk.dim(" [skip]") : "";

				this.log(`  ${statusIcon} ${c.shortSha} ${c.date} ${c.subject}${skip}`);
				this.log(`    ${branch}`);
			}
		}

		this.log(
			`\nTotal: ${summary.total} children — ${chalk.green(`${summary.passed} passed`)}, ${chalk.red(`${summary.failed} failed`)}, ${chalk.yellow(`${summary.unknown} unknown`)}`,
		);

		return output;
	}
}
