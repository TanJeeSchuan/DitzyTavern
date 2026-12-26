import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../../.scratch");

export function testDirectory(name: string) {
	mkdirSync(root, { recursive: true });
	return mkdtempSync(join(root, name + "-"));
}
