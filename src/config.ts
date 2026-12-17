import * as fs from "node:fs/promises";
import * as path from "node:path";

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

function string(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim() || value.includes("\0"))
		throw new Error(`${field} must be a nonempty string.`);
	return value;
}

const fields = [
	"$schema",
	"baseBranch",
	"remote",
	"pullRequests",
	"setup",
	"teardown",
	"issuePatterns",
	"reviewTimeHours",
	"reviewTimeLabels",
];

/**
 * Reads what it can. A problem never fails the whole file: an unknown field is
 * ignored, and an invalid setting or command is left out. Each problem is added
 * to `problems`.
 */
export function parseConfig(
	value: unknown,
	problems: string[] = [],
): ProjectConfig {
	const config: ProjectConfig = { setup: [] };
	if (!object(value)) {
		problems.push("worky.json must contain an object; it was ignored.");
		return config;
	}
	// Runs one setting's parser; a failure drops only that setting.
	const read = (parse: () => void) => {
		try {
			parse();
		} catch (error) {
			problems.push(
				`${error instanceof Error ? error.message : String(error)} It was ignored.`,
			);
		}
	};
	for (const key of Object.keys(value))
		if (!fields.includes(key))
			problems.push(`Unknown field ${key} was ignored.`);
	if (value.baseBranch !== undefined)
		read(
			() => (config.baseBranch = string(value.baseBranch, "baseBranch")),
		);
	if (value.remote !== undefined)
		read(() => (config.remote = string(value.remote, "remote")));
	if (value.pullRequests !== undefined)
		read(() => {
			const pullRequests = value.pullRequests;
			if (!object(pullRequests))
				throw new Error("pullRequests must be an object.");
			for (const key of Object.keys(pullRequests))
				if (key !== "enabled")
					problems.push(
						`Unknown field pullRequests.${key} was ignored.`,
					);
			config.pullRequests = {};
			read(() => {
				const enabled = pullRequests.enabled;
				if (enabled === undefined) return;
				if (typeof enabled !== "boolean")
					throw new Error("pullRequests.enabled must be a boolean.");
				config.pullRequests = { enabled };
			});
		});
	if (value.setup !== undefined)
		read(() => (config.setup = parseCommands(value.setup, "setup", read)));
	if (value.teardown !== undefined)
		read(
			() =>
				(config.teardown = parseCommands(
					value.teardown,
					"teardown",
					read,
				)),
		);
	if (value.issuePatterns !== undefined)
		read(() => {
			if (!Array.isArray(value.issuePatterns))
				throw new Error("issuePatterns must be an array of strings.");
			config.issuePatterns = [];
			value.issuePatterns.forEach((pattern, index) =>
				read(() => {
					const label = `issuePatterns[${index}]`;
					string(pattern, label);
					try {
						issueRegExp(pattern);
					} catch {
						throw new Error(
							`${label} is not a valid regular expression.`,
						);
					}
					config.issuePatterns!.push(pattern);
				}),
			);
		});
	if (value.reviewTimeHours !== undefined)
		read(
			() =>
				(config.reviewTimeHours = workingHours(
					value.reviewTimeHours,
					"reviewTimeHours",
				)),
		);
	if (value.reviewTimeLabels !== undefined)
		read(() => {
			const labels = value.reviewTimeLabels;
			if (config.reviewTimeHours === undefined)
				throw new Error(
					"reviewTimeLabels needs a valid reviewTimeHours.",
				);
			if (!object(labels))
				throw new Error(
					"reviewTimeLabels must map label names to working hours.",
				);
			config.reviewTimeLabels = {};
			for (const [label, hours] of Object.entries(labels))
				read(
					() =>
						(config.reviewTimeLabels![label] = workingHours(
							hours,
							`reviewTimeLabels["${label}"]`,
						)),
				);
		});
	return config;
}

function workingHours(value: unknown, field: string): number {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value <= 0 ||
		value > 1000
	)
		throw new Error(`${field} must be a positive number of working hours.`);
	return value;
}

/** Valid commands only; an invalid one is left out and the others still run. */
function parseCommands(
	value: unknown,
	field: string,
	read: (parse: () => void) => void,
): SetupCommand[] {
	if (!Array.isArray(value))
		throw new Error(`${field} must be an array of commands.`);
	const names = new Set<string>();
	const commands: SetupCommand[] = [];
	value.forEach((entry, index) =>
		read(() => {
			const label = `${field}[${index}]`;
			if (!object(entry)) throw new Error(`${label} must be an object.`);
			const name = string(entry.name, `${label}.name`).trim();
			if (names.has(name))
				throw new Error(`Duplicate ${field} command name: ${name}.`);
			const cwd =
				entry.cwd === undefined
					? "."
					: string(entry.cwd, `${label}.cwd`);
			// Use portable repository-relative paths, also when this file was written on another OS.
			if (
				path.posix.isAbsolute(cwd) ||
				path.win32.isAbsolute(cwd) ||
				cwd.includes("\\") ||
				cwd.split("/").includes("..")
			)
				throw new Error(
					`${label}.cwd must be a relative path inside the worktree.`,
				);
			const command = string(entry.command, `${label}.command`);
			// A field Worky doesn't know may change how the command should run,
			// such as a misspelled cwd, so the command is left out rather than run.
			const unknown = Object.keys(entry).find(
				(key) => !["name", "cwd", "command"].includes(key),
			);
			if (unknown)
				throw new Error(
					`${label} has unknown field ${unknown}, so it doesn't run.`,
				);
			names.add(name);
			commands.push({ name, cwd, command });
		}),
	);
	return commands;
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
