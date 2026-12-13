import {Args, Command, Flags} from "@oclif/core";

import {type ProjectSelection, selectsProject} from "../../lib/project-selection.js";
import
{
	type AdvancePlan,
	discoverAllProjects,
	getProjectsDirs,
	planProject,
	resolveAdvanceConcurrency,
} from "@wip/shared";

interface ProjectPlan extends AdvancePlan
{
	dir: string;
	upstreamRemote: string;
	upstreamBranch: string;
	concurrency: number;
}

export default class AdvancePlanCommand extends Command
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
		"Compute the advance plan (DAG-deduped units + per-repo concurrency) for the skill/engine to drive";

	static enableJsonFlag = true;

	static override examples = [
		"<%= config.bin %> advance plan --json",
		"<%= config.bin %> advance plan liftwizard --json",
		"<%= config.bin %> advance plan --include '*-template' --json",
	];

	static override flags =
	{
		include: Flags.string(
			{
				multiple: true,
				description: "Glob/substring of project names to include",
			},
		),
		exclude: Flags.string(
			{
				multiple: true,
				description: "Glob/substring of project names to exclude",
			},
		),
		"projects-dir": Flags.string(
			{
				description: "Override projects directory",
			},
		),
	};

	async run(): Promise<ProjectPlan[]>
	{
		const {args, flags} = await this.parse(AdvancePlanCommand);
		const selection: ProjectSelection =
		{
			project: args.project,
			include: flags.include,
			exclude: flags.exclude,
		};
		const projects = await discoverAllProjects(getProjectsDirs(flags["projects-dir"]));

		const plans: ProjectPlan[] = [];
		/* oxlint-disable no-await-in-loop -- projects are planned sequentially to bound git subprocess load */
		for (const p of projects)
		{
			if (!selectsProject(selection, p.name)) continue;
			if (p.dirty || p.detachedHead || !p.hasTestConfigured) continue;

			const plan = await planProject(
				{
					project: p.name,
					dir: p.dir,
					upstreamRef: p.upstreamRef,
				},
			);
			if (plan.units.length === 0 && !plan.baseline.needsTest) continue;

			plans.push(
				{
					...plan,
					dir: p.dir,
					upstreamRemote: p.upstreamRemote,
					upstreamBranch: p.upstreamBranch,
					concurrency: resolveAdvanceConcurrency(p.name, p.dir),
				},
			);
		}
		/* oxlint-enable no-await-in-loop */

		for (const plan of plans)
		{
			this.log(
				`${plan.project}: ${plan.units.length} unit(s), concurrency ${plan.concurrency}${
					plan.baseline.needsTest ? ", baseline needs test" : ""
				}`,
			);
		}
		return plans;
	}
}
