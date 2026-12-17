import * as path from "node:path";
import * as z from "zod";
import { configSchema } from "./config";

export const schemaFile = path.join(
	__dirname,
	"..",
	"schema",
	"worky.schema.json",
);

/** worky.schema.json, generated from configSchema and formatted like the repository. */
export async function workyJsonSchema(): Promise<string> {
	const { $schema, ...generated } = z.toJSONSchema(configSchema, {
		target: "draft-7",
		// The file describes what to write, so defaults are optional fields.
		io: "input",
	});
	const schema = {
		$schema,
		title: "Worky repository configuration",
		...generated,
		// Zod can't express that one field needs another.
		dependencies: { reviewTimeLabels: ["reviewTimeHours"] },
	};
	const prettier = await import("prettier");
	return prettier.format(JSON.stringify(schema), {
		...(await prettier.resolveConfig(schemaFile)),
		filepath: schemaFile,
	});
}
