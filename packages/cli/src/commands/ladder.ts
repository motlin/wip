import {Args, Command, Flags} from "@oclif/core";
import chalk from "chalk";

import {admissionFlags, parseAdmissionThresholds} from "../lib/admission-flags.js";
import {type ProjectSelection, selectsProject} from "../lib/project-selection.js";
import
{
	createMachineBuildLock,
	createRepoResourceLock,
	createSystemProbe,
	discoverAllProjects,
	getInventoryPath,
	getProjectsDirs,
	inventoryExists,
	loadInventory,
	selectTrackedProjects,
	ladderResultsToTree,
	renderTree,
	getLadderBackgroundRebase,
	runLadderAcrossProjects,
	type LadderResult,
	type ReportNode,
} from "@wip/shared";

interface LadderJson
{
	dryRun: boolean;
	results: LadderResult[];
	tree: ReportNode;
}

export default class Ladder extends Command
{
	static override args =
	{
		project: Args.string(
			{
				description: "Project name to run the ladder on",
			},
		),
	};

	static override description =
		"Bring repos' branches up to date safely: fetch upstream, fast-forward and rebase local branches, delete merged branches, and prune stale worktrees. Stops at conflicts it can't resolve; never pushes.";

	static override enableJsonFlag = true;

	static override examples = [
		"<%= config.bin %> ladder liftwizard",
		"<%= config.bin %> ladder --all --dry-run",
		"<%= config.bin %> ladder --all --json",
	];

	static override flags =
	{
		all: Flags.boolean(
			{
				default: false,
				description: "Run on every tracked (non-skip) project in the registry",
			},
		),
		"dry-run": Flags.boolean(
			{
				char: "n",
				default: false,
				description: "Show the rungs that would run without running them",
			},
		),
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
		"global-concurrency": Flags.integer(
			{
				default: 2,
				description: "Max projects in flight at once",
			},
		),
		...admissionFlags,
		"projects-dir": Flags.string(
			{
				description: "Override projects directory",
			},
		),
	};

	async run(): Promise<LadderJson>
	{
		const {args, flags} = await this.parse(Ladder);
		if (!args.project && !flags.all)
		{
			this.error("Specify a project name or --all");
		}
		if (!args.project && !inventoryExists())
		{
			this.error(
				`No project registry at ${getInventoryPath()}; import one with \`wip inventory import\` before running the ladder on every project`,
			);
		}
		const selection: ProjectSelection =
		{
			project: args.project,
			include: flags.include,
			exclude: flags.exclude,
		};
		const discovered = await discoverAllProjects(getProjectsDirs(flags["projects-dir"]));
		const candidates = args.project ? discovered : selectTrackedProjects(discovered, loadInventory().projects);
		const projects = candidates.filter((p) => selectsProject(selection, p.name));
		if (args.project && projects.length === 0)
		{
			this.error(`Unknown project: ${args.project}`);
		}

		const dryRun = flags["dry-run"];
		const results = await runLadderAcrossProjects(
			projects,
			{
				probe: createSystemProbe(),
				resourceLock: createRepoResourceLock(),
				buildLock: createMachineBuildLock(),
				dryRun,
				backgroundRebase: getLadderBackgroundRebase(),
				globalConcurrency: flags["global-concurrency"],
				...parseAdmissionThresholds(flags),
				onResult: (r) =>
				{
					if (this.jsonEnabled()) return;
					this.log(`${r.stop ? chalk.red("✗") : chalk.green("✓")} ${r.project}`);
				},
			},
		);

		const tree = ladderResultsToTree(results, dryRun);
		if (!this.jsonEnabled()) this.log(renderTree(tree));
		return {
			dryRun,
			results,
			tree,
		};
	}
}
