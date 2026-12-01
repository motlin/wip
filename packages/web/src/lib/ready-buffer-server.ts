import type {GitHubActionsGate} from "@wip/shared";
import {log} from "@wip/shared/services/logger-pino.js";
import {openPrRefusal} from "@wip/shared/ready-to-land.js";
import
{
	bufferRepoFromChildren,
	createReadyBuffer,
	readyBufferEnabled,
	testStep,
	type AdvanceOutcome,
	type BufferCandidate,
	type BufferRepo,
} from "./ready-buffer.js";
import type {OnHoldSignal} from "./ready-buffer-events.js";
import
{
	createBackgroundPusher,
	publishAfterAdvance,
	type BackgroundPusher,
	type PushRequest,
} from "./background-push.js";
import {markLocalTestSkipped} from "./local-test-skipped.js";
import {workQueue} from "./shared-work-queue.js";
import {currentReadyBuffer, setReadyBuffer} from "./ready-buffer-instance.js";

/**
 * Production wiring for the ready buffer (lean plan 4.6): the snapshot reads each project's
 * cached children, the advance job runs steps 1-3 (baseline, replay, test, or the patch-id fast
 * path's push and PR when the repo trusts a pre-replay green), a replay conflict gets
 * one silent `/git:conflicts` agent, a test failure one `/build:fix` agent that must commit a
 * separate fixup (recorded as "auto-fixed" until accepted), and the signals
 * (upstreamMoved, landed, task completion, On hold, children refresh, safety tick) trigger pulls.
 * A ready item in a repo explicitly set to land by pull request is force-pushed with lease through
 * the one GitHub Actions gate (plan step 34); a held push is deferred and retried on the children
 * and tick signals.
 */

const SAFETY_TICK_MS = 45_000;
/** How often the power source is read, so background work pauses soon after unplugging. */
const POWER_CHECK_MS = 30_000;
const CHECKED_OUT_TTL_MS = 60_000;

const checkedOutCache = new Map<
	string,
	{
		at: number;
		branches: string[];
	}
>();

/** Worktree branches, cached briefly: every pull reads them, and the advance job re-checks live. */
async function checkedOut(dir: string): Promise<string[]>
{
	const hit = checkedOutCache.get(dir);
	if (hit && Date.now() - hit.at < CHECKED_OUT_TTL_MS) return hit.branches;
	const {checkedOutBranches} = await import("@wip/shared");
	const branches = [...(await checkedOutBranches(dir))];
	checkedOutCache.set(
		dir,
		{
			at: Date.now(),
			branches,
		},
	);
	return branches;
}

async function snapshot(): Promise<BufferRepo[]>
{
	const
	{
		draftPrVerification,
		getCachedMergeStatuses,
		getCachedUpstreamSha,
		getGitHubIdentity,
		getLastKnownChildren,
		getPriorityOverride,
		isOnHold,
		landingMode,
		loadInventory,
		prRepository,
		pushesInBackground,
		readDraftPrRepoFacts,
		sharedRepoOwners,
		trustsPatchIdGreen,
	} = await import("@wip/shared");
	const {listProjects} = await import("./server-fns.js");
	const identity = await getGitHubIdentity();
	const registry = new Map(loadInventory().projects.map((r) => [r.dir, r]));
	const repos: BufferRepo[] = [];
	const projects = await listProjects();
	// Once per git repo: a project nested in another listed project's repo is never advanced here.
	const owners = sharedRepoOwners(projects);
	for (const p of projects)
	{
		const repoOwner = owners.get(p.name);
		if (repoOwner !== undefined)
		{
			repos.push(
				bufferRepoFromChildren(
					p,
					[],
					{
						identity,
						checkedOutBranches: [],
						onHold: () => false,
						override: () => undefined,
						repoOwner,
					},
				),
			);
			continue;
		}
		// Last known, not just current: an action like Open PR invalidates the cache, and until the
		// refresh lands the repo still has its rows rather than none.
		const children = getLastKnownChildren(p.name);
		if (!children) continue;
		const record = registry.get(p.dir);
		const priority = record?.priority;
		const needsBranches = children.some((c) => c.kind === undefined && c.branch !== undefined);
		// Only a repo that opted in (and lands by pull request explicitly) asks GitHub about its PR target.
		const facts =
			record?.verify === "draft-pr" && pushesInBackground(record)
				? // Sequential on purpose: cached per repo, asked only for opted-in repos
					// eslint-disable-next-line no-await-in-loop
					await readDraftPrRepoFacts(p.dir, p.upstreamRef, prRepository(p), p.upstreamRemote !== "origin")
				: null;
		const verification = draftPrVerification(record, facts);
		// Durable merge status for the current upstream tip: a children cache written before the
		// merge-tree check on a new tip (or before a restart) still shows the old behind counts.
		const upstreamSha = getCachedUpstreamSha(p.name);
		const mergeStatuses = new Map(
			(upstreamSha ? getCachedMergeStatuses(p.name, upstreamSha) : []).map((ms) => [ms.sha, ms]),
		);
		repos.push(
			bufferRepoFromChildren(
				p,
				children,
				{
					identity,
					...(priority === undefined
						? {}
						:
							{
								priority,
							}),
					// Sequential on purpose: one cheap git call per project, cached
					// eslint-disable-next-line no-await-in-loop
					checkedOutBranches: needsBranches && !p.dirty ? await checkedOut(p.dir) : [],
					onHold: (child) =>
						isOnHold(
							p.name,
							{
								sha: child.sha,
								patchId: child.patchId,
							},
						),
					override: (patchId) =>
						getPriorityOverride(
							p.name,
							{
								kind: "commit",
								key: patchId,
							},
						),
					trustPatchIdGreen: record !== undefined && trustsPatchIdGreen(record),
					...(record === undefined
						? {}
						:
							{
								landing: landingMode(record),
							}),
					backgroundPush: pushesInBackground(record),
					verifyByDraftPr: verification?.active === true,
					...(verification?.active === false
						?
							{
								verifyNotice: verification.reason,
							}
						: {}),
					mergeStatus: (sha) => mergeStatuses.get(sha),
				},
			),
		);
	}
	return repos;
}

/** Whether a user action preempted the job; a call, so it is re-read after each await. */
function preempted(signal: AbortSignal): boolean
{
	return signal.aborted;
}

/** Steps 1-3 of 4.6 for one candidate. Never checks out, adds no worktrees or branches. */
export async function advance(
	repo: BufferRepo,
	candidate: BufferCandidate,
	signal: AbortSignal,
	onReplayed: (sha: string) => void,
): Promise<AdvanceOutcome>
{
	const fs = await import("node:fs");
	const path = await import("node:path");
	const
	{
		checkedOutBranches,
		DEFAULT_GIT_TEST,
		getAutoFixes,
		getBackgroundTestWorkers,
		getMiseEnv,
		getTestLogDir,
		gitTestResults,
		gitTestRun,
		parseFailedTests,
		replayBranchOnto,
	} = await import("@wip/shared");
	const {tracedExeca} = await import("@wip/shared/services/traced-execa.js");
	const {listProjects} = await import("./server-fns.js");
	const p = (await listProjects()).find((proj) => proj.name === repo.name);
	if (!p || p.dirty) return "skipped";
	const upstream = (
		await tracedExeca(
			"git",
			["-C", p.dir, "rev-parse", p.upstreamRef],
			{
				reject: false,
			},
		)
	).stdout.trim();
	if (upstream === "") return "skipped";
	const logDir = getTestLogDir(p.name);
	// Background work: low priority and capped test workers, unlike a user-initiated test.
	const background =
	{
		workers: getBackgroundTestWorkers(),
	};
	// The project's mise tools and [env], as every user-initiated test run gets them.
	const env = await getMiseEnv(p.dir);

	const failedTests = async (s: string): Promise<ReadonlySet<string> | null> =>
	{
		try
		{
			return parseFailedTests(await fs.promises.readFile(path.join(logDir, `${s}.log`), "utf8"));
		}
		catch
		{
			return null;
		}
	};

	// 1. A red baseline (unknown is run first) stops this item until upstream moves when the
	// upstream is own; the next children refresh reports it as upstream red. A foreign red baseline
	// whose log names its failing tests becomes the bar instead (step 35): no new failures.
	let baselineFailures: ReadonlySet<string> | undefined;
	// Draft-PR verification never tests locally, the baseline included: upstream's own checks report it.
	if (p.hasTestConfigured && repo.verifyByDraftPr !== true)
	{
		const baseline = (await gitTestResults(p.dir, DEFAULT_GIT_TEST, [upstream])).get(upstream);
		const red =
			baseline === "bad" ||
			(baseline !== "good" &&
				(
					await gitTestRun(
						p.dir,
						upstream,
						{
							logDir,
							background,
							env,
							signal,
						},
					)
				).exitCode !== 0);
		// A preempted run was killed, not failed; the job reruns after the user's action.
		if (signal.aborted) return "skipped";
		if (red)
		{
			if (repo.ownership === "own") return "skipped";
			// A cached bad with no log left: rerun once so the log names the failures.
			if (!fs.existsSync(path.join(logDir, `${upstream}.log`)))
			{
				await gitTestRun(
					p.dir,
					upstream,
					{
						logDir,
						retest: true,
						background,
						env,
						signal,
					},
				);
			}
			const failures = await failedTests(upstream);
			if (failures === null) return "skipped";
			baselineFailures = failures;
		}
	}
	if (signal.aborted) return "skipped";

	// 2. Replay onto upstream unless it already sits on it. A rerun after a preemption starts from
	// the tip its earlier run replayed the branch to, which the branch now points at.
	let sha = candidate.replayedSha ?? candidate.sha;
	const onUpstream =
		(
			await tracedExeca(
				"git",
				["-C", p.dir, "merge-base", "--is-ancestor", upstream, sha],
				{
					reject: false,
				},
			)
		).exitCode === 0;
	if (!onUpstream)
	{
		if (candidate.branch === undefined) return "skipped";
		if ((await checkedOutBranches(p.dir)).has(candidate.branch)) return "skipped";
		const replayed = await replayBranchOnto(p.dir, candidate.branch, sha, upstream);
		if (replayed === null)
		{
			// The branch no longer points at the snapshot's sha (Open PR rebased it meanwhile): the
			// snapshot was stale, not the replay in conflict.
			const tip = await tracedExeca(
				"git",
				["-C", p.dir, "rev-parse", "--verify", `refs/heads/${candidate.branch}`],
				{
					reject: false,
				},
			);
			return tip.stdout.trim() === sha ? "rebase_conflicts" : "moved";
		}
		// The replay dropped every commit (its patch already landed upstream) and left the branch at
		// the upstream tip: nothing to test or publish, and the snapshot's sha is now stale.
		if (replayed === upstream) return "moved";
		sha = replayed;
		onReplayed(sha);
	}

	// 3. The exit code of `git test run` decides, unless the patch-id fast path publishes instead.
	// An unaccepted AI fixup (the retest of a fresh fix, or any recorded auto-fix) is never pushed.
	const {branch} = candidate;
	const autoFixed = candidate.autoFixed === true || getAutoFixes(p.name).has(candidate.id);
	const pushRequest = (s: string): PushRequest | null =>
		branch === undefined
			? null
			:
				{
					project: p.name,
					dir: p.dir,
					repository: p.remote,
					branch,
					sha: s,
				};
	const outcome = await testStep(
		{
			trustPatchIdGreen: repo.trustPatchIdGreen === true,
			verifyByDraftPr: repo.verifyByDraftPr === true,
			hasTestConfigured: p.hasTestConfigured,
			preReplaySha: candidate.sha,
			sha,
			replayed: sha !== candidate.sha,
			...(baselineFailures === undefined
				? {}
				:
					{
						baselineFailures,
					}),
			autoFixed,
		},
		{
			results: async (s) => (await gitTestResults(p.dir, DEFAULT_GIT_TEST, [s])).get(s) ?? "unknown",
			run: async (s) =>
				(
					await gitTestRun(
						p.dir,
						s,
						{
							logDir,
							background,
							env,
							signal,
						},
					)
				).exitCode,
			publish: async (s) =>
			{
				const request = pushRequest(s);
				if (request === null || !(await publishForChecks(p, request, candidate.sha))) return false;
				markLocalTestSkipped(p.name, s, repo.verifyByDraftPr === true ? "draft-pr" : "green-before-replay");
				return true;
			},
			failedTests,
		},
	);

	// The test may have been killed by a preemption since the earlier check; the job reruns.
	if (preempted(signal)) return "skipped";

	// 4. Step 34: a ready item in a repo explicitly set to land by pull request is force-pushed with
	// lease through the gate; an unconfigured repo is rebased and tested but never pushed unasked.
	const request = pushRequest(sha);
	if (request !== null)
	{
		const pushed = await publishAfterAdvance(
			{
				backgroundPush: repo.backgroundPush,
				outcome,
				request,
				autoFixed,
			},
			backgroundPusher(),
		);
		if (pushed !== null)
			log.general.info(
				{
					project: p.name,
					branch,
					sha,
					push: pushed,
				},
				"Ready-buffer push",
			);
	}
	return outcome;
}

let gate: GitHubActionsGate | null = null;
let pusher: BackgroundPusher | null = null;

/** The one pusher, and so the one GitHub Actions gate, for every background push in this process. */
function backgroundPusher(): BackgroundPusher
{
	pusher ??= createBackgroundPusher(
		{
			gate:
			{
				// Created on first use, so the node-only checks source loads lazily.
				check: async (repository) =>
				{
					const {GitHubActionsGate: Gate, githubChecksSource} = await import("@wip/shared");
					gate ??= new Gate(githubChecksSource);
					return gate.check(repository);
				},
				recordPush: (push) =>
				{
					gate?.recordPush(push);
				},
			},
			git: async (args) =>
			{
				const {tracedExeca} = await import("@wip/shared/services/traced-execa.js");
				const result = await tracedExeca(
					"git",
					[...args],
					{
						reject: false,
					},
				);
				return {
					exitCode: result.exitCode,
					stdout: result.stdout,
					stderr: result.stderr,
				};
			},
		},
	);
	return pusher;
}

/**
 * The fast path's and draft-PR verification's publish: force-push the branch with lease to origin
 * (where PR heads live; never main) through the gate, without deferring a held push (the fast path
 * then runs the local test; draft-PR verification retries later), and open a draft PR in the
 * project's PR target (prRepository) when the commit had none; an existing PR, one per branch,
 * updates with the push across rebases.
 */
async function publishForChecks(
	p:
	{
		name: string;
		dir: string;
		remote: string;
		originRemote: string;
		upstreamRemote: string;
		upstreamBranch: string;
	},
	request: PushRequest,
	preReplaySha: string,
): Promise<boolean>
{
	const {createPullRequest, getCachedChildren, invalidatePrCache, prRepository} = await import("@wip/shared");
	const {branch} = request;
	if (openPrRefusal(branch, p.upstreamBranch) !== null) return false;
	const push = await backgroundPusher().push(
		request,
		{
			defer: false,
		},
	);
	if (push.status === "held" || push.status === "failed")
	{
		log.general.warn(
			{
				project: p.name,
				branch,
				push,
			},
			"Ready-buffer fast-path push not done",
		);
		return false;
	}
	invalidatePrCache(p.name);
	const child = getCachedChildren(p.name)?.find((c) => c.sha === preReplaySha);
	if (child?.prNumber !== undefined) return true;
	const target = prRepository(p);
	const [owner, name] = target.split("/");
	const [originOwner] = p.originRemote.split("/");
	if (!owner || !name) return false;
	const created = await createPullRequest(
		{
			owner,
			name,
			baseRefName: p.upstreamBranch,
			headRefName: p.originRemote !== target && originOwner ? `${originOwner}:${branch}` : branch,
			title: child?.subject ?? branch,
			body: "",
			draft: true,
		},
	);
	// The branch's PR exists but the children cache hadn't seen it yet: the push already updated it.
	if (!created.ok && /already exists/i.test(created.message)) return true;
	if (!created.ok)
		log.general.warn(
			{
				project: p.name,
				branch,
				message: created.message,
			},
			"Ready-buffer fast-path PR failed",
		);
	return created.ok;
}

/** The candidate's project as the AI rungs see it; null when it is gone or has local changes. */
async function rungProject(repo: BufferRepo)
{
	const {listProjects} = await import("./server-fns.js");
	const p = (await listProjects()).find((proj) => proj.name === repo.name);
	if (!p || p.dirty) return null;
	return {
		name: p.name,
		path: p.dir,
		upstreamRemote: p.upstreamRemote,
		upstreamBranch: p.upstreamBranch,
		dirty: p.dirty,
		detached: false,
		rebaseInProgress: false,
		offline: false,
	};
}

async function branchTip(dir: string, branch: string): Promise<string | null>
{
	const {tracedExeca} = await import("@wip/shared/services/traced-execa.js");
	const tip = await tracedExeca(
		"git",
		["-C", dir, "rev-parse", branch],
		{
			reject: false,
		},
	);
	return tip.exitCode === 0 ? tip.stdout.trim() : null;
}

/**
 * Step 30: resolve a replay conflict silently with one `/git:conflicts` agent in a throwaway
 * worktree (no focus); the resolved branch tip re-enters the advance at the test.
 */
async function resolveConflicts(
	repo: BufferRepo,
	candidate: BufferCandidate,
	signal: AbortSignal,
): Promise<string | null>
{
	if (candidate.branch === undefined) return null;
	const {aiRungDeps, resolveBranchConflict} = await import("./herdr/ai-rungs.js");
	const project = await rungProject(repo);
	if (!project) return null;
	if ((await resolveBranchConflict(project, candidate.branch, aiRungDeps(), signal)) === "stuck") return null;
	return branchTip(project.path, candidate.branch);
}

/**
 * Step 31: fix the failing test with one `/build:fix` agent that must commit a separate fixup on
 * top of the failing tip. The failing run's log is the one wip's own `git test run` just wrote,
 * so the repeated-failure signature is populated. The fixup is recorded as "auto-fixed: <failure>"
 * by the failing commit's patch-id; the advance then retests the fixup.
 */
async function fixTest(repo: BufferRepo, candidate: BufferCandidate, signal: AbortSignal): Promise<string | null>
{
	if (candidate.branch === undefined) return null;
	const fs = await import("node:fs");
	const path = await import("node:path");
	const {failureSummary, getCommitFacts, getTestLogDir, setAutoFix} = await import("@wip/shared");
	const {aiRungDeps, fixTestAsFixup} = await import("./herdr/ai-rungs.js");
	const project = await rungProject(repo);
	if (!project) return null;
	const failing = await branchTip(project.path, candidate.branch);
	if (failing === null) return null;
	const logPath = path.join(getTestLogDir(project.name), `${failing}.log`);
	const fixup = await fixTestAsFixup(project, candidate.branch, failing, logPath, aiRungDeps(), signal);
	if (fixup === null) return null;
	let failureLog = "";
	try
	{
		failureLog = fs.readFileSync(logPath, "utf8");
	}
	catch
	{
		// No log: the marker falls back to a generic failure label.
	}
	const patchId = (await getCommitFacts(project.path, project.name, [failing])).get(failing)?.patchId ?? candidate.id;
	setAutoFix(
		project.name,
		patchId,
		{
			branch: candidate.branch,
			fixupSha: fixup,
			failure: failureSummary(failureLog),
		},
	);
	return fixup;
}

function warnOnFailure(promise: Promise<void>, signal: string): void
{
	promise.catch((error: unknown) =>
	{
		log.general.error(
			{
				error,
				signal,
			},
			"Ready-buffer pull failed",
		);
	});
}

/**
 * Reads the power source now and every POWER_CHECK_MS: on battery the shared queue holds
 * pause-on-battery jobs and the buffer starts none; back on AC both resume, and a pull republishes
 * the Ready to land state either way.
 */
async function startPowerWatch(buffer: () => ReturnType<typeof currentReadyBuffer>)
{
	const {readPowerSource} = await import("@wip/shared");
	const {tracedExeca} = await import("@wip/shared/services/traced-execa.js");
	const {createPowerWatch} = await import("./power-watch.js");
	const watch = createPowerWatch(
		{
			read: async () =>
				readPowerSource(
					{
						platform: process.platform,
						pmset: async () => (await tracedExeca("pmset", ["-g", "batt"])).stdout,
					},
				),
			onChange: (onBattery) =>
			{
				log.general.info(
					{
						onBattery,
					},
					onBattery ? "On battery: background work paused" : "On AC: background work resumed",
				);
				workQueue.setOnBattery(onBattery);
				const current = buffer();
				if (current) warnOnFailure(current.pull(), "power");
			},
		},
	);
	const check = (): void =>
	{
		watch.check().catch((error: unknown) =>
		{
			log.general.warn(
				{
					error,
				},
				"Power source check failed",
			);
		});
	};
	await watch.check().catch(() => undefined);
	setInterval(check, POWER_CHECK_MS).unref();
	return watch;
}

/**
 * Once-only: create the controller and subscribe it to every pull signal. Skipped when
 * WIP_READY_BUFFER turns it off, or when another wip process already runs it (a process lock
 * under the shared cache dir), so two servers never replay and test the same repos.
 */
export async function startReadyBuffer(
	enqueueProjectRefresh: (
		project: string,
		options:
		{
			force: boolean;
		},
	) => void,
): Promise<void>
{
	if (currentReadyBuffer()) return;
	if (!readyBufferEnabled(process.env))
	{
		log.general.info("Ready buffer disabled by WIP_READY_BUFFER");
		return;
	}
	const {acquireProcessLock, getReadyBufferCapacity, getReadyBufferSize, loadWorkItems} = await import("@wip/shared");
	const firstSeenOf = (project: string, id: string): string | undefined =>
		loadWorkItems(project).find((item) => item.patchId === id)?.firstSeen;
	// Loaded before the lock and before the buffer is set: a failed import must leave neither held,
	// or the bootstrap's next attempt finds this process's own lock, or a buffer with no listeners.
	const {untrustedAgentFolders} = await import("./herdr/claude-trust.js");
	const {readyBufferEmitter} = await import("./ready-buffer-events.js");
	const {emitter: mergeEmitter} = await import("./merge-queue.js");
	const {emitter: taskEmitter} = await import("./task-queue.js");
	const {childrenEmitter} = await import("./children-events.js");
	const releaseLock = acquireProcessLock("ready-buffer");
	if (releaseLock === null)
	{
		log.general.warn("Ready buffer already running in another wip process; not starting it here");
		return;
	}
	const power = await startPowerWatch(() => currentReadyBuffer()).catch((error: unknown) =>
	{
		releaseLock();
		throw error;
	});
	const started = createReadyBuffer(
		{
			onBattery: () => power.onBattery(),
			untrustedAgentFolders,
			warn: (error, item) =>
			{
				log.general.error(
					{
						error,
						item,
					},
					"Ready-buffer item failed",
				);
			},
			queue: workQueue,
			snapshot,
			// Read per pull so a config change takes effect without a restart.
			target: () => getReadyBufferSize(),
			capacity: () => getReadyBufferCapacity(),
			advance: async (repo, candidate, signal, onReplayed) =>
			{
				const outcome = await advance(repo, candidate, signal, onReplayed);
				log.general.info(
					{
						project: repo.name,
						sha: candidate.sha,
						outcome,
					},
					"Ready-buffer advance",
				);
				// The replay and test changed what the cards show.
				enqueueProjectRefresh(
					repo.name,
					{
						force: true,
					},
				);
				return outcome;
			},
			resolveConflicts: async (repo, candidate, signal) =>
			{
				const resolved = await resolveConflicts(repo, candidate, signal);
				log.general.info(
					{
						project: repo.name,
						sha: candidate.sha,
						resolved,
					},
					"Ready-buffer conflict resolution",
				);
				enqueueProjectRefresh(
					repo.name,
					{
						force: true,
					},
				);
				return resolved;
			},
			fixTest: async (repo, candidate, signal) =>
			{
				const fixup = await fixTest(repo, candidate, signal);
				log.general.info(
					{
						project: repo.name,
						sha: candidate.sha,
						fixup,
					},
					"Ready-buffer test fix",
				);
				enqueueProjectRefresh(
					repo.name,
					{
						force: true,
					},
				);
				return fixup;
			},
			firstSeen: (project, id) => firstSeenOf(project, id),
			nameBranch: async (repo, candidate) =>
			{
				const {createBranchForChild, getCachedChildren, suggestBranchNames} = await import("@wip/shared");
				const {listProjects} = await import("./server-fns.js");
				const p = (await listProjects()).find((proj) => proj.name === repo.name);
				const child = getCachedChildren(repo.name)?.find((c) => c.sha === candidate.sha);
				if (!p || !child) return null;
				// suggestBranchNames caches the name and honors the failed-naming cooldown.
				const names = await suggestBranchNames([
					{
						sha: candidate.sha,
						project: p.name,
						subject: child.subject,
						dir: p.dir,
					},
				]);
				if (!names.has(`${p.name}:${candidate.sha}`)) return null;
				// A local ref only: the advance replays and pushes it. A taken name picks the next one.
				const branch = await createBranchForChild(
					p.dir,
					{
						sha: candidate.sha,
						shortSha: child.shortSha,
						subject: child.subject,
					},
					p.name,
				).catch((error: unknown) =>
				{
					log.general.warn(
						{
							project: repo.name,
							sha: candidate.sha,
							err: error,
						},
						"Ready-buffer branch not created",
					);
					return null;
				});
				log.general.info(
					{
						project: repo.name,
						sha: candidate.sha,
						branch,
					},
					"Ready-buffer branch created",
				);
				// The card shows the branch on the next refresh.
				enqueueProjectRefresh(
					repo.name,
					{
						force: false,
					},
				);
				return branch;
			},
		},
	);
	setReadyBuffer(started);

	// The landing columns read this over the SSE stream.
	started.onStateChange((state) =>
	{
		readyBufferEmitter.emit("state", state);
	});

	mergeEmitter.on("upstreamMoved", (event: {project: string}) =>
	{
		warnOnFailure(started.upstreamMoved(event.project), "upstreamMoved");
	});
	mergeEmitter.on("landed", (event: {project: string}) =>
	{
		warnOnFailure(started.landed(event.project), "landed");
	});
	taskEmitter.on("task", (event: {type: string; status: string}) =>
	{
		if (event.type !== "status" || event.status === "queued" || event.status === "running") return;
		warnOnFailure(started.pull(), "task");
	});
	readyBufferEmitter.on("onHold", (event: OnHoldSignal) =>
	{
		warnOnFailure(started.onHold(event.project), "onHold");
	});
	childrenEmitter.on("children", () =>
	{
		warnOnFailure(started.pull(), "children");
		warnOnFailure(backgroundPusher().flush(), "push-flush");
	});
	setInterval(() =>
	{
		warnOnFailure(started.pull(), "tick");
		warnOnFailure(backgroundPusher().flush(), "push-flush");
	}, SAFETY_TICK_MS).unref();
	warnOnFailure(started.pull(), "start");
}
