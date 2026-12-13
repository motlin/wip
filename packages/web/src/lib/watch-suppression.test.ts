import {afterEach, beforeEach, describe, expect, it, vi} from "vite-plus/test";

import
{
	afterWatcherSuppression,
	isWatcherSuppressed,
	resetWatcherSuppression,
	suppressWatcherEvents,
} from "./watch-suppression";

beforeEach(() =>
{
	vi.useFakeTimers();
	resetWatcherSuppression();
});

afterEach(() =>
{
	vi.useRealTimers();
});

describe("suppressWatcherEvents", () =>
{
	it("suppresses the project while the wrapped work runs", async () =>
	{
		let duringRun = false;
		await suppressWatcherEvents("alpha", async () =>
		{
			duringRun = isWatcherSuppressed("alpha");
			return Promise.resolve();
		});
		expect(duringRun).toBe(true);
	});

	it("does not suppress other projects", async () =>
	{
		await suppressWatcherEvents("alpha", async () =>
		{
			expect(isWatcherSuppressed("beta")).toBe(false);
			return Promise.resolve();
		});
	});

	it("keeps suppressing during the cooldown after the work finishes, and a suppression started in it restarts the wait", async () =>
	{
		const fired: string[] = [];
		afterWatcherSuppression("alpha", () => fired.push("idle"));
		expect(fired).toEqual(["idle"]);

		await suppressWatcherEvents("alpha", async () => {});
		afterWatcherSuppression("alpha", () => fired.push("held"));

		expect(isWatcherSuppressed("alpha")).toBe(true);
		vi.advanceTimersByTime(500);
		await suppressWatcherEvents("alpha", async () => {});
		vi.advanceTimersByTime(999);
		expect(fired).toEqual(["idle"]);

		vi.advanceTimersByTime(1);
		expect(isWatcherSuppressed("alpha")).toBe(false);
		expect(fired).toEqual(["idle", "held"]);
	});

	it("stays suppressed while any overlapping suppression is active", async () =>
	{
		let release!: () => void;
		const gate = new Promise<void>((resolve) =>
		{
			release = resolve;
		});

		const outer = suppressWatcherEvents("alpha", async () => gate);
		await suppressWatcherEvents("alpha", async () => {});

		expect(isWatcherSuppressed("alpha")).toBe(true);

		release();
		await outer;
		vi.advanceTimersByTime(2000);
		expect(isWatcherSuppressed("alpha")).toBe(false);
	});

	it("releases suppression when the wrapped work throws", async () =>
	{
		await expect(suppressWatcherEvents("alpha", async () => Promise.reject(new Error("boom")))).rejects.toThrow(
			"boom",
		);

		vi.advanceTimersByTime(2000);
		expect(isWatcherSuppressed("alpha")).toBe(false);
	});
});
