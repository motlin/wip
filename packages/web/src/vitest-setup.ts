// jsdom has no window.scrollTo and prints "Not implemented" on every call; TanStack Router's scroll restoration
// (getRouter's scrollRestoration: true) calls it on each navigation in the jsdom route tests.
if (typeof window !== "undefined")
{
	window.scrollTo = () =>
	{
	};
}
