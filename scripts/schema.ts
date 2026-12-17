import * as fs from "node:fs/promises";
import { schemaFile, workyJsonSchema } from "../src/schema";

void (async () => {
	await fs.writeFile(schemaFile, await workyJsonSchema());
	console.log(`Wrote ${schemaFile}`);
})();
