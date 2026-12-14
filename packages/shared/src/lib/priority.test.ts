import {describe, expect, it} from "vite-plus/test";

import {ProjectRecordSchema} from "./inventory.js";
import {effectivePriority, todoItemKey} from "./priority.js";

describe("effectivePriority", () =>
{
	it("reads medium for an unset repo with no override", () =>
	{
		expect(
			effectivePriority(
				{
					repo: undefined,
					override: undefined,
				},
			),
		).toStrictEqual("medium");
	});

	it("reads the repo's priority when no override is set", () =>
	{
		expect(
			effectivePriority(
				{
					repo: "high",
					override: undefined,
				},
			),
		).toStrictEqual("high");
	});

	it("lets an item override win over its repo", () =>
	{
		expect(
			effectivePriority(
				{
					repo: "high",
					override: "low",
				},
			),
		).toStrictEqual("low");
		expect(
			effectivePriority(
				{
					repo: undefined,
					override: "high",
				},
			),
		).toStrictEqual("high");
	});
});

describe("registry priority field", () =>
{
	const base =
	{
		name: "proj",
		dir: "/tmp/proj",
		template: "typescript",
		kind: "own",
	} as const;

	it("is optional, so an unset repo parses without it", () =>
	{
		expect(ProjectRecordSchema.parse(base)).toStrictEqual(base);
	});

	it("accepts high, medium and low and rejects anything else", () =>
	{
		expect(
			ProjectRecordSchema.parse(
				{
					...base,
					priority: "high",
				},
			),
		).toStrictEqual(
			{
				...base,
				priority: "high",
			},
		);
		expect(
			ProjectRecordSchema.safeParse(
				{
					...base,
					priority: "urgent",
				},
			).success,
		).toStrictEqual(false);
	});
});

describe("todoItemKey", () =>
{
	it("keys a todo by its source file and title", () =>
	{
		expect(
			todoItemKey(
				{
					title: "Ship",
					sourceFile: "a/todo.md",
				},
			),
		).toStrictEqual("a/todo.md\u0000Ship");
	});
});
