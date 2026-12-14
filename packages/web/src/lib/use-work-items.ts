import {useSuspenseQuery, useSuspenseQueries} from "@tanstack/react-query";
import {useMemo} from "react";
import
{
	projectChildrenQueryOptions,
	projectTodosQueryOptions,
	issuesQueryOptions,
	projectItemsQueryOptions,
} from "./queries";
import type
{
	ProjectInfo,
	GitChildResult,
	IssueResult,
	ProjectItemResult,
	TodoItem,
	GitHubIssue,
	GitHubProjectItem,
} from "@wip/shared";
import {mapProjectStatusToCategory} from "@wip/shared/schemas.js";
import type {ProjectChildrenResult} from "./server-fns";

export interface WorkItems
{
	gitChildren: GitChildResult[];
	issues: IssueResult[];
	projectItems: ProjectItemResult[];
	todos: TodoItem[];
}

export function useWorkItems(projects: ProjectInfo[]): WorkItems &
{
	projectCount: number;
}
{
	const childQueries = useSuspenseQueries(
		{
			queries: projects.map((p) => projectChildrenQueryOptions(p.name)),
		},
	);
	const todoQueries = useSuspenseQueries(
		{
			queries: projects.map((p) => projectTodosQueryOptions(p.name)),
		},
	);
	const {data: rawIssues} = useSuspenseQuery(issuesQueryOptions());
	const {data: rawProjectItems} = useSuspenseQuery(projectItemsQueryOptions());

	return useMemo(
		() =>
			buildWorkItems(
				childQueries.map((q) => q.data),
				todoQueries.map((q) => q.data),
				rawIssues,
				rawProjectItems,
				projects,
			),
		[childQueries, todoQueries, rawIssues, rawProjectItems, projects],
	);
}

/**
 * Merges the projects' children, issues, project items and todos into one list each. Projects on one
 * git repo (a nested project and its owner) list the same commits: each sha is kept once, under the
 * first project that lists it, so the queue and kanban show one card per commit. That card may sit
 * under a project the ready buffer does not advance; readyIndex and commitLookup find its buffer row
 * by the bare sha under the owner.
 */
export function buildWorkItems(
	childrenData: ProjectChildrenResult[],
	todosData: TodoItem[][],
	rawIssues: GitHubIssue[],
	rawProjectItems: GitHubProjectItem[],
	projects: ProjectInfo[],
): WorkItems &
{
	projectCount: number;
}
{
	const gitChildren: GitChildResult[] = [];

	const allSubjects = new Set<string>();
	const allPrUrls = new Set<string>();
	const seenShas = new Set<string>();

	for (const data of childrenData)
	{
		if (!Array.isArray(data)) continue;
		for (const child of data)
		{
			if (seenShas.has(child.sha)) continue;
			seenShas.add(child.sha);
			gitChildren.push(child);
			allSubjects.add(child.subject.toLowerCase());
			if (child.prUrl) allPrUrls.add(child.prUrl);
		}
	}

	const allUrls = new Set(allPrUrls);

	const issues: IssueResult[] = [];
	for (const issue of rawIssues)
	{
		if (allPrUrls.has(issue.url)) continue;
		if (allSubjects.has(issue.title.toLowerCase())) continue;
		issues.push(issue);
		allUrls.add(issue.url);
		allSubjects.add(issue.title.toLowerCase());
	}

	const projectItems: ProjectItemResult[] = [];
	for (const item of rawProjectItems)
	{
		if (item.url && allUrls.has(item.url)) continue;
		if (allSubjects.has(item.title.toLowerCase())) continue;
		const category = mapProjectStatusToCategory(item.status);
		if (category === "approved") continue;
		const repoName = item.repository ?? "unknown";
		const matchedProject = projects.find((p) => p.remote.toLowerCase() === repoName.toLowerCase());
		projectItems.push(
			{
				project: matchedProject?.name ?? repoName.split("/").pop() ?? repoName,
				repository: repoName,
				url: item.url,
				number: item.number,
				title: item.title,
				status: item.status,
				type: item.type,
				labels: item.labels,
			},
		);
		allSubjects.add(item.title.toLowerCase());
	}

	const todos: TodoItem[] = [];
	for (const todoList of todosData)
	{
		for (const todo of todoList)
		{
			if (allSubjects.has(todo.title.toLowerCase())) continue;
			allSubjects.add(todo.title.toLowerCase());
			todos.push(todo);
		}
	}

	return {
		gitChildren,
		issues,
		projectItems,
		todos,
		projectCount: projects.length,
	};
}
