// @vitest-environment jsdom
import {afterEach, beforeEach, describe, expect, it, vi} from "vite-plus/test";
import {cleanup, render} from "@testing-library/react";
import {usePreserveScroll} from "./use-preserve-scroll.js";

function Page()
{
	usePreserveScroll();
	return null;
}

const observers: FakeResizeObserver[] = [];

class FakeResizeObserver
{
	observed: Element[] = [];
	constructor(private readonly callback: ResizeObserverCallback)
	{
		observers.push(this);
	}
	observe(target: Element)
	{
		this.observed.push(target);
	}
	unobserve()
	{
	}
	disconnect()
	{
		this.observed = [];
	}
	fire()
	{
		this.callback([], this);
	}
}

const page =
{
	scrollY: 0,
	scrollHeight: 0,
	hidden: false,
};

function setTabHidden(hidden: boolean)
{
	page.hidden = hidden;
	document.dispatchEvent(new Event("visibilitychange"));
}

/** Scrolls the way a browser does: never past the bottom of the page. */
function scrollBy(y: number)
{
	page.scrollY = Math.min(y, Math.max(0, page.scrollHeight - window.innerHeight));
	window.dispatchEvent(new Event("scroll"));
}

/** Resizes the document the way a re-render does: a shorter page clamps the scroll. */
function resizePage(scrollHeight: number)
{
	page.scrollHeight = scrollHeight;
	if (page.scrollY > scrollHeight - window.innerHeight) scrollBy(page.scrollY);
	for (const o of observers) if (o.observed.length > 0) o.fire();
}

function liveObservers()
{
	return observers.filter((o) => o.observed.length > 0).map((o) => o.observed);
}

describe("usePreserveScroll", () =>
{
	let scrollTo: ReturnType<typeof vi.fn<(x: number, y: number) => void>>;

	beforeEach(() =>
	{
		observers.length = 0;
		page.scrollY = 0;
		page.scrollHeight = 5000;
		page.hidden = false;
		vi.stubGlobal("ResizeObserver", FakeResizeObserver);
		vi.spyOn(window, "scrollY", "get").mockImplementation(() => page.scrollY);
		vi.spyOn(window, "innerHeight", "get").mockReturnValue(800);
		vi.spyOn(document, "hidden", "get").mockImplementation(() => page.hidden);
		vi.spyOn(document.documentElement, "scrollHeight", "get").mockImplementation(() => page.scrollHeight);
		scrollTo = vi.fn<(x: number, y: number) => void>((_x, y) =>
		{
			scrollBy(y);
		});
		window.scrollTo = scrollTo as unknown as typeof window.scrollTo;
	});

	afterEach(() =>
	{
		cleanup();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("scrolls back once the page that collapsed during a tab switch is tall enough again", () =>
	{
		render(<Page />);
		scrollBy(3000);

		setTabHidden(true);
		setTabHidden(false);
		resizePage(400);
		resizePage(2000);
		expect(
			{
				scrollY: page.scrollY,
				calls: scrollTo.mock.calls,
				observing: liveObservers(),
			},
		).toEqual(
			{
				scrollY: 0,
				calls: [],
				observing: [[document.documentElement]],
			},
		);

		resizePage(3800);
		resizePage(2000);
		resizePage(5000);
		expect(
			{
				scrollY: page.scrollY,
				calls: scrollTo.mock.calls,
				observing: liveObservers(),
			},
		).toEqual(
			{
				scrollY: 3000,
				calls: [
					[0, 3000],
					[0, 3000],
				],
				observing: [[document.documentElement]],
			},
		);
	});

	it("stops restoring at the user's first gesture and saves where they scroll to", () =>
	{
		render(<Page />);
		scrollBy(3000);

		setTabHidden(true);
		setTabHidden(false);
		resizePage(400);
		window.dispatchEvent(new Event("pointerdown"));
		resizePage(5000);
		scrollBy(100);
		expect(
			{
				scrollY: page.scrollY,
				calls: scrollTo.mock.calls,
				observing: liveObservers(),
			},
		).toEqual(
			{
				scrollY: 100,
				calls: [],
				observing: [],
			},
		);

		setTabHidden(true);
		setTabHidden(false);
		resizePage(400);
		resizePage(5000);
		expect(scrollTo.mock.calls).toEqual([[0, 100]]);
	});

	it("keeps the saved position through a collapse while hidden and a second hide before the page grew back", () =>
	{
		render(<Page />);
		scrollBy(3000);

		setTabHidden(true);
		resizePage(400);
		setTabHidden(false);
		setTabHidden(true);
		setTabHidden(false);
		resizePage(5000);
		expect(
			{
				scrollY: page.scrollY,
				calls: scrollTo.mock.calls,
			},
		).toEqual(
			{
				scrollY: 3000,
				calls: [[0, 3000]],
			},
		);
	});

	it("does nothing at the top of the page and disconnects on unmount", () =>
	{
		const {unmount} = render(<Page />);
		setTabHidden(true);
		setTabHidden(false);
		expect(observers).toEqual([]);

		scrollBy(3000);
		setTabHidden(true);
		setTabHidden(false);
		expect(liveObservers()).toEqual([[document.documentElement]]);
		unmount();
		expect(
			{
				calls: scrollTo.mock.calls,
				observing: liveObservers(),
			},
		).toEqual(
			{
				calls: [],
				observing: [],
			},
		);
	});
});
