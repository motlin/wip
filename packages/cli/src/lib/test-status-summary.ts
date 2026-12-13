import type {TestStatus} from "@wip/shared";

/** How many commits passed, failed or have no result yet. */
export interface TestStatusSummary
{
	total: number;
	passed: number;
	failed: number;
	/** Neither passed nor failed: untested, or still running. */
	unknown: number;
}

/** Counts `commits` by test status; one whose test is neither passed nor failed counts as unknown. */
export function summarizeTestStatuses(
	commits: readonly
	{
		testStatus: TestStatus;
	}[],
): TestStatusSummary
{
	const passed = commits.filter((c) => c.testStatus === "passed").length;
	const failed = commits.filter((c) => c.testStatus === "failed").length;
	return {
		total: commits.length,
		passed,
		failed,
		unknown: commits.length - passed - failed,
	};
}
