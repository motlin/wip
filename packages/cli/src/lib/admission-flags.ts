import {Flags} from "@oclif/core";

/** The machine headroom a command needs before it starts more work. */
export interface AdmissionThresholds
{
	/** Max 1-min load average per core. */
	loadThreshold: number;
	/** Min free-memory ratio (0..1). */
	memFloor: number;
}

/** `--load-threshold` and `--mem-floor`, for every command that admits work by machine load. */
export const admissionFlags =
{
	"load-threshold": Flags.string(
		{
			default: "1",
			description: "Max 1-min load average per core",
		},
	),
	"mem-floor": Flags.string(
		{
			default: "0.1",
			description: "Min free-memory ratio (0..1)",
		},
	),
};

/** The thresholds `admissionFlags` parsed into. */
export function parseAdmissionThresholds(flags: {"load-threshold": string; "mem-floor": string}): AdmissionThresholds
{
	return {
		loadThreshold: Number.parseFloat(flags["load-threshold"]),
		memFloor: Number.parseFloat(flags["mem-floor"]),
	};
}
