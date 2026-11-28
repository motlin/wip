import {useEffect} from "react";
import {useQueryClient} from "@tanstack/react-query";
import {createServerEventApplier, resyncLoadedProjects} from "./server-events-apply.js";
import {getProjectChildren, getProjectTodos} from "./server-fns.js";
import {ServerEventSchema} from "./server-events-schema.js";
import {clearActiveTasks} from "./server-events-store.js";

/**
 * One EventSource for the whole app. Browsers cap HTTP/1.1 connections at six
 * per origin; five parallel SSE streams starved every mutation POST. This
 * component is transport only: frames are validated against the shared wire
 * contract (server-events-schema) and handed to the single apply-to-cache
 * writer (server-events-apply).
 */
export function ServerEventsProvider({children}: {children: React.ReactNode})
{
	const queryClient = useQueryClient();

	useEffect(() =>
	{
		const applier = createServerEventApplier(queryClient);
		const es = new EventSource("/api/events");
		let opened = false;

		es.addEventListener("open", () =>
		{
			if (opened)
			{
				clearActiveTasks();
				void resyncLoadedProjects(
					queryClient,
					{
						fetchChildren: async (project) =>
							getProjectChildren(
								{
									data:
									{
										project,
									},
								},
							),
						fetchTodos: async (project) =>
							getProjectTodos(
								{
									data:
									{
										project,
									},
								},
							),
					},
				);
			}
			opened = true;
		});

		es.addEventListener("message", (event) =>
		{
			const data: unknown = event.data;
			if (typeof data !== "string") return;
			let raw: unknown;
			try
			{
				raw = JSON.parse(data);
			}
			catch
			{
				return;
			}
			const parsed = ServerEventSchema.safeParse(raw);
			if (!parsed.success) return;
			applier.apply(parsed.data);
		});

		return () =>
		{
			es.close();
			applier.dispose();
		};
	}, [queryClient]);

	return <>{children}</>;
}
