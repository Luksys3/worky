import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	parseConfig,
	readConfig,
	commandDirectory,
	findIssueKey,
	onConfigProblems,
} from "../src/config";
import { git, Worktrees } from "../src/git";
import { fixture } from "./fixture";

/** Parses like Worky does, also returning what was ignored. */
function parsed(value: unknown) {
	const problems: string[] = [];
	return { config: parseConfig(value, problems), problems };
}

/** Asserts that `value` parses to `config` and that one problem matches `problem`. */
function ignores(value: unknown, config: object, problem: RegExp) {
	const result = parsed(value);
	assert.deepEqual(result.config, config);
	assert.equal(result.problems.length, 1, result.problems.join("\n"));
	assert.match(result.problems[0]!, problem);
}

test("accepts arbitrary commands and defaults cwd; leaves out malformed config and escaping paths", () => {
	assert.deepEqual(
		parsed({ setup: [{ name: "API", command: "make prepare" }] }),
		{
			config: {
				setup: [{ name: "API", command: "make prepare", cwd: "." }],
			},
			problems: [],
		},
	);
	for (const value of [null, [], "setup"])
		ignores(value, { setup: [] }, /must contain an object/);
	ignores(
		{ setup: "bad" },
		{ setup: [] },
		/setup was ignored: must be a list of commands/,
	);
	ignores({ baseBranch: "" }, { setup: [] }, /baseBranch/);
	ignores(
		{
			setup: [
				{ name: "A", command: "x" },
				{ name: "A", command: "y" },
			],
		},
		{ setup: [{ name: "A", cwd: ".", command: "x" }] },
		/setup\[1\] was ignored: duplicate name A/,
	);
	for (const cwd of [
		"/tmp",
		"../other",
		"a/../../other",
		"C:\\temp",
		"\\\\server\\share",
		"a\\b",
	])
		ignores(
			{ setup: [{ name: "API", cwd, command: "make" }] },
			{ setup: [] },
			/relative path/,
		);
});

test("an unknown field is ignored and the rest of worky.json still applies", () => {
	ignores(
		{
			futureFeature: true,
			baseBranch: "main",
			setup: [{ name: "A", command: "x" }],
		},
		{ baseBranch: "main", setup: [{ name: "A", cwd: ".", command: "x" }] },
		/Unknown field futureFeature was ignored/,
	);
	// An unknown field in a command may change how it should run, so the command doesn't run.
	const commands = parsed({
		setup: [{ name: "A", command: "x" }],
		teardown: [
			{ name: "Drop", enabled: false, command: "drop databases" },
			{ name: "Typo", cdw: "apps/api", command: "make down" },
			{ name: "Stop", command: "make stop" },
		],
	});
	assert.deepEqual(commands.config, {
		setup: [{ name: "A", cwd: ".", command: "x" }],
		teardown: [{ name: "Stop", cwd: ".", command: "make stop" }],
	});
	assert.equal(commands.problems.length, 2, commands.problems.join("\n"));
	assert.match(
		commands.problems[0]!,
		/teardown\[0\] was ignored: unknown field enabled/,
	);
	assert.match(
		commands.problems[1]!,
		/teardown\[1\] was ignored: unknown field cdw/,
	);
	assert.deepEqual(parsed({ $schema: "./schema.json" }).problems, []);
	// Keys that name inherited properties are unknown fields like any other.
	const prototypeKeys = parsed(
		JSON.parse(
			'{"constructor": 1, "__proto__": 2, "toString": 3, "baseBranch": "main", "pullRequests": {"enabled": false, "__proto__": 1, "constructor": 2}, "reviewTimeHours": 8, "reviewTimeLabels": {"__proto__": 4, "constructor": 1}}',
		),
	);
	assert.deepEqual(prototypeKeys.config, {
		baseBranch: "main",
		pullRequests: { enabled: false },
		reviewTimeHours: 8,
		reviewTimeLabels: JSON.parse('{"__proto__": 4, "constructor": 1}'),
		setup: [],
	});
	assert.deepEqual(prototypeKeys.problems, [
		"Unknown field constructor was ignored.",
		"Unknown field __proto__ was ignored.",
		"Unknown field toString was ignored.",
		"Unknown field pullRequests.__proto__ was ignored.",
		"Unknown field pullRequests.constructor was ignored.",
	]);
});

test("a setting with the wrong type is dropped alone; valid settings next to it still apply", () => {
	ignores(
		{
			baseBranch: "main",
			reviewTimeHours: 8,
			reviewTimeLabels: "Urgent",
			setup: [{ name: "Install", command: "make" }],
			teardown: [{ name: "Databases", command: "make down" }],
		},
		{
			baseBranch: "main",
			reviewTimeHours: 8,
			setup: [{ name: "Install", cwd: ".", command: "make" }],
			teardown: [{ name: "Databases", cwd: ".", command: "make down" }],
		},
		/reviewTimeLabels was ignored: must map label names/,
	);
	ignores(
		{ remote: 3, issuePatterns: ["ABC-\\d+"] },
		{ setup: [], issuePatterns: ["ABC-\\d+"] },
		/remote was ignored: must be a nonempty string/,
	);
});

test("a bad setup or teardown entry is skipped; the good ones still run", () => {
	const value = {
		setup: [
			{ name: "Install", command: "make" },
			{ name: "Broken" },
			"not a command",
			{ name: "Seed", cwd: "apps/api", command: "make seed" },
		],
		teardown: [
			{ name: "Escapes", cwd: "../other", command: "rm -rf data" },
			{ name: "Databases", command: "make down" },
		],
	};
	const result = parsed(value);
	assert.deepEqual(result.config, {
		setup: [
			{ name: "Install", cwd: ".", command: "make" },
			{ name: "Seed", cwd: "apps/api", command: "make seed" },
		],
		teardown: [{ name: "Databases", cwd: ".", command: "make down" }],
	});
	assert.equal(result.problems.length, 3, result.problems.join("\n"));
	assert.match(
		result.problems[0]!,
		/setup\[1\] was ignored: command must be a nonempty string/,
	);
	assert.match(
		result.problems[1]!,
		/setup\[2\] was ignored: must be an object/,
	);
	assert.match(
		result.problems[2]!,
		/teardown\[0\] was ignored: cwd must be a relative path/,
	);
});

test("PR configuration accepts boolean overrides and rejects malformed feature flags", () => {
	for (const enabled of [true, false]) {
		assert.deepEqual(parseConfig({ pullRequests: { enabled } }), {
			setup: [],
			pullRequests: { enabled },
		});
	}
	assert.deepEqual(parseConfig({ pullRequests: {} }), {
		setup: [],
		pullRequests: {},
	});
	for (const pullRequests of [false, null, []])
		ignores(
			{ pullRequests },
			{ setup: [] },
			/pullRequests was ignored: must be an object/,
		);
	for (const enabled of ["false", 0])
		ignores(
			{ pullRequests: { enabled } },
			{ setup: [], pullRequests: {} },
			/pullRequests.enabled/,
		);
	ignores(
		{ pullRequests: { typo: false, enabled: false } },
		{ setup: [], pullRequests: { enabled: false } },
		/Unknown field pullRequests\.typo was ignored/,
	);
});

test("missing config skips setup; explicit config is used; invalid JSON counts as no config", async (t) => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "worky-config-"));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	assert.deepEqual(await readConfig(root), { setup: [] });
	for (const config of [{}, { setup: [] }]) {
		await fs.writeFile(
			path.join(root, "worky.json"),
			JSON.stringify(config),
		);
		assert.deepEqual(await readConfig(root), { setup: [] });
	}
	await fs.writeFile(
		path.join(root, "worky.json"),
		JSON.stringify({
			baseBranch: "main",
			setup: [{ name: "API", command: "make setup" }],
		}),
	);
	assert.deepEqual(await readConfig(root), {
		baseBranch: "main",
		setup: [{ name: "API", cwd: ".", command: "make setup" }],
	});
	const reports: string[][] = [];
	onConfigProblems((file, problems) => {
		assert.equal(file, path.join(root, "worky.json"));
		reports.push(problems);
	});
	t.after(() => onConfigProblems(undefined));
	await fs.writeFile(path.join(root, "worky.json"), "{bad");
	assert.deepEqual(await readConfig(root), { setup: [] });
	assert.deepEqual(await readConfig(root), { setup: [] });
	// Reported once, not on every read.
	assert.equal(reports.length, 1);
	assert.match(reports[0]![0]!, /not valid JSON/);
	await fs.writeFile(
		path.join(root, "worky.json"),
		JSON.stringify({ baseBranch: "main", typo: 1 }),
	);
	assert.deepEqual(await readConfig(root), { baseBranch: "main", setup: [] });
	await readConfig(root);
	// Reported again once the file changes.
	assert.equal(reports.length, 2);
	assert.match(reports[1]![0]!, /Unknown field typo/);
	// Deleted and restored with the same content: reported again.
	await fs.rm(path.join(root, "worky.json"));
	assert.deepEqual(await readConfig(root), { setup: [] });
	await fs.writeFile(
		path.join(root, "worky.json"),
		JSON.stringify({ baseBranch: "main", typo: 1 }),
	);
	await readConfig(root);
	assert.equal(reports.length, 3);
	// A failing handler doesn't stop the configuration from loading.
	onConfigProblems(() => {
		throw new Error("handler failed");
	});
	assert.deepEqual(await readConfig(root), { baseBranch: "main", setup: [] });
	await fs.symlink(path.dirname(root), path.join(root, "outside"));
	await assert.rejects(
		commandDirectory(root, "outside"),
		/inside the worktree/,
	);
	assert.equal(await commandDirectory(root, "."), await fs.realpath(root));
});

test("repository detection resolves a worktree subdirectory and discovers remote default branch", async (t) => {
	const f = await fixture();
	t.after(f.cleanup);
	const repository = await Worktrees.connect({
		...f.service.config,
		repositoryPath: path.join(f.repository, "apps/web"),
		baseBranch: "",
		remote: "",
	});
	assert.equal(repository.config.repositoryPath, f.repository);
	assert.equal(repository.config.baseBranch, "development");
	assert.equal(repository.config.remote, "origin");
	const created = await repository.create("feature/auto");
	const fromWorktree = await Worktrees.connect({
		...repository.config,
		repositoryPath: created.worktree.path,
	});
	assert.equal(fromWorktree.mainPath, f.repository);
});

test("setup comes from the destination branch, including absent and invalid config", async (t) => {
	const f = await fixture();
	t.after(f.cleanup);
	await git(f.repository, ["switch", "-c", "plain"]);
	await git(f.repository, ["rm", "worky.json"]);
	await git(f.repository, ["commit", "-m", "fixture without config"]);
	await git(f.repository, ["switch", "development"]);
	const plain = await f.service.create("plain");
	assert.equal(plain.worktree.state?.setup.status, "skipped");
	assert.deepEqual(plain.worktree.state?.setup.tasks, {});
	await fs.writeFile(path.join(plain.worktree.path, "worky.json"), "{bad");
	await git(plain.worktree.path, ["add", "worky.json"]);
	await git(plain.worktree.path, ["commit", "-m", "invalid fixture config"]);
	await git(f.repository, ["branch", "invalid", "plain"]);
	const invalid = await f.service.create("invalid");
	assert.equal(
		invalid.created,
		true,
		"checkout remains usable when its setup config is invalid",
	);
	// Invalid JSON counts as no config, so there is nothing to set up.
	assert.equal(invalid.worktree.state?.setup.status, "skipped");
	// Uncommitted configuration in the main checkout is never copied to a new worktree.
	await fs.writeFile(
		path.join(f.repository, "worky.json"),
		JSON.stringify({ setup: [{ name: "Wrong branch", command: "false" }] }),
	);
	const normal = await f.service.create("normal");
	assert.deepEqual(Object.keys(normal.worktree.state!.setup.tasks), [
		"web",
		"api",
	]);
});

test("repositories without a remote can create worktrees from their local branch", async (t) => {
	const f = await fixture();
	t.after(f.cleanup);
	await git(f.repository, ["remote", "remove", "origin"]);
	const service = await Worktrees.connect({
		...f.service.config,
		remote: "",
		baseBranch: "",
	});
	assert.equal(service.config.remote, "");
	assert.equal(service.config.baseBranch, "development");
	assert.equal((await service.create("offline")).created, true);
});

test("teardown accepts the same commands as setup and rejects malformed entries", () => {
	assert.deepEqual(
		parseConfig({
			teardown: [{ name: "Databases", cwd: "apps/api", command: "x" }],
		}),
		{
			setup: [],
			teardown: [{ name: "Databases", cwd: "apps/api", command: "x" }],
		},
	);
	ignores(
		{ teardown: "bad" },
		{ setup: [] },
		/teardown was ignored: must be a list of commands/,
	);
	for (const teardown of [
		[{ name: "A" }],
		[{ name: "A", cwd: "../other", command: "x" }],
	])
		ignores({ teardown }, { setup: [], teardown: [] }, /teardown\[0\]/);
	ignores(
		{
			teardown: [
				{ name: "A", command: "x" },
				{ name: "A", command: "y" },
			],
		},
		{ setup: [], teardown: [{ name: "A", cwd: ".", command: "x" }] },
		/teardown\[1\] was ignored: duplicate name A/,
	);
});

test("issue keys name branches: earliest whole-word match, case-insensitive, in upper case", () => {
	const key = (text: string, patterns = ["PLAN-\\d+", "PFM-\\d+"]) =>
		findIssueKey(text, patterns);
	assert.equal(
		key("https://linear.app/simbuka/issue/PLAN-1184/nmb-change-check"),
		"PLAN-1184",
	);
	assert.equal(key("look at plan-1184 please"), "PLAN-1184");
	assert.equal(key("Pfm-12 then PLAN-3"), "PFM-12");
	assert.equal(key("PLAN-3 then PFM-12"), "PLAN-3");
	assert.equal(key("xPLAN-12, PLAN-12a, PLAN-"), undefined);
	assert.equal(key("add a dark mode"), undefined);
	assert.equal(key("PLAN-1", []), undefined);
	assert.equal(key("see ABC-9", ["ABC-\\d+"]), "ABC-9");

	assert.deepEqual(parseConfig({ issuePatterns: ["ABC-\\d+"] }), {
		setup: [],
		issuePatterns: ["ABC-\\d+"],
	});
	assert.deepEqual(parseConfig({ issuePatterns: [] }), {
		setup: [],
		issuePatterns: [],
	});
	ignores({ issuePatterns: "PLAN-\\d+" }, { setup: [] }, /issuePatterns/);
	for (const pattern of ["", 3, "("])
		ignores(
			{ issuePatterns: [pattern, "ABC-\\d+"] },
			{ setup: [], issuePatterns: ["ABC-\\d+"] },
			/issuePatterns\[0\]/,
		);
});

test("reviewTimeHours is a positive number of working hours", () => {
	assert.deepEqual(parseConfig({ reviewTimeHours: 8 }), {
		setup: [],
		reviewTimeHours: 8,
	});
	for (const reviewTimeHours of [0, -1, "8", Infinity, 1001])
		ignores({ reviewTimeHours }, { setup: [] }, /reviewTimeHours/);
});

test("reviewTimeLabels maps labels to working hours", () => {
	assert.deepEqual(
		parseConfig({
			reviewTimeHours: 8,
			reviewTimeLabels: { "U0 (Critical)": 1, "U1 (Urgent)": 4 },
		}),
		{
			setup: [],
			reviewTimeHours: 8,
			reviewTimeLabels: { "U0 (Critical)": 1, "U1 (Urgent)": 4 },
		},
	);
	ignores(
		{ reviewTimeLabels: { Urgent: 4 } },
		{ setup: [] },
		/reviewTimeLabels was ignored: it needs a valid reviewTimeHours/,
	);
	for (const reviewTimeLabels of [[4], "Urgent"])
		ignores(
			{ reviewTimeHours: 8, reviewTimeLabels },
			{ setup: [], reviewTimeHours: 8 },
			/reviewTimeLabels/,
		);
	for (const hours of [0, "4"])
		ignores(
			{
				reviewTimeHours: 8,
				reviewTimeLabels: { Urgent: hours, Critical: 1 },
			},
			{
				setup: [],
				reviewTimeHours: 8,
				reviewTimeLabels: { Critical: 1 },
			},
			/reviewTimeLabels\["Urgent"\]/,
		);
});
