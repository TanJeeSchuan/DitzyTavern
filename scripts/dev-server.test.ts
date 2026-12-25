import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const server = `
import { appendFileSync, existsSync } from "node:fs";
appendFileSync("pids", process.pid + "\\n");
appendFileSync("log", "start\\n");
process.on("SIGTERM", () => {
	appendFileSync("log", "stopping\\n");
	setInterval(() => existsSync("release") && process.exit(0), 20);
});
setInterval(() => {}, 1000);
`;

test.skipIf(process.platform === "win32")(
	"Box edits during a slow shutdown start one server",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "dev-server-"));
		await mkdir(join(root, "src", "boxes"), { recursive: true });
		await Bun.write(join(root, "src", "server", "index.ts"), server);
		const dev = Bun.spawn(["bun", fileURLToPath(new URL("./dev-server.ts", import.meta.url))], {
			cwd: root,
			stdio: ["ignore", "ignore", "ignore"],
		});
		const log = async () => (await Bun.file(join(root, "log")).text()).trim().split("\n");
		const logged = async (count: number) => {
			for (let attempt = 0; attempt < 400; attempt += 1) {
				if ((await log().catch(() => [])).length >= count) return;
				await Bun.sleep(25);
			}
			throw new Error(`The log never reached ${count} lines.`);
		};
		try {
			await logged(1);
			await Bun.write(join(root, "src", "boxes", "logic.ts"), "1");
			await logged(2);
			await Bun.write(join(root, "src", "boxes", "logic.ts"), "2");
			await Bun.sleep(1000);
			await Bun.write(join(root, "release"), "");
			await logged(3);
			await Bun.sleep(500);
			expect(await log()).toEqual(["start", "stopping", "start"]);
		} finally {
			dev.kill("SIGKILL");
			for (const pid of new Set((await Bun.file(join(root, "pids")).text()).trim().split("\n"))) {
				try {
					process.kill(Number(pid), "SIGKILL");
				} catch {}
			}
			await rm(root, { recursive: true, force: true });
		}
	},
	15_000,
);
