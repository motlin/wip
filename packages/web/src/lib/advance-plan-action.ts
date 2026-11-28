import type {AdvancePlanBranchSummary} from "./server-fns.js";

export type BranchAction = "test" | "rebase" | "resolve-conflicts" | "fix-failure";

/** Keys a branch action's pending state and message on the Advance Plan page. */
export function actionKey(branch: AdvancePlanBranchSummary, action: BranchAction): string
{
	return `${branch.project}:${branch.branch}:${action}`;
}
