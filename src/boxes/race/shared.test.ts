import { expect, test } from "bun:test";
import raceBox from "./logic";
import { raceStatus } from "./shared";
import { fillRaceField, initialRaceSetup } from "./shared-data";
import { ovalMarkup } from "./ui-markup";

const running = { ...initialRaceSetup, raceId: "race-a", phase: "running" as const, slots: fillRaceField([], [], "field") };
/** @approved The same setup with every object's keys in reverse order, as a stored setup and a draft may list them. */
const reordered = <T>(value: T): T =>
	JSON.parse(
		JSON.stringify(value, (_key, inner) =>
			inner instanceof Object && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).reverse()) : inner,
		),
	);

test("a running race takes an Auto change whatever its keys' order, and refuses any other change", () => {
	const previous = reordered(running);
	expect(raceBox.setupError({ ...running, auto: "off" }, previous)).toBeUndefined();
	expect(raceBox.setupError({ ...running, course: { ...running.course, distance: 1600 } }, previous)).toBe(
		"Start a new race to change the course or field.",
	);
});

const standing = (name: string, distance: number) => ({ name, distance, energy: 1, time: 0 });

test("the status follows the first gate still racing once the Runner in gate one leaves", () => {
	const [first, second, third] = running.slots.map(({ name }) => name);
	const status = (standings: ReturnType<typeof standing>[]) =>
		raceStatus(running, { kind: "running", auto: false, state: { raceId: "race-a", stretch: 1, metres: 400, finished: false, standings } });
	expect(status([standing(third!, 420), standing(first!, 410), standing(second!, 400)])).toEndWith("2nd");
	expect(status([standing(third!, 420), standing(second!, 400)])).toEndWith("2nd");
});

test("the finish flag is chequered: squares sharing an edge differ", () => {
	const markup = ovalMarkup(
		(hash) => hash,
		running.course,
		{ raceId: "race-a", stretch: 0, metres: 0, finished: false, standings: [] },
		[],
		new Map(),
	);
	const squares = [...markup.matchAll(/class="(race-oval-flag(?:-alt)?)" x="([-\d.]+)" y="([-\d.]+)"/g)].map(([, shade, x, y]) => ({
		shade,
		x: Number(x),
		y: Number(y),
	}));
	expect(squares).toHaveLength(4);
	for (const a of squares) for (const b of squares) if ((a.x === b.x) !== (a.y === b.y)) expect(a.shade).not.toBe(b.shade);
});
