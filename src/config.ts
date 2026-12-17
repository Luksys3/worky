import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as z from "zod";

export interface SetupCommand {
	name: string;
	cwd: string;
	command: string;
}
export interface ProjectConfig {
	baseBranch?: string;
	remote?: string;
	pullRequests?: { enabled?: boolean };
	setup: SetupCommand[];
	teardown?: SetupCommand[];
	issuePatterns?: string[];
	reviewTimeHours?: number;
	/** Shorter review times for PRs with these labels, in working hours. */
	reviewTimeLabels?: Record<string, number>;
}

function issueRegExp(pattern: string): RegExp {
	// A key must stand alone: ABC-12 in "xABC-12" or "ABC-123" is not a match.
	return new RegExp(`(?<![A-Za-z0-9])(?:${pattern})(?![A-Za-z0-9])`, "i");
}

/** The earliest issue key in the text, in upper case, for use as a branch name. */
export function findIssueKey(
	text: string,
	patterns: string[],
): string | undefined {
	let found: RegExpExecArray | undefined;
	for (const pattern of patterns) {
		const match = issueRegExp(pattern).exec(text);
		if (match?.[0] && (!found || match.index < found.index)) found = match;
	}
	return found?.[0].toUpperCase();
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const nonempty = "must be a nonempty string";
const text = () =>
	z
		.string({ error: nonempty })
		.min(1, nonempty)
		.refine(
			(value) => value.trim() !== "" && !value.includes("\0"),
			nonempty,
		);

const workingHoursError =
	"must be a positive number of working hours, up to 1000";
const workingHours = z
	.number({ error: workingHoursError })
	.gt(0, workingHoursError)
	.max(1000, workingHoursError);

const cwd = text()
	// Use portable repository-relative paths, also when this file was written on another OS.
	.refine(
		(cwd) =>
			!path.posix.isAbsolute(cwd) &&
			!path.win32.isAbsolute(cwd) &&
			!cwd.includes("\\") &&
			!cwd.split("/").includes(".."),
		"must be a relative path inside the worktree",
	)
	.default(".")
	.meta({
		description:
			"Directory relative to the new worktree root. Use forward slashes; parent traversal and absolute paths are not allowed.",
	});

const command = (name: string, command: string) =>
	z.strictObject(
		{
			name: text()
				.transform((name) => name.trim())
				.meta({ description: name }),
			cwd,
			command: text().meta({ description: command }),
		},
		{ error: "must be an object with a name and a command" },
	);

/**
 * worky.json. The JSON schema is generated from this (`pnpm schema`) and is
 * strict; parseConfig reads it leniently.
 */
export const configSchema = z.strictObject({
	$schema: z.string().optional(),
	baseBranch: text().optional().meta({
		description:
			"Base branch for new branches. Omit to discover the remote default branch.",
	}),
	remote: text().optional().meta({
		description:
			"Git remote. Omit to use origin, or the first available remote.",
	}),
	setup: z
		.array(
			command(
				"Unique terminal name.",
				"Bash command to run. The terminal stays interactive afterwards.",
			),
			{ error: "must be a list of commands" },
		)
		.optional()
		.meta({
			description:
				"Commands to run in separate interactive terminals, in parallel, after Worky creates a worktree. Omit for no setup.",
		}),
	teardown: z
		.array(
			command(
				"Unique name, shown in the Worky log.",
				"Bash command to run.",
			),
			{ error: "must be a list of commands" },
		)
		.optional()
		.meta({
			description:
				"Commands to run one at a time in the worktree before Worky deletes it, such as dropping its databases. If one fails, Worky asks before deleting the worktree. Omit for no teardown.",
		}),
	issuePatterns: z
		.array(
			text().refine((pattern) => {
				try {
					issueRegExp(pattern);
					return true;
				} catch {
					return false;
				}
			}, "must be a valid regular expression"),
			{ error: "must be a list of regular expressions" },
		)
		.optional()
		.meta({
			description:
				"Regular expressions for issue keys. New T3 Task names the branch after the first key in the task text, matched case-insensitively as a whole word and written in upper case. Without one, or without issuePatterns, T3 names the branch.",
		}),
	reviewTimeHours: workingHours.optional().meta({
		description:
			"Working hours a reviewer has to submit a review. The PR list counts down from the latest direct request for your review, or from marking the PR ready, within your worky.reviews.workingHours. Omit to hide review time.",
	}),
	reviewTimeLabels: z
		.record(z.string(), workingHours, {
			error: "must map label names to working hours",
		})
		.optional()
		.meta({
			description:
				'Review times for PRs with these labels, in working hours, such as {"Urgent": 4}. Label names match case-insensitively; with several, the shortest applies. Other PRs use reviewTimeHours, which must be set.',
		}),
	pullRequests: z
		.strictObject(
			{
				enabled: z
					.boolean({ error: "must be true or false" })
					.optional()
					.meta({
						default: true,
						description:
							"Disable to hide the PR view and sign-in action, cancel active requests, and stop PR loading.",
					}),
			},
			{ error: "must be an object" },
		)
		.optional()
		.meta({ description: "Pull request features for this checkout." }),
});

/** Why `input` doesn't match `schema`, or undefined when it does. */
function check<T>(
	schema: z.ZodType<T>,
	input: unknown,
): { data: T } | { error: string } {
	const result = schema.safeParse(input);
	if (result.success) return { data: result.data };
	const issue = result.error.issues[0]!;
	const at = issue.path
		.map((key) =>
			typeof key === "number" ? `[${key}]` : `.${String(key)}`,
		)
		.join("")
		.replace(/^\./, "");
	const reason =
		issue.code === "unrecognized_keys"
			? `unknown field ${issue.keys.join(", ")}`
			: issue.message;
	return { error: at ? `${at} ${reason}` : reason };
}

/**
 * Reads what it can. A problem never fails the whole file: an unknown field is
 * ignored, an invalid setting is left out, and so is an invalid entry in a list
 * or map, such as a setup command, while the others still apply. A command
 * with a field Worky doesn't know is left out too, rather than run without it.
 * Each problem is added to `problems`.
 */
export function parseConfig(
	value: unknown,
	problems: string[] = [],
): ProjectConfig {
	if (!object(value)) {
		problems.push("worky.json must contain an object; it was ignored.");
		return { setup: [] };
	}
	const ignored = (field: string, reason: string) =>
		problems.push(`${field} was ignored: ${reason}.`);
	const read: Record<string, unknown> = {};
	for (const [key, input] of Object.entries(value)) {
		// Own keys only: "constructor" or "__proto__" must not find inherited properties.
		const field = Object.hasOwn(configSchema.shape, key)
			? configSchema.shape[key as keyof typeof configSchema.shape]
			: undefined;
		if (!field) {
			problems.push(`Unknown field ${key} was ignored.`);
			continue;
		}
		const schema = field.unwrap();
		// Lists, maps and pullRequests keep their valid entries.
		if (schema instanceof z.ZodArray && Array.isArray(input)) {
			const names = new Set<string>();
			read[key] = input.flatMap((item, index) => {
				const result = check(schema.element as z.ZodType, item);
				if ("error" in result) {
					ignored(`${key}[${index}]`, result.error);
					return [];
				}
				// Setup and teardown commands need unique names; the first one stays.
				const name = (result.data as Partial<SetupCommand>).name;
				if (name !== undefined && names.has(name)) {
					ignored(`${key}[${index}]`, `duplicate name ${name}`);
					return [];
				}
				if (name !== undefined) names.add(name);
				return [result.data];
			});
		} else if (
			(schema instanceof z.ZodRecord || schema instanceof z.ZodObject) &&
			object(input)
		)
			read[key] = Object.fromEntries(
				Object.entries(input).flatMap(([name, item]) => {
					const entry =
						schema instanceof z.ZodRecord
							? schema.valueType
							: Object.hasOwn(schema.shape, name)
								? schema.shape[
										name as keyof typeof schema.shape
									]
								: undefined;
					const label =
						schema instanceof z.ZodRecord
							? `${key}["${name}"]`
							: `${key}.${name}`;
					if (!entry) {
						problems.push(`Unknown field ${label} was ignored.`);
						return [];
					}
					const result = check(entry as z.ZodType, item);
					if ("data" in result) return [[name, result.data]];
					ignored(label, result.error);
					return [];
				}),
			);
		else {
			const result = check(field as z.ZodType, input);
			if ("error" in result) ignored(key, result.error);
			else read[key] = result.data;
		}
	}
	const config = read as Omit<ProjectConfig, "setup"> & {
		setup?: SetupCommand[];
		$schema?: string;
	};
	if (config.reviewTimeLabels && config.reviewTimeHours === undefined) {
		ignored("reviewTimeLabels", "it needs a valid reviewTimeHours");
		delete config.reviewTimeLabels;
	}
	const { $schema: _schema, ...rest } = config;
	return { ...rest, setup: config.setup ?? [] };
}

type ConfigProblems = (file: string, problems: string[]) => void;
let reportProblems: ConfigProblems | undefined;
/** Content of each worky.json last reported, so a problem is reported once per change. */
const reported = new Map<string, string>();

/** Receives each worky.json's problems, once per change to the file. */
export function onConfigProblems(handler: ConfigProblems | undefined): void {
	reportProblems = handler;
	reported.clear();
}

/** Never fails: an unreadable or invalid worky.json counts as no configuration. */
export async function readConfig(root: string): Promise<ProjectConfig> {
	const filename = path.join(root, "worky.json");
	let text: string;
	try {
		text = await fs.readFile(filename, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			// A file restored with the same problems is reported again.
			reported.delete(filename);
			return { setup: [] };
		}
		report(filename, `\0${message(error)}`, [
			`Cannot read it, so it was ignored: ${message(error)}`,
		]);
		return { setup: [] };
	}
	const problems: string[] = [];
	let config: ProjectConfig;
	try {
		config = parseConfig(JSON.parse(text), problems);
	} catch (error) {
		config = { setup: [] };
		problems.push(
			`It is not valid JSON, so it was ignored: ${message(error)}`,
		);
	}
	report(filename, text, problems);
	return config;
}

function report(file: string, content: string, problems: string[]): void {
	if (reported.get(file) === content) return;
	reported.set(file, content);
	if (!problems.length) return;
	try {
		reportProblems?.(file, problems);
	} catch {
		// Reporting must never stop Worky from using the configuration.
	}
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function commandDirectory(
	root: string,
	cwd: string,
): Promise<string> {
	const base = await fs.realpath(root);
	const directory = await fs.realpath(path.resolve(base, cwd));
	const relative = path.relative(base, directory);
	if (
		relative.startsWith(".." + path.sep) ||
		relative === ".." ||
		path.isAbsolute(relative) ||
		!(await fs.stat(directory)).isDirectory()
	) {
		throw new Error(`Setup directory must be inside the worktree: ${cwd}`);
	}
	return directory;
}
