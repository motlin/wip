import {useQuery} from "@tanstack/react-query";
import {LadderResultsContext} from "./ladder-results.js";
import {ladderResultsQueryOptions} from "./queries.js";

/**
 * One ladder-results subscription for every card below it. A useQuery per
 * card put one observer per card on the 5 s poll.
 */
export function LadderResultsProvider({children}: {children: React.ReactNode})
{
	const {data = []} = useQuery(ladderResultsQueryOptions());
	return <LadderResultsContext value={data}>{children}</LadderResultsContext>;
}
