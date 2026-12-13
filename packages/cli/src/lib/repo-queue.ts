import {execa} from "execa";

import
{
	createMachineBuildLock,
	createRepoResourceLock,
	createSystemProbe,
	createWorkQueue,
	type CostClass,
	type WorkQueue,
} from "@wip/shared";
import {log} from "@wip/shared/services/logger-pino.js";

/**
 * Process-wide queue for CLI commands that run git/test subprocesses. Same cost-class caps and
 * `repo:<project>` exclusion as the web server's queue, plus the on-disk repo lock so the CLI and
 * a running server never work on one repo at the same time.
 */
let queue: WorkQueue | undefined;

function getQueue(): WorkQueue
{
	queue ??= createWorkQueue(
		{
			globalConcurrency: 2,
			probe: createSystemProbe(),
			resourceLock: createRepoResourceLock(),
			buildLock: createMachineBuildLock(),
		},
	);
	return queue;
}

/**
 * Replace the queue runInRepoQueue uses; `undefined` goes back to the default one on the next call.
 * Tests pass a queue without the system probe and the on-disk locks, so a loaded machine can't delay them.
 */
export function setRepoQueue(next: WorkQueue | undefined): void
{
	queue = next;
}

let nextKey = 1;

/** Run `fn` as a queued job holding the repo's lock; resolves with its result and rethrows its error. */
export async function runInRepoQueue<T>(
	project: string,
	kind: string,
	costClass: CostClass,
	fn: () => Promise<T>,
): Promise<T>
{
	let finish!:
	{
		resolve: (value: T) => void;
		reject: (reason: unknown) => void;
	};
	const outcome = new Promise<T>((resolve, reject) =>
	{
		finish =
		{
			resolve,
			reject,
		};
	});
	getQueue().enqueue(
		{
			coalesceKey: `cli:${kind}:${project}:${nextKey++}`,
			resources: [`repo:${project}`],
			kind,
			project,
			costClass,
			priority: "foreground",
			run: async () =>
			{
				try
				{
					finish.resolve(await fn());
				}
				catch (error)
				{
					finish.reject(error);
				}
			},
		},
	);
	return outcome;
}

/**
 * Run `git -C <dir> <args>` as a queued job holding the repo's lock, never rejecting on a nonzero
 * exit, and log the command with its duration.
 */
export async function runQueuedGit(
	project:
	{
		name: string;
		dir: string;
	},
	kind: string,
	costClass: CostClass,
	args: string[],
	env?: NodeJS.ProcessEnv,
): Promise<
{
	exitCode?: number;
	stdout: string;
	stderr: string;
}>
{
	const gitArgs = ["-C", project.dir, ...args];
	const start = performance.now();
	const result = await runInRepoQueue(project.name, kind, costClass, async () =>
		execa(
			"git",
			gitArgs,
			{
				reject: false,
				...(env
					?
						{
							env,
						}
					: {}),
			},
		),
	);
	const duration = Math.round(performance.now() - start);
	log.subprocess.debug(
		{
			cmd: "git",
			args: gitArgs,
			duration,
		},
		`git ${gitArgs.join(" ")} (${duration}ms)`,
	);
	return result;
}
