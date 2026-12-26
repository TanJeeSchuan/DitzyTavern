// @approved
//  Local roster avatars. Run with `bun run db:seed:race-avatars`.
// The repository ships no Runner art, so the images come from the gitignored
// `race-avatars/` folder, one file per roster Runner named after it, such as
// `race-avatars/Gold Ship.png`. A Runner that already has an avatar keeps it.
// Each Image is granted to the Race, as an upload through its window is, so
// its frame may display it.

import { existsSync, readdirSync } from "node:fs";
import { join, parse } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { boxReference } from "../src/shared/contract/box";
import { RACE_AVATAR_PREFIX, raceRoster } from "../src/boxes/race/shared-data";
import { uploadImage } from "../src/server/image";
import { openInitializedDatabase } from "../src/server/database/database";
import { boxImageGrantTable, libraryDataTable } from "../src/server/database/schema";

export const RACE_AVATAR_FOLDER = "race-avatars";

export const raceAvatarFiles = () =>
	existsSync(RACE_AVATAR_FOLDER)
		? readdirSync(RACE_AVATAR_FOLDER).flatMap((file) =>
				raceRoster.some(({ name }) => name === parse(file).name) ? [{ name: parse(file).name, path: join(RACE_AVATAR_FOLDER, file) }] : [],
			)
		: [];

if (import.meta.main) {
	const database = openInitializedDatabase();
	try {
		let loaded = 0;
		for (const { name, path } of raceAvatarFiles()) {
			const { hash } = await uploadImage(database, await Bun.file(path).bytes());
			drizzle(database).insert(boxImageGrantTable).values({ box_id: "race", hash }).onConflictDoNothing().run();
			loaded += drizzle(database)
				.insert(libraryDataTable)
				.values({ namespace: boxReference("race"), key: `${RACE_AVATAR_PREFIX}${name}`, value: hash })
				.onConflictDoNothing()
				.returning()
				.all().length;
		}
		console.log(`[seed:race-avatars] loaded ${loaded} avatars from ${RACE_AVATAR_FOLDER}/`);
	} finally {
		database.close();
	}
}
