import {afterEach, describe, expect, it} from "vite-plus/test";
import {createWorkQueue} from "@wip/shared";

import {runInRepoQueue, setRepoQueue} from "./repo-queue.js";

describe("runInRepoQueue", () =>
{
	afterEach(() =>
	{
		setRepoQueue(undefined);
	});

	it("resolves fn's value, rethrows fn's error, and runs one repo's jobs one at a time", async () =>
	{
		// No load probe and no on-disk locks: admission depends only on the queue's own caps.
		setRepoQueue(
			createWorkQueue(
				{
					globalConcurrency: 2,
				},
			),
		);
		const events: string[] = [];
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) =>
		{
			releaseFirst = resolve;
		});
		let firstStarted!: () => void;
		const firstRunning = new Promise<void>((resolve) =>
		{
			firstStarted = resolve;
		});

		const first = runInRepoQueue("alpha", "push", "git-write", async () =>
		{
			events.push("first start");
			firstStarted();
			await firstGate;
			events.push("first end");
			return "pushed";
		});
		const second = runInRepoQueue("alpha", "branch", "git-write", async () =>
		{
			events.push("second start");
			return Promise.reject(new Error("branch failed"));
		});
		const settledSecond = second.then(
			() => "resolved",
			(error: unknown) => (error as Error).message,
		);

		await firstRunning;
		// One macrotask turn: room for the queue to (wrongly) start the second job on the same repo.
		await new Promise((resolve) =>
		{
			setImmediate(resolve);
		});
		const beforeRelease = [...events];
		releaseFirst();

		expect(
			{
				beforeRelease,
				first: await first,
				second: await settledSecond,
				events,
			},
		).toStrictEqual(
			{
				beforeRelease: ["first start"],
				first: "pushed",
				second: "branch failed",
				events: ["first start", "first end", "second start"],
			},
		);
	});
});
