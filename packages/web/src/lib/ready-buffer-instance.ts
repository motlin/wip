import type {ReadyToLandState} from "@wip/shared/ready-to-land.js";
import type {ReadyBuffer} from "./ready-buffer.js";

/**
 * The ready buffer this process runs, held apart from ready-buffer-server.ts so server functions
 * can reach it without an import cycle; null when it is off or another wip process owns it.
 */
let instance: ReadyBuffer | null = null;
/** Why this process's background work never started (the boot bootstrap threw); null when it did. */
let startFailure: string | null = null;

export function currentReadyBuffer(): ReadyBuffer | null
{
	return instance;
}

export function setReadyBuffer(buffer: ReadyBuffer): void
{
	instance = buffer;
}

export function setBackgroundStartFailure(message: string | null): void
{
	startFailure = message;
}

/**
 * What the landing columns show in place of a buffer's state when the boot bootstrap failed before the
 * buffer started: an empty state whose header names the failure; null when nothing failed.
 */
export function backgroundFailureState(): ReadyToLandState | null
{
	if (startFailure === null) return null;
	return {
		slots: 0,
		ready: [],
		inFlight: [],
		next: [],
		stoppedProjects: [],
		backgroundFailure: startFailure,
	};
}
