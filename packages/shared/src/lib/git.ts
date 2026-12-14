import * as fs from "node:fs";
import * as path from "node:path";

import {log} from "../services/logger-pino.js";
import {tracedExeca} from "../services/traced-execa.js";
import {nameBranch} from "./branch-namer.js";
import {getBranchName, setBranchName, getCachedUpstreamSha, cacheUpstreamSha} from "./db.js";
import {mapWithConcurrency} from "./concurrency.js";
import {getCacheDir, getConfigValue} from "./config.js";
import {git, parseRemoteUrl} from "./git-exec.js";
import {getGitTestStatuses} from "./git-test-cli.js";
import {getMiseEnv} from "./mise-env.js";
import {inventoryExists, loadInventory, type Inventory} from "./inventory.js";
import {gitTopLevelOf} from "./git-repo-owner.js";
import {getCanonicalRepo, type PrStatuses} from "./github-pr-status.js";
import {testWorktreeOf} from "./registry-review.js";
import {type CheckStatus, type ChildCommit, type ProjectInfo, type RemoteOnly, type ReviewStatus} from "./schemas.js";

export {getMiseEnv};

const SKIPPABLE_PATTERNS = ["[skip]", "[pass]", "[stop]", "[fail]"];

// Cap for repo-independent git fan-outs (project discovery).
const DISCOVERY_CONCURRENCY = 8;

function parseEnvrc(dir: string):
{
	upstreamRemote: string;
	upstreamBranch: string;
}
{
	const envrcPath = path.join(dir, ".envrc");
	let upstreamRemote = "upstream";
	let upstreamBranch = "main";

	if (fs.existsSync(envrcPath))
	{
		const content = fs.readFileSync(envrcPath, "utf-8");
		const remoteMatch = content.match(/^export UPSTREAM_REMOTE=(\S+)/m);
		const branchMatch = content.match(/^export UPSTREAM_BRANCH=(\S+)/m);
		if (remoteMatch?.[1]) upstreamRemote = remoteMatch[1];
		if (branchMatch?.[1]) upstreamBranch = branchMatch[1];
	}

	return {
		upstreamRemote,
		upstreamBranch,
	};
}

export function isSkippable(message: string): boolean
{
	return SKIPPABLE_PATTERNS.some((pattern) => message.includes(pattern));
}

export async function getPatchId(dir: string, sha: string): Promise<string>
{
	const formatPatch = await tracedExeca(
		"git",
		["-C", dir, "diff-tree", "-p", sha],
		{
			reject: false,
		},
	);
	if (formatPatch.exitCode !== 0 || !formatPatch.stdout) return "";
	const patchId = await tracedExeca(
		"git",
		["-C", dir, "patch-id", "--stable"],
		{
			input: formatPatch.stdout,
			reject: false,
		},
	);
	if (patchId.exitCode !== 0 || !patchId.stdout) return "";
	return patchId.stdout.trim().split(/\s+/)[0] ?? "";
}

/**
 * For a branchless commit, check if any remote branch tip has the same patch content.
 * Returns the remote branch name if found, undefined otherwise.
 */
async function findRemoteBranchByPatchId(
	dir: string,
	sha: string,
	remoteBranchRefs: Map<string, string>,
): Promise<string | undefined>
{
	const commitPatchId = await getPatchId(dir, sha);
	if (!commitPatchId) return undefined;

	// Check remote branch tips in parallel (limited to avoid overwhelming git)
	const entries = Array.from(remoteBranchRefs.entries());
	const BATCH_SIZE = 10;
	for (let i = 0; i < entries.length; i += BATCH_SIZE)
	{
		const batch = entries.slice(i, i + BATCH_SIZE);
		// Sequential batches by design: stops at the first matching batch and bounds git fan-out.
		// eslint-disable-next-line no-await-in-loop
		const results = await Promise.all(
			batch.map(async ([branchName, refName]) =>
			{
				const remoteSha = await git(dir, "rev-parse", refName);
				if (!remoteSha) return null;
				const remotePatchId = await getPatchId(dir, remoteSha);
				if (remotePatchId === commitPatchId) return branchName;
				return null;
			}),
		);
		const match = results.find((r) => r !== null);
		if (match) return match;
	}
	return undefined;
}

export async function isDirty(dir: string): Promise<boolean>
{
	const diffResult = await tracedExeca(
		"git",
		["-C", dir, "diff", "--quiet", "HEAD"],
		{
			reject: false,
		},
	);
	if (diffResult.exitCode !== 0) return true;

	const untracked = await git(dir, "ls-files", "--others", "--exclude-standard");
	return untracked.length > 0;
}

export async function isDetachedHead(dir: string): Promise<boolean>
{
	const result = await tracedExeca(
		"git",
		["-C", dir, "symbolic-ref", "-q", "HEAD"],
		{
			reject: false,
		},
	);
	return result.exitCode !== 0;
}

export async function hasUpstreamRef(dir: string, ref: string): Promise<boolean>
{
	const result = await tracedExeca(
		"git",
		["-C", dir, "rev-parse", "--verify", ref],
		{
			reject: false,
		},
	);
	return result.exitCode === 0;
}

export async function hasTestConfigured(dir: string): Promise<boolean>
{
	const result = await tracedExeca(
		"git",
		["-C", dir, "config", "--get-regexp", "^test\\."],
		{
			reject: false,
		},
	);
	return result.exitCode === 0;
}

export async function getChildren(dir: string, upstreamRef: string): Promise<string[]>
{
	const output = await git(dir, "children", upstreamRef);
	if (!output) return [];
	return output.split("\n").filter(Boolean);
}

/**
 * The tip of every local branch (main and master aside) that doesn't contain `upstreamRef`: upstream
 * moved past it, so `git children` of the upstream tip no longer lists it, yet its merge status
 * (behind count, clean rebase) marks it Needs Rebase.
 */
export async function getBehindBranchTips(
	dir: string,
	upstreamRef: string,
): Promise<
	Array<
	{
		sha: string;
		branch: string;
	}>
>
{
	const output = await git(
		dir,
		"for-each-ref",
		"--format=%(objectname) %(refname:short)",
		`--no-contains=${upstreamRef}`,
		"refs/heads/",
	);
	return output
		.split("\n")
		.map((line) => line.split(" "))
		.flatMap(([sha, branch]) =>
			sha && branch && !/^(main|master)$/.test(branch)
				? [
						{
							sha,
							branch,
						},
					]
				: [],
		);
}

export async function getNeedsRebaseBranches(
	dir: string,
	upstreamRef: string,
	prStatuses?: PrStatuses,
	remoteBranches?: Set<string>,
	remoteBranchRefs?: Map<string, string>,
	mergeStatusMap?: Map<
		string,
		{
			commitsAhead: number;
			commitsBehind: number;
			rebaseable: boolean | null;
		}
	>,
): Promise<ChildCommit[]>
{
	// --no-contains does a full ancestry check, not just direct-parent matching.
	// Without this, multi-commit branches whose tip's parent is an intermediate
	// commit (not the upstream ref itself) would be incorrectly flagged.
	const noContainsOutput = await git(
		dir,
		"for-each-ref",
		"--format=%(refname:short)",
		`--no-contains=${upstreamRef}`,
		"refs/heads/",
	);
	if (!noContainsOutput) return [];

	const nonMainBranches = noContainsOutput
		.split("\n")
		.filter(Boolean)
		.filter((b) => !b.match(/^(main|master)$/));
	if (nonMainBranches.length === 0) return [];

	const needsRebase: ChildCommit[] = [];
	const format = "%H%x00%h%x00%s%x00%B%x00%ai%x00%P";

	for (const branch of nonMainBranches)
	{
		// Sequential by design: bounds concurrent git subprocesses across many branches.
		// eslint-disable-next-line no-await-in-loop
		const logResult = await tracedExeca(
			"git",
			["-C", dir, "log", "-1", `--format=${format}`, `refs/heads/${branch}`],
			{
				reject: false,
			},
		);

		if (logResult.exitCode !== 0) continue;

		const fields = logResult.stdout.trim().split("\0");
		if (fields.length < 6) continue;

		const sha = fields[0] ?? "";
		const shortSha = fields[1] ?? "";
		const subject = fields[2] ?? "";
		const fullMessage = fields[3] ?? "";
		const rawDate = fields[4] ?? "";
		const date = rawDate.trim().split(" ")[0] ?? "";
		const parentSha = firstParent(fields[5]);

		const pushedToRemote = remoteBranches ? remoteBranches.has(branch) : false;
		const reviewStatus = prStatuses ? (prStatuses.review.get(branch) ?? ("no_pr" as const)) : ("no_pr" as const);
		const checkStatus: CheckStatus = prStatuses ? (prStatuses.checks.get(branch) ?? "none") : "none";
		const prUrl = prStatuses ? prStatuses.urls.get(branch) : undefined;
		const prNumber = prStatuses ? prStatuses.prNumbers.get(branch) : undefined;
		const prHeadSha = prStatuses ? prStatuses.headShas.get(branch) : undefined;
		const failedChecks = prStatuses ? prStatuses.failedChecks.get(branch) : undefined;
		const externalCiBlockers = prStatuses ? prStatuses.externalCiBlockers.get(branch) : undefined;
		const behind = prStatuses ? prStatuses.behind.get(branch) : undefined;
		const mergeStateStatus = prStatuses ? prStatuses.mergeStateStatuses.get(branch) : undefined;
		const ms = mergeStatusMap?.get(sha);

		let localAhead: boolean | undefined;
		if (pushedToRemote && remoteBranchRefs)
		{
			const remoteRef = remoteBranchRefs.get(branch);
			if (remoteRef)
			{
				// eslint-disable-next-line no-await-in-loop -- sequential to bound concurrent git subprocesses
				const remoteSha = await git(dir, "rev-parse", remoteRef);
				localAhead = remoteSha !== "" && remoteSha !== sha;
			}
		}

		needsRebase.push(
			{
				sha,
				shortSha,
				parentSha,
				subject,
				date,
				branch,
				testStatus: "unknown",
				checkStatus,
				skippable: isSkippable(fullMessage),
				pushedToRemote,
				localAhead,
				needsRebase: true,
				reviewStatus,
				prUrl,
				prNumber,
				prHeadSha,
				failedChecks,
				externalCiBlockers,
				behind,
				commitsBehind: ms?.commitsBehind,
				commitsAhead: ms?.commitsAhead,
				rebaseable: ms?.rebaseable ?? undefined,
				mergeStateStatus,
			},
		);
	}

	if (needsRebase.length === 0) return needsRebase;
	const testStatuses = await getGitTestStatuses(
		dir,
		needsRebase.map((child) => child.sha),
	);
	for (const child of needsRebase) child.testStatus = testStatuses.get(child.sha) ?? "unknown";
	return needsRebase;
}

export interface RemoteBranchInfo
{
	remoteBranches: Set<string>;
	remoteBranchRefs: Map<string, string>;
	defaultBranch: string | undefined;
}

export function parseRemoteBranchOutput(output: string): RemoteBranchInfo
{
	const remoteBranches = new Set<string>();
	const remoteBranchRefs = new Map<string, string>();
	let defaultBranch: string | undefined;
	for (const line of output.split("\n"))
	{
		const trimmed = line.trim();
		if (!trimmed) continue;
		const arrowIdx = trimmed.indexOf(" -> ");
		if (arrowIdx >= 0)
		{
			const target = trimmed.slice(arrowIdx + 4);
			const slashIdx = target.indexOf("/");
			if (slashIdx >= 0) defaultBranch = target.slice(slashIdx + 1);
			continue;
		}
		const slashIdx = trimmed.indexOf("/");
		if (slashIdx >= 0)
		{
			const branchName = trimmed.slice(slashIdx + 1);
			remoteBranches.add(branchName);
			remoteBranchRefs.set(branchName, trimmed);
		}
	}
	return {
		remoteBranches,
		remoteBranchRefs,
		defaultBranch,
	};
}

export async function getRemoteBranchInfo(dir: string): Promise<RemoteBranchInfo>
{
	const output = await git(dir, "branch", "-r");
	return parseRemoteBranchOutput(output);
}

/**
 * Remove tracking refs for branches that no longer exist on the named remote.
 * Without this, `git branch -r` keeps reporting branches that were deleted on
 * GitHub — making `pushedToRemote` a lie and breaking downstream classification
 * and branch-URL construction. Silent on remotes that can't be contacted.
 */
export async function pruneRemote(dir: string, remote: string): Promise<void>
{
	await git(dir, "remote", "prune", remote);
}

export function parseBranch(decoration: string): string | undefined
{
	const refs = decoration
		.split(",")
		.map((r) => r.trim())
		.filter(Boolean);
	for (const ref of refs)
	{
		const branch = ref.replace(/^HEAD -> /, "");
		if (branch && branch !== "HEAD") return branch;
	}
	return undefined;
}

function parseContainingBranch(output: string, defaultBranch?: string): string | undefined
{
	const excludedBranches = new Set(["main", "master"]);
	if (defaultBranch) excludedBranches.add(defaultBranch);

	const branches = output
		.split("\n")
		.map((line) => line.trim())
		// "(HEAD detached at <sha>)" and "(no branch, rebasing <branch>)" name no branch.
		.filter((branch) => branch && !branch.startsWith("(") && !excludedBranches.has(branch));
	return branches.length === 1 ? branches[0] : undefined;
}

async function findContainingBranch(dir: string, sha: string, defaultBranch?: string): Promise<string | undefined>
{
	const output = await git(dir, "branch", "--format", "%(refname:short)", "--contains", sha);
	return parseContainingBranch(output, defaultBranch);
}

/**
 * Parse owner and repo name from a git remote URL.
 * Supports formats: git@host:owner/repo.git, https://host/owner/repo.git
 */
export async function getRepoOwnerAndName(dir: string): Promise<
{
	owner: string;
	name: string;
}>
{
	const remoteUrl = await git(dir, "remote", "get-url", "origin");
	const match = remoteUrl.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
	if (!match?.[1] || !match[2])
	{
		throw new Error(`Could not parse owner/repo from remote URL: ${remoteUrl}`);
	}
	return {
		owner: match[1],
		name: match[2],
	};
}

export async function fetchUpstreamRef(
	dir: string,
	upstreamRef: string,
	projectName: string,
): Promise<
{
	changed: boolean;
	from: string | null;
	sha: string;
}>
{
	const parts = upstreamRef.split("/");
	const remote = parts[0] ?? "";
	const branch = parts.slice(1).join("/");
	const env = await getMiseEnv(dir);

	await tracedExeca(
		"git",
		["-C", dir, "fetch", remote, branch],
		{
			reject: false,
			env,
		},
	);
	return recordUpstreamRef(dir, upstreamRef, projectName);
}

/**
 * Caches the upstream tip a fetch left in `upstreamRef` as the project's upstream sha, the tip merge
 * statuses are keyed by. `changed` when it differs from the cached one (`from`).
 */
export async function recordUpstreamRef(
	dir: string,
	upstreamRef: string,
	projectName: string,
): Promise<
{
	changed: boolean;
	from: string | null;
	sha: string;
}>
{
	const result = await git(dir, "rev-parse", upstreamRef);
	const newSha = result.trim();
	const cachedSha = getCachedUpstreamSha(projectName);
	if (!newSha)
		return {
			changed: false,
			from: cachedSha,
			sha: "",
		};
	if (cachedSha === newSha)
		return {
			changed: false,
			from: cachedSha,
			sha: newSha,
		};

	cacheUpstreamSha(projectName, upstreamRef, newSha);
	return {
		changed: true,
		from: cachedSha,
		sha: newSha,
	};
}

export async function computeMergeStatus(
	dir: string,
	sha: string,
	upstreamSha: string,
): Promise<
{
	commitsAhead: number;
	commitsBehind: number;
	rebaseable: boolean | null;
}>
{
	const behindResult = await git(dir, "rev-list", "--count", `${sha}..${upstreamSha}`);
	const aheadResult = await git(dir, "rev-list", "--count", `${upstreamSha}..${sha}`);
	const commitsBehind = parseInt(behindResult.trim(), 10) || 0;
	const commitsAhead = parseInt(aheadResult.trim(), 10) || 0;

	let rebaseable: boolean | null = null;
	if (commitsBehind > 0)
	{
		const mergeTree = await tracedExeca(
			"git",
			["-C", dir, "merge-tree", "--quiet", "--write-tree", upstreamSha, sha],
			{
				reject: false,
			},
		);
		rebaseable = mergeTree.exitCode === 0;
	}

	return {
		commitsAhead,
		commitsBehind,
		rebaseable,
	};
}

/** `dir` and its real path, for comparing paths git printed against one wip built. */
function pathForms(dir: string): string[]
{
	try
	{
		return [dir, fs.realpathSync(dir)];
	}
	catch
	{
		return [dir];
	}
}

/**
 * The commits among `shas` no local work holds: reachable from no ref but remote-tracking ones and
 * from no worktree HEAD but wip's own. `git rev-list --all` (behind `git children`) counts every ref and every
 * worktree's HEAD, so it still lists a commit that only a remote-tracking branch holds (a branch
 * pushed to the fork, then deleted locally) or only wip's own worktrees hold: the detached HEAD of the
 * repo's `<repo>-test-worktree` (left on the last commit git test ran) or of a throwaway agent
 * worktree under the wip cache dir, where a branch rewrite (Accept fix's squash, a rebase) leaves its
 * old commit on no branch. One `git rev-list`, bounded by the upstream tip.
 */
async function notHeldLocally(dir: string, shas: readonly string[], upstreamRef: string): Promise<Set<string>>
{
	const list = await tracedExeca(
		"git",
		["-C", dir, "worktree", "list", "--porcelain"],
		{
			reject: false,
		},
	);
	if (list.exitCode !== 0) return new Set();
	const worktrees = list.stdout
		.split("\n\n")
		.map((entry) =>
		{
			const lines = entry.split("\n");
			const field = (name: string) => lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
			return {
				path: field("worktree"),
				head: field("HEAD"),
				detached: lines.includes("detached"),
			};
		})
		.filter(
			(
				w,
			): w is
			{
				path: string;
				head: string;
				detached: boolean;
			} => !!w.path && !!w.head,
		);
	const main = worktrees[0]?.path;
	if (main === undefined) return new Set();
	const testWorktree = `${main}-test-worktree`;
	const cacheRoots = pathForms(getCacheDir()).map((root) => root + path.sep);
	const isWips = (w: {path: string; detached: boolean}) =>
		w.detached && (w.path === testWorktree || cacheRoots.some((root) => w.path.startsWith(root)));
	const userHeads = worktrees.filter((w) => !isWips(w)).map((w) => w.head);
	const unheld = await tracedExeca(
		"git",
		["-C", dir, "rev-list", "--stdin"],
		{
			input: [...shas, "--not", "--exclude=refs/remotes/*", "--glob=refs/*", upstreamRef, ...userHeads].join(
				"\n",
			),
			reject: false,
		},
	);
	if (unheld.exitCode !== 0) return new Set();
	return new Set(unheld.stdout.split("\n").filter(Boolean));
}

/**
 * Which of the commits no local work holds are remote-only: a remote-tracking branch holds them
 * (never `<remote>/HEAD`), no `refs/remotes/<remote>/pr/<n>` ref contains them and no open PR
 * names a holding branch. A PR-covered commit is the PR item's; one only wip's worktrees hold is
 * nobody's work. Both stay unlisted; a remote-only one names its first holding branch.
 */
async function remoteOnlyCommits(
	dir: string,
	unheld: ReadonlySet<string>,
	prStatuses: PrStatuses | undefined,
): Promise<Map<string, RemoteOnly>>
{
	const result = new Map<string, RemoteOnly>();
	if (unheld.size === 0) return result;
	// Longest first, so a remote named like another's prefix claims its own refs. A fresh array (es2022: no toSorted).
	const names = (await git(dir, "remote")).split("\n").filter(Boolean);
	// eslint-disable-next-line unicorn/no-array-sort -- sorts a fresh array
	const remotes = names.sort((a, b) => b.length - a.length);
	const prHeads = new Set(prStatuses?.headShas.values() ?? []);
	for (const sha of unheld)
	{
		if (prHeads.has(sha)) continue;
		// eslint-disable-next-line no-await-in-loop -- sequential to bound concurrent git subprocesses
		const refs = (await git(dir, "for-each-ref", "--contains", sha, "--format=%(refname)", "refs/remotes/"))
			.split("\n")
			.filter(Boolean)
			.flatMap((ref) =>
			{
				const remote = remotes.find((r) => ref.startsWith(`refs/remotes/${r}/`));
				if (remote === undefined) return [];
				const branch = ref.slice(`refs/remotes/${remote}/`.length);
				return branch === "HEAD"
					? []
					: [
							{
								remote,
								branch,
							},
						];
			});
		const prCovered =
			refs.some((ref) => ref.branch.startsWith("pr/")) ||
			refs.some((ref) => prStatuses?.urls.has(ref.branch) === true);
		const holder = refs.find((ref) => !ref.branch.startsWith("pr/"));
		if (!prCovered && holder !== undefined) result.set(sha, holder);
	}
	return result;
}

/** The fetch refspec that maps a GitHub remote's pull request heads to `refs/remotes/<remote>/pr/<n>`. */
export function prRefspec(remote: string): string
{
	return `+refs/pull/*/head:refs/remotes/${remote}/pr/*`;
}

/**
 * True when the repo has `remote` but fetches no `refs/pull/*` from it: wip cannot tell which
 * remote-only commits a pull request covers. A remote the repo lacks is not missing anything.
 */
export async function prRefsMissing(dir: string, remote: string): Promise<boolean>
{
	if ((await git(dir, "config", "--get", `remote.${remote}.url`)) === "") return false;
	const specs = await git(dir, "config", "--get-all", `remote.${remote}.fetch`);
	return !specs.split("\n").some((spec) => spec.includes("refs/pull/"));
}

/** Set up PR refs (user-initiated only): add the PR refspec to `remote` once, then fetch it. */
export async function setUpPrRefs(dir: string, remote: string): Promise<void>
{
	if (await prRefsMissing(dir, remote))
	{
		await tracedExeca("git", ["-C", dir, "config", "--add", `remote.${remote}.fetch`, prRefspec(remote)]);
	}
	await tracedExeca("git", ["-C", dir, "fetch", "--quiet", remote]);
}

/** The first parent from a `%P` field (space-separated parents); undefined for a root commit. */
function firstParent(field: string | undefined): string | undefined
{
	const parent = field?.trim().split(" ")[0];
	return parent === undefined || parent === "" ? undefined : parent;
}

export async function getChildCommits(
	dir: string,
	upstreamRef: string,
	hasTest: boolean,
	prStatuses?: PrStatuses,
	mergeStatusMap?: Map<
		string,
		{
			commitsAhead: number;
			commitsBehind: number;
			rebaseable: boolean | null;
		}
	>,
): Promise<ChildCommit[]>
{
	const childrenOutput = await git(dir, "children", upstreamRef);
	if (!childrenOutput) return [];

	const listed = childrenOutput.split("\n").filter(Boolean);
	const unheld = await notHeldLocally(dir, listed, upstreamRef);
	const remoteOnly = await remoteOnlyCommits(dir, unheld, prStatuses);
	const shas = listed.filter((sha) => !unheld.has(sha) || remoteOnly.has(sha));
	if (shas.length === 0) return [];

	const RS = "\x1e";

	const format = "%H%x00%h%x00%s%x00%B%x00%ai%x00%D%x00%ae%x00%P%x1e";
	const [logResult, remoteBranchOutput, userEmail] = await Promise.all([
		tracedExeca(
			"git",
			["-C", dir, "log", "--stdin", "--no-walk", "--decorate-refs=refs/heads/", `--format=${format}`],
			{
				input: shas.join("\n"),
				reject: false,
			},
		),
		git(dir, "branch", "-r"),
		git(dir, "config", "user.email"),
	]);

	if (logResult.exitCode !== 0) return [];

	const {remoteBranches, remoteBranchRefs, defaultBranch} = parseRemoteBranchOutput(remoteBranchOutput);

	const testStatusMap: Map<string, "passed" | "failed"> = hasTest
		? await getGitTestStatuses(dir, shas)
		: new Map<string, "passed" | "failed">();

	const records = logResult.stdout.split(RS).filter((r) => r.trim());
	const children: ChildCommit[] = [];

	for (const record of records)
	{
		const trimmedRecord = record.replace(/^\n+/, "");
		const fields = trimmedRecord.split("\0");
		if (fields.length < 8) continue;

		const sha = fields[0] ?? "";
		const shortSha = fields[1] ?? "";
		const subject = fields[2] ?? "";
		const fullMessage = fields[3] ?? "";
		const rawDate = fields[4] ?? "";
		const decoration = fields[5] ?? "";
		const authorEmail = fields[6] ?? "";
		const parentSha = firstParent(fields[7]);

		// Filter out commits from other authors (e.g. dependabot, renovate)
		if (userEmail && authorEmail.trim() !== userEmail) continue;
		const date = rawDate.trim().split(" ")[0] ?? "";
		const skippable = isSkippable(fullMessage);
		const branch = parseBranch(decoration);
		const testStatus = skippable ? "unknown" : (testStatusMap.get(sha) ?? "unknown");
		const reviewStatus: ReviewStatus = branch && prStatuses ? (prStatuses.review.get(branch) ?? "no_pr") : "no_pr";
		const checkStatus: CheckStatus = branch && prStatuses ? (prStatuses.checks.get(branch) ?? "none") : "none";
		const prUrl = branch && prStatuses ? prStatuses.urls.get(branch) : undefined;
		const pushedToRemote = branch ? remoteBranches.has(branch) : false;
		// Detect if local branch is ahead of remote tracking branch
		let localAhead: boolean | undefined;
		if (branch && pushedToRemote && branch !== defaultBranch)
		{
			const remoteRef = remoteBranchRefs.get(branch);
			if (remoteRef)
			{
				// eslint-disable-next-line no-await-in-loop -- sequential to bound concurrent git subprocesses
				const remoteSha = await git(dir, "rev-parse", remoteRef);
				localAhead = remoteSha !== "" && remoteSha !== sha;
			}
		}

		const failedChecks = branch && prStatuses ? prStatuses.failedChecks.get(branch) : undefined;
		const externalCiBlockers = branch && prStatuses ? prStatuses.externalCiBlockers.get(branch) : undefined;
		const behind = branch && prStatuses ? prStatuses.behind.get(branch) : undefined;
		const prNumber = branch && prStatuses ? prStatuses.prNumbers.get(branch) : undefined;
		const prHeadSha = branch && prStatuses ? prStatuses.headShas.get(branch) : undefined;
		const mergeStateStatus = branch && prStatuses ? prStatuses.mergeStateStatuses.get(branch) : undefined;

		// Merge status from cache (computed asynchronously by merge-queue)
		const ms = mergeStatusMap?.get(sha);
		const commitsBehind = ms?.commitsBehind;
		const commitsAhead = ms?.commitsAhead;
		const rebaseable = ms?.rebaseable ?? undefined;

		// For branchless commits, check if the same patch exists on a remote branch with a PR
		let alreadyOnRemote:
			|
			  {
					branch: string;
			  }
			| undefined;
		if (!branch && prStatuses && prStatuses.urls.size > 0)
		{
			// Only check remote branches that have open PRs (much smaller set)
			const prBranchRefs = new Map<string, string>();
			for (const prBranch of prStatuses.urls.keys())
			{
				const ref = remoteBranchRefs.get(prBranch);
				if (ref) prBranchRefs.set(prBranch, ref);
			}
			if (prBranchRefs.size > 0)
			{
				// eslint-disable-next-line no-await-in-loop -- sequential to bound concurrent git subprocesses
				const matchedBranch = await findRemoteBranchByPatchId(dir, sha, prBranchRefs);
				if (matchedBranch)
					alreadyOnRemote =
					{
						branch: matchedBranch,
					};
			}
		}
		const containingBranch =
			branch || remoteOnly.has(sha)
				? undefined
				: // eslint-disable-next-line no-await-in-loop -- sequential to bound concurrent git subprocesses
					await findContainingBranch(dir, sha, defaultBranch);

		children.push(
			{
				sha,
				shortSha,
				parentSha,
				subject,
				date,
				branch,
				testStatus,
				checkStatus,
				skippable,
				pushedToRemote,
				localAhead,
				reviewStatus,
				prUrl,
				prNumber,
				prHeadSha,
				failedChecks,
				externalCiBlockers,
				behind,
				commitsBehind,
				commitsAhead,
				rebaseable,
				mergeStateStatus,
				alreadyOnRemote,
				containingBranch,
				remoteOnly: remoteOnly.get(sha),
			},
		);
	}

	return children;
}

/** How many numbered alternatives (`name-2`, `name-3`, ...) to try when a name is taken. */
const BRANCH_NAME_ALTERNATIVES = 20;

/** Where `refs/heads/<name>` points, or null when no such local branch exists. */
async function localBranchSha(dir: string, name: string): Promise<string | null>
{
	const result = await tracedExeca(
		"git",
		["-C", dir, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`],
		{
			reject: false,
		},
	);
	return result.exitCode === 0 ? result.stdout.trim() : null;
}

/**
 * Creates a local branch (never pushed) at the child under its cached or generated name. A branch
 * already at that sha is reused; one at a different sha is never overwritten: the next numbered
 * name is taken instead and cached as the commit's name.
 */
export async function createBranchForChild(
	dir: string,
	child: Pick<ChildCommit, "sha" | "shortSha" | "subject" | "branch">,
	project: string,
): Promise<string>
{
	if (child.branch) return child.branch;

	const suggested =
		getBranchName(child.sha, project) ??
		(await nameBranch(
			{
				sha: child.sha,
				project,
				subject: child.subject,
				dir,
			},
		));
	if (!suggested)
	{
		throw new Error(`Failed to generate branch name for ${child.shortSha} (${child.subject})`);
	}

	for (let i = 1; i <= BRANCH_NAME_ALTERNATIVES; i++)
	{
		const name = i === 1 ? suggested : `${suggested}-${i}`;
		// eslint-disable-next-line no-await-in-loop -- each candidate name depends on the previous being taken
		const existing = await localBranchSha(dir, name);
		if (existing !== null && existing !== child.sha) continue;
		if (existing === null)
		{
			// eslint-disable-next-line no-await-in-loop -- see above
			await tracedExeca("git", ["-C", dir, "branch", name, child.sha]);
		}
		setBranchName(child.sha, project, name);
		return name;
	}
	throw new Error(`Every branch name for ${child.shortSha} starting with ${suggested} is taken`);
}

export async function testBranch(
	dir: string,
	branch: string,
	upstreamRef: string,
	env: Record<string, string>,
	opts?:
	{
		force?: boolean;
		retest?: boolean;
	},
): Promise<
{
	exitCode: number;
	logContent: string;
}>
{
	// Write JUSTFILE_BRANCH as crash-recovery courtesy
	const branchFilePath = path.join(dir, "JUSTFILE_BRANCH");
	fs.writeFileSync(branchFilePath, branch + "\n");

	// A cached bad result fails fast; only an explicit user request re-runs it.
	const testArgs = ["test", "run"];
	if (opts?.retest) testArgs.push("--retest");
	if (opts?.force) testArgs.push("--force");
	testArgs.push(`${upstreamRef}..${branch}`);

	const result = await tracedExeca(
		"git",
		["-C", dir, ...testArgs],
		{
			reject: false,
			env,
		},
	);

	const logContent = [result.stdout, result.stderr].filter(Boolean).join("\n");
	return {
		exitCode: result.exitCode,
		logContent,
	};
}

export async function hasLocalModifications(dir: string): Promise<boolean>
{
	const diffResult = await tracedExeca(
		"git",
		["-C", dir, "diff", "--ignore-submodules", "--quiet"],
		{
			reject: false,
		},
	);
	if (diffResult.exitCode !== 0) return true;

	const stagedResult = await tracedExeca(
		"git",
		["-C", dir, "diff", "--ignore-submodules", "--staged", "--quiet"],
		{
			reject: false,
		},
	);
	if (stagedResult.exitCode !== 0) return true;

	const untrackedResult = await tracedExeca(
		"git",
		["-C", dir, "status", "--porcelain", "--ignore-submodules"],
		{
			reject: false,
		},
	);
	if (untrackedResult.stdout.split("\n").some((line) => line.startsWith("??"))) return true;

	return false;
}

export async function testFix(
	dir: string,
	branch: string,
	upstreamRef: string,
	env: Record<string, string>,
	opts?:
	{
		force?: boolean;
	},
): Promise<
{
	ok: boolean;
	message: string;
}>
{
	// 1. Stage modified tracked files
	await tracedExeca(
		"git",
		["-C", dir, "add", "--update"],
		{
			reject: false,
		},
	);

	// 2. Run pre-commit hooks on staged files (allow failure — hooks may auto-format)
	const cachedFiles = await tracedExeca(
		"git",
		["-C", dir, "diff", "--cached", "--name-only"],
		{
			reject: false,
		},
	);
	if (cachedFiles.stdout.trim())
	{
		const files = cachedFiles.stdout.trim().split("\n").join(" ");
		await tracedExeca(
			"uv",
			["tool", "run", "pre-commit", "run", "--files", ...files.split(" ")],
			{
				cwd: dir,
				reject: false,
				env,
			},
		);
	}

	// 3. Re-stage after pre-commit modifications
	await tracedExeca(
		"git",
		["-C", dir, "add", "--update"],
		{
			reject: false,
		},
	);

	// 4. Create fixup commit
	const commitResult = await tracedExeca(
		"git",
		["-C", dir, "commit", "--quiet", "--fixup", "HEAD", "--no-verify"],
		{
			reject: false,
		},
	);
	if (commitResult.exitCode !== 0)
	{
		return {
			ok: false,
			message: `fixup commit failed: ${commitResult.stderr}`,
		};
	}

	// 5. Check for remaining dirty files
	if (await hasLocalModifications(dir))
	{
		return {
			ok: false,
			message: "worktree still dirty after fixup commit",
		};
	}

	// 6. Autosquash rebase — squashes the fixup commit into its target and rebases onto upstream
	const autosquash = await tracedExeca(
		"git",
		["-C", dir, "rebase", "--autosquash", "--rebase-merges", "--update-refs", upstreamRef],
		{
			reject: false,
			env:
			{
				...env,
				GIT_SEQUENCE_EDITOR: "true",
			},
		},
	);
	if (autosquash.exitCode !== 0)
	{
		return {
			ok: false,
			message: `autosquash rebase failed: ${autosquash.stderr}`,
		};
	}

	// 7. Clean up JUSTFILE_BRANCH
	const branchFilePath = path.join(dir, "JUSTFILE_BRANCH");
	if (fs.existsSync(branchFilePath)) fs.unlinkSync(branchFilePath);

	// 8. Re-run test on fixed branch
	const retest = await testBranch(dir, branch, upstreamRef, env, opts);
	if (retest.exitCode === 0)
	{
		return {
			ok: true,
			message: "fixed and retested successfully",
		};
	}

	return {
		ok: false,
		message: `retest failed after fix (exit ${retest.exitCode})`,
	};
}

async function gatherProjectInfo(
	name: string,
	dir: string,
	override?:
	{
		upstreamRemote?: string;
		upstreamBranch?: string;
	},
): Promise<ProjectInfo | null>
{
	const envrc = parseEnvrc(dir);
	const upstreamRemote = override?.upstreamRemote ?? envrc.upstreamRemote;
	const upstreamBranch = override?.upstreamBranch ?? envrc.upstreamBranch;
	const upstreamRef = `${upstreamRemote}/${upstreamBranch}`;

	if (!(await hasUpstreamRef(dir, upstreamRef))) return null;

	const [canonicalRepo, originUrl, dirtyFlag, detached, branchList, hasTest] = await Promise.all([
		getCanonicalRepo(dir, upstreamRemote),
		git(dir, "remote", "get-url", "origin"),
		isDirty(dir),
		isDetachedHead(dir),
		git(dir, "branch", "--list"),
		hasTestConfigured(dir),
	]);

	const ghRemote = `${canonicalRepo.owner}/${canonicalRepo.name}`;
	const originParsed = parseRemoteUrl(originUrl);
	const originRemote = originParsed ? `${originParsed.owner}/${originParsed.name}` : ghRemote;
	const branchCount = branchList
		.split("\n")
		.filter((b) => !b.trim().match(/^(\*?\s*)?(main|master)$/))
		.filter(Boolean).length;

	const rebaseInProgress =
		fs.existsSync(path.join(dir, ".git", "rebase-merge")) || fs.existsSync(path.join(dir, ".git", "rebase-apply"));
	const gitTopLevel = gitTopLevelOf(dir);

	return {
		name,
		dir,
		remote: ghRemote,
		originRemote,
		upstreamRemote,
		upstreamBranch,
		upstreamRef,
		dirty: dirtyFlag,
		detachedHead: detached,
		branchCount,
		hasTestConfigured: hasTest,
		rebaseInProgress,
		...(gitTopLevel === undefined
			? {}
			:
				{
					gitTopLevel,
				}),
	} satisfies ProjectInfo;
}

export async function discoverProjects(projectsDir: string): Promise<ProjectInfo[]>
{
	const entries = fs.readdirSync(
		projectsDir,
		{
			withFileTypes: true,
		},
	);

	// Filter to git root repos (synchronous filesystem checks)
	const gitDirs: Array<
	{
		name: string;
		dir: string;
	}> = [];
	for (const entry of entries)
	{
		if (!entry.isDirectory()) continue;
		const dir = path.join(projectsDir, entry.name);
		const gitPath = path.join(dir, ".git");
		if (!fs.existsSync(gitPath)) continue;
		if (!fs.statSync(gitPath).isDirectory()) continue;
		gitDirs.push(
			{
				name: entry.name,
				dir,
			},
		);
	}

	// Gather per-project info with bounded concurrency — each project's git calls
	// are independent, but an unbounded fan-out spawns hundreds of subprocesses
	// at once on a large projects dir.
	const results = await mapWithConcurrency(gitDirs, DISCOVERY_CONCURRENCY, async ({name, dir}) =>
	{
		return gatherProjectInfo(name, dir);
	});

	return results.filter((p): p is ProjectInfo => p !== null);
}

export async function discoverRegisteredProjects(inventory: Inventory): Promise<ProjectInfo[]>
{
	for (const error of inventory.errors)
	{
		log.general.warn(
			{
				index: error.index,
				message: error.message,
			},
			"invalid project inventory record",
		);
	}
	// A <repo>-test-worktree is wip's own place to run git test, never a project, even if registered.
	const records = inventory.projects.filter(
		(record) => record.kind !== "skip" && testWorktreeOf(record.dir) === undefined,
	);
	const results = await mapWithConcurrency(records, DISCOVERY_CONCURRENCY, async (record) =>
		gatherProjectInfo(record.name, record.dir, record),
	);
	return results.filter((p): p is ProjectInfo => p !== null);
}

export async function discoverAllProjects(projectsDirs: string[]): Promise<ProjectInfo[]>
{
	if (getConfigValue("inventory.enabled") !== "false" && inventoryExists())
	{
		return discoverRegisteredProjects(loadInventory());
	}
	const results = await Promise.all(projectsDirs.map(async (dir) => discoverProjects(dir)));
	return results.flat();
}
