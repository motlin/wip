import {createContext, useContext} from "react";
import type {LadderResult} from "@wip/shared";

/** Filled by LadderResultsProvider (ladder-results-context.tsx) from its one ladder-results subscription. */
export const LadderResultsContext = createContext<readonly LadderResult[] | undefined>(undefined);

export function useLadderResults(): readonly LadderResult[]
{
	const results = useContext(LadderResultsContext);
	if (results === undefined) throw new Error("useLadderResults must be used within LadderResultsProvider");
	return results;
}
