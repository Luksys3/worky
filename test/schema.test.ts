import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { schemaFile, workyJsonSchema } from "../src/schema";

test("worky.schema.json is generated from the configuration schema", async () => {
	assert.equal(
		await fs.readFile(schemaFile, "utf8"),
		await workyJsonSchema(),
		"Run pnpm schema to regenerate schema/worky.schema.json.",
	);
});
