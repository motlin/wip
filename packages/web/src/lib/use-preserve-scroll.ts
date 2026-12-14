import {useEffect} from "react";

/** Inputs that mean the user is scrolling or navigating themselves. */
const userGestures = ["pointerdown", "wheel", "keydown"] as const;

/**
 * Preserves window scroll position across mobile Chrome tab switches.
 *
 * Returning to a backgrounded tab triggers refetchOnWindowFocus, and a re-render can
 * briefly make the page shorter than the saved position, so the browser clamps the
 * scroll. The hook saves the position when the page hides; when it shows again, a
 * ResizeObserver on the document scrolls back each time the page is tall enough to
 * hold it, until the user's first gesture or the next hide. No timers: the page's
 * height, not a guess at how long the refetch takes, says when to restore.
 */
export function usePreserveScroll()
{
	useEffect(() =>
	{
		const root = document.documentElement;
		let savedY = 0;
		let restoring: ResizeObserver | undefined;

		const restore = () =>
		{
			if (window.scrollY !== savedY && root.scrollHeight >= savedY + window.innerHeight)
				window.scrollTo(0, savedY);
		};

		const stopRestoring = () =>
		{
			restoring?.disconnect();
			restoring = undefined;
		};

		// While hidden or restoring, scroll events are the browser clamping a short page.
		const onScroll = () =>
		{
			if (!restoring && !document.hidden) savedY = window.scrollY;
		};

		const onVisibilityChange = () =>
		{
			if (document.hidden)
			{
				// A restore still waiting keeps its position: the clamped one is not the user's.
				if (!restoring) savedY = window.scrollY;
				stopRestoring();
				return;
			}
			if (savedY <= 0) return;
			restoring = new ResizeObserver(restore);
			restoring.observe(root);
			restore();
		};

		window.addEventListener(
			"scroll",
			onScroll,
			{
				passive: true,
			},
		);
		for (const gesture of userGestures)
			window.addEventListener(
				gesture,
				stopRestoring,
				{
					passive: true,
				},
			);
		document.addEventListener("visibilitychange", onVisibilityChange);

		return () =>
		{
			window.removeEventListener("scroll", onScroll);
			for (const gesture of userGestures) window.removeEventListener(gesture, stopRestoring);
			document.removeEventListener("visibilitychange", onVisibilityChange);
			stopRestoring();
		};
	}, []);
}
