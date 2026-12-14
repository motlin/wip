/**
 * Per-unit progress tracking for the advance loop.
 *
 * A "unit" is one branch/change being advanced. Its sha changes on every rebase
 * or fixup, so the sha is NOT a stable identity — `changeIdentity` derives one
 * from the commit's patch-id instead. A unit is considered "stuck" when the same
 * change produces a failure whose normalized signature was already seen: the fix
 * did not change the outcome, so retrying is pointless.
 */

export type AttemptKind = "test" | "conflicts" | "fix";

export interface UnitRef
{
	project: string;
	changeIdentity: string;
}

// Lines worth keeping: errors, assertion failures, and merge conflict markers.
const SIGNAL_RE = /FAIL|Error|error\[|CONFLICT|AssertionError|✕|not ok|panicked|Exception/;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const ISO_TIME_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g;
const TMP_RE = /\/tmp\/[^\s:)]+/g;
const DURATION_RE = /\b\d+(?:\.\d+)?\s?(?:ms|s)\b/g;
const SHA_RE = /\b[0-9a-f]{7,40}\b/g;
const PID_RE = /\bpid[=: ]?\d+/gi;
const ABS_PATH_RE = /(?:\/[\w.@+-]+)+/g;
const LINE_COL_RE = /:\d+(?::\d+)?/g;
const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const FNV_MASK = 0xffffffffffffffffn;

function stripNoise(line: string): string
{
	return line
		.replace(ANSI_RE, "")
		.replace(ISO_TIME_RE, "TIME")
		.replace(TMP_RE, "PATH")
		.replace(DURATION_RE, "DUR")
		.replace(PID_RE, "pid PID")
		.replace(SHA_RE, "SHA")
		.replace(ABS_PATH_RE, "PATH")
		.replace(LINE_COL_RE, ":LC")
		.replace(/\s+/g, " ")
		.trim();
}

function hashToHex(input: string): string
{
	let hash = FNV_OFFSET_BASIS;
	for (let index = 0; index < input.length; index++)
	{
		hash ^= BigInt(input.charCodeAt(index));
		hash = (hash * FNV_PRIME) & FNV_MASK;
	}
	return hash.toString(16).padStart(16, "0");
}

/**
 * Reduce raw test/conflict output to a stable 16-character hex hash. Output that
 * differs only in run-to-run noise (timestamps, paths, shas, durations, line
 * numbers, PIDs) hashes identically; a different failure message hashes
 * differently.
 */
export function normalizeFailureSignature(raw: string): string
{
	const signalLines = raw
		.split("\n")
		.filter((line) => SIGNAL_RE.test(line.replace(ANSI_RE, "")))
		.map(stripNoise)
		.filter((line) => line.length > 0)
		.slice(-40);
	return hashToHex(signalLines.join("\n"));
}

/** A change's stable identity across rebases/fixups: patch-id, else branch, else sha. */
export function changeIdentity(parts: {patchId: string; branch: string; sha: string}): string
{
	return parts.patchId || parts.branch || parts.sha;
}

export class RunMemory
{
	private readonly signatures = new Map<string, Set<string>>();

	private sigKey(unit: UnitRef, kind: AttemptKind): string
	{
		return `${unit.project}\0${unit.changeIdentity}\0${kind}`;
	}

	seen(unit: UnitRef, kind: AttemptKind, signature: string): boolean
	{
		return this.signatures.get(this.sigKey(unit, kind))?.has(signature) ?? false;
	}

	record(unit: UnitRef, kind: AttemptKind, signature: string): void
	{
		const key = this.sigKey(unit, kind);
		let set = this.signatures.get(key);
		if (!set)
		{
			set = new Set();
			this.signatures.set(key, set);
		}
		set.add(signature);
	}
}
