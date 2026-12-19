import {Flags} from "@oclif/core";

import {DEFAULT_ADMISSION_THRESHOLDS, type AdmissionThresholds} from "@wip/shared";

/** `--load-threshold` and `--mem-floor`, for every command that admits work by machine load, defaulting to the work queue's own thresholds. */
export const admissionFlags =
{
	"load-threshold": Flags.string(
		{
			default: String(DEFAULT_ADMISSION_THRESHOLDS.loadThreshold),
			description: "Max 1-min load average per core",
		},
	),
	"mem-floor": Flags.string(
		{
			default: String(DEFAULT_ADMISSION_THRESHOLDS.memFloor),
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
