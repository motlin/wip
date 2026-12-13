import {matchesFilters} from "@wip/shared";

/** The projects a command was asked to work on: one named project, or every project the filters pass. */
export interface ProjectSelection
{
	/** The project named on the command line; when given, the only one selected, whatever the filters say. */
	project?: string;
	/** `--include` patterns. */
	include?: string[];
	/** `--exclude` patterns. */
	exclude?: string[];
}

/** Whether `selection` takes the project called `name`. */
export function selectsProject(selection: ProjectSelection, name: string): boolean
{
	if (selection.project) return name === selection.project;
	return matchesFilters(name, selection.include ?? [], selection.exclude ?? []);
}
