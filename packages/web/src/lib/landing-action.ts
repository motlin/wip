import type {GitChildResult} from "@wip/shared";
import
{
	commitLookup,
	prChecksFailed,
	prChecksPending,
	type ReadyToLandItem,
	type ReadyToLandState,
} from "@wip/shared/ready-to-land.js";

/**
 * The row's next step: in a pull-request repo, merge its PR, or open one when it has none yet (a
 * PR the user clicks to open is user-initiated); fast-forward local main otherwise (never a push:
 * pushing main is the separate Push step). Null only when a
 * pull-request repo's commit has no branch to open a PR from. `autoMerge` marks a step that turns on
 * auto-merge (the repo allows it): Open PR, and Merge PR while the checks still run. A commit whose PR is
 * still a draft (draft-PR verification opened it) offers Open PR too, which marks that draft ready
 * (`draftPrNumber`) instead of opening another.
 */
export type LandingAction =
	|
	  {
			kind: "merge-pr";
			label: string;
			prNumber: number;
			autoMerge: boolean;
	  }
	|
	  {
			kind: "open-pr";
			label: string;
			branch: string;
			autoMerge: boolean;
			draftPrNumber?: number;
	  }
	|
	  {
			kind: "fast-forward";
			label: string;
	  };

export function landingAction(
	item: ReadyToLandItem,
	commit: GitChildResult | undefined,
	upstreamBranch = "main",
): LandingAction | null
{
	if (item.landing !== "pull-request")
		return {
			kind: "fast-forward",
			label: `Fast-forward ${upstreamBranch}`,
		};
	const autoMergeAllowed = commit?.autoMergeAllowed === true;
	const draftBranch = item.branch ?? commit?.branch;
	if (commit?.prNumber !== undefined && commit.mergeStateStatus === "DRAFT" && draftBranch !== undefined)
	{
		return {
			kind: "open-pr",
			label: "Open PR",
			branch: draftBranch,
			autoMerge: autoMergeAllowed,
			draftPrNumber: commit.prNumber,
		};
	}
	if (commit?.prNumber !== undefined)
	{
		return {
			kind: "merge-pr",
			label: `Merge PR #${commit.prNumber}`,
			prNumber: commit.prNumber,
			autoMerge: autoMergeAllowed && prChecksPending(commit),
		};
	}
	const branch = item.branch ?? commit?.branch;
	return branch === undefined
		? null
		:
			{
				kind: "open-pr",
				label: "Open PR",
				branch,
				autoMerge: autoMergeAllowed,
			};
}

/**
 * Ready rows worth asking GitHub whether Actions refused to run for billing: pull-request rows whose
 * PR checks failed. Every other row keeps its landing action as is.
 */
export function billingCheckCandidates(
	state: ReadyToLandState | null | undefined,
	commits: readonly GitChildResult[],
): ReadyToLandItem[]
{
	if (!state) return [];
	const commitOf = commitLookup(commits);
	return [...state.ready, ...(state.checksFailed ?? [])].filter((item) =>
	{
		const commit = commitOf(item);
		return item.landing === "pull-request" && commit !== undefined && prChecksFailed(commit);
	});
}
