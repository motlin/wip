import {Command} from "@oclif/core";

import {admissionFlags, parseAdmissionThresholds} from "../../lib/admission-flags.js";
import {admits, createSystemProbe} from "@wip/shared";

interface AdmitVerdict
{
	loadPerCore: number;
	freeMemRatio: number;
	loadThreshold: number;
	memFloor: number;
	ok: boolean;
}

/**
 * Live resource verdict the advance skill consults before spawning another wave
 * of branch workers: report current CPU load and free-memory ratio against the
 * thresholds and whether it is safe to add more concurrency right now.
 */
export default class AdvanceAdmitCommand extends Command
{
	static override description = "Report whether machine load/memory allow spawning more advance workers";

	static override enableJsonFlag = true;

	static override examples = ["<%= config.bin %> advance admit --json"];

	static override flags = admissionFlags;

	async run(): Promise<AdmitVerdict>
	{
		const {flags} = await this.parse(AdvanceAdmitCommand);
		const thresholds = parseAdmissionThresholds(flags);
		const {loadThreshold, memFloor} = thresholds;
		const probe = createSystemProbe();
		const loadPerCore = probe.loadPerCore();
		const freeMemRatio = probe.freeMemRatio();
		const ok = admits(
			{
				loadPerCore: () => loadPerCore,
				freeMemRatio: () => freeMemRatio,
			},
			thresholds,
		);

		this.log(
			`load/core ${loadPerCore.toFixed(2)} (< ${loadThreshold}), free mem ${(freeMemRatio * 100).toFixed(0)}% (> ${(memFloor * 100).toFixed(0)}%) => ${ok ? "admit" : "hold"}`,
		);
		return {
			loadPerCore,
			freeMemRatio,
			loadThreshold,
			memFloor,
			ok,
		};
	}
}
