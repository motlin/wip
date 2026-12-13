import {type AdvancePlan, planProject, type ProjectInfo} from "@wip/shared";

/** Why advance cannot work on the project's checkout, or undefined when it can. */
export function advanceBlocker(project: ProjectInfo): string | undefined
{
	if (project.dirty) return "dirty";
	if (project.detachedHead) return "detached head";
	if (!project.hasTestConfigured) return "no test configured";
	return undefined;
}

/** The project's advance plan, or undefined when it has no unit to advance and no baseline to test. */
export async function planAdvanceWork(project: ProjectInfo): Promise<AdvancePlan | undefined>
{
	const plan = await planProject(
		{
			project: project.name,
			dir: project.dir,
			upstreamRef: project.upstreamRef,
		},
	);
	if (plan.units.length === 0 && !plan.baseline.needsTest) return undefined;
	return plan;
}
