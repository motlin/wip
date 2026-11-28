import {useCallback, useSyncExternalStore} from "react";
import type {RefreshSchedulerState} from "./refresh-scheduler.js";
import type {MergeStatusEvent, TaskEvent} from "./server-events-schema.js";
import
{
	getAllTasksSnapshot,
	getMergeStatusSnapshot,
	getSchedulerStateSnapshot,
	getServerSchedulerStateSnapshot,
	getServerTasksSnapshot,
	getTaskLogSnapshot,
	getTaskSnapshot,
	hasActiveTasksSnapshot,
	subscribeToStoreKey,
	taskStoreKey,
} from "./server-events-store.js";

export type {TaskEvent, MergeStatusEvent};

// Hooks over the live store that ServerEventsProvider (server-events-context.tsx) feeds from the app's one EventSource.

export function useTestJob(sha: string, project: string): TaskEvent | undefined
{
	const subscribe = useCallback(
		(listener: () => void) => subscribeToStoreKey(`task:${taskStoreKey(project, sha)}`, listener),
		[project, sha],
	);
	return useSyncExternalStore(
		subscribe,
		() => getTaskSnapshot(sha, project),
		() => undefined,
	);
}

export function useTestLog(sha: string, project: string): string | undefined
{
	const subscribe = useCallback(
		(listener: () => void) => subscribeToStoreKey(`log:${taskStoreKey(project, sha)}`, listener),
		[project, sha],
	);
	return useSyncExternalStore(
		subscribe,
		() => getTaskLogSnapshot(sha, project),
		() => undefined,
	);
}

export function useMergeStatus(sha: string, project: string): MergeStatusEvent | undefined
{
	const subscribe = useCallback(
		(listener: () => void) => subscribeToStoreKey(`merge:${taskStoreKey(project, sha)}`, listener),
		[project, sha],
	);
	return useSyncExternalStore(
		subscribe,
		() => getMergeStatusSnapshot(sha, project),
		() => undefined,
	);
}

/** Live background-work queue state, for the Tasks page's scheduler panel. */
export function useRefreshSchedulerState(): RefreshSchedulerState
{
	const subscribe = useCallback((listener: () => void) => subscribeToStoreKey("scheduler", listener), []);
	return useSyncExternalStore(subscribe, getSchedulerStateSnapshot, getServerSchedulerStateSnapshot);
}

/** Full live task map plus lookups, for the Tasks and Advance Plan pages. */
export function useAllTasks():
{
	tasks: ReadonlyMap<string, TaskEvent>;
	getTask: (sha: string, project: string) => TaskEvent | undefined;
	getLog: (sha: string, project: string) => string | undefined;
	hasActiveTasks: boolean;
}
{
	const subscribe = useCallback((listener: () => void) => subscribeToStoreKey("tasks", listener), []);
	const tasks = useSyncExternalStore<ReadonlyMap<string, TaskEvent>>(
		subscribe,
		getAllTasksSnapshot,
		getServerTasksSnapshot,
	);
	const hasActiveTasks = useSyncExternalStore(subscribe, hasActiveTasksSnapshot, () => false);
	return {
		tasks,
		getTask: getTaskSnapshot,
		getLog: getTaskLogSnapshot,
		hasActiveTasks,
	};
}
