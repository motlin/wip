/**
 * Suppression registry that breaks the git-watcher feedback loop: refresh and
 * merge-status work runs git commands (fetch, prune) that write into `.git`,
 * which would otherwise re-trigger the watcher and schedule another refresh,
 * forever. Work that touches a repo wraps itself in suppressWatcherEvents();
 * the watcher holds its fires for a suppressed project until suppression ends.
 */

// fs.watch delivers events slightly after the write that caused them, so
// suppression lingers briefly past the end of the wrapped work.
const COOLDOWN_MS = 1000;

const activeCounts = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** project → callbacks waiting for its suppression to end. */
const waiters = new Map<string, Array<() => void>>();

function endSuppression(project: string): void
{
	cooldownTimers.delete(project);
	cooldownUntil.delete(project);
	const waiting = waiters.get(project) ?? [];
	waiters.delete(project);
	for (const fire of waiting) fire();
}

export async function suppressWatcherEvents<T>(project: string, work: () => Promise<T>): Promise<T>
{
	activeCounts.set(project, (activeCounts.get(project) ?? 0) + 1);
	clearTimeout(cooldownTimers.get(project));
	cooldownTimers.delete(project);
	try
	{
		return await work();
	}
	finally
	{
		const count = activeCounts.get(project) ?? 1;
		if (count <= 1)
		{
			activeCounts.delete(project);
			cooldownUntil.set(project, Date.now() + COOLDOWN_MS);
			cooldownTimers.set(
				project,
				setTimeout(() =>
				{
					endSuppression(project);
				}, COOLDOWN_MS),
			);
		}
		else
		{
			activeCounts.set(project, count - 1);
		}
	}
}

export function isWatcherSuppressed(project: string): boolean
{
	if (activeCounts.has(project)) return true;
	const until = cooldownUntil.get(project);
	if (until === undefined) return false;
	if (Date.now() < until) return true;
	cooldownUntil.delete(project);
	return false;
}

/** Run `fire` now if the project is not suppressed, else once its suppression (and cooldown) ends. */
export function afterWatcherSuppression(project: string, fire: () => void): void
{
	if (!isWatcherSuppressed(project))
	{
		fire();
		return;
	}
	waiters.set(project, [...(waiters.get(project) ?? []), fire]);
}

/** Test-only: clear all suppression state. */
export function resetWatcherSuppression(): void
{
	activeCounts.clear();
	cooldownUntil.clear();
	for (const timer of cooldownTimers.values()) clearTimeout(timer);
	cooldownTimers.clear();
	waiters.clear();
}
