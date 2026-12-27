import { test, expect, openBoxes } from "./fixtures";

test.use({ allowedBrowserErrors: /status of 404/ });

const memoryRow = async (page: Parameters<typeof openBoxes>[0]) =>
	(await openBoxes(page)).getByRole("listitem").filter({ hasText: "Memory" });

test("a tab that boots a build the server replaced reloads into the current one", async ({ page }) => {
	let stale = true;
	await page.route("**/boxes/memory/client.js?v=*", (route) => (stale ? route.fulfill({ status: 404 }) : route.fallback()));
	await page.route("**/assets/index-*.js", (route) => {
		if (route.request().method() !== "HEAD") return route.fallback();
		stale = false;
		return route.fulfill({ status: 404 });
	});
	await page.goto("/");
	const memory = await memoryRow(page);
	await expect(memory).toBeVisible();
	await expect(memory).not.toContainText("Did not load");
	expect(stale).toBe(false);
});

test("the start page revalidates, preloads the first reads and limits its frames", async ({ request }) => {
	const page = await request.get("/");
	expect(page.headers()["cache-control"]).toBe("no-cache");
	expect(page.headers()["content-security-policy"]).toContain("frame-src");
	expect(await page.text()).toContain('<link rel="preload" href="/api/workspace"');
	expect((await request.get("/boxes/memory/client.js")).headers()["cache-control"]).toBe("no-cache");
});

// A name kept across builds lets a cache pair an old build's React with the new page, and every Box hook then throws.
test("the page names each module it shares with Boxes by its content hash", async ({ request }) => {
	const [, map] = /<script type="importmap">(.+?)<\/script>/.exec(await (await request.get("/")).text())!;
	const { imports }: { imports: Record<string, string> } = JSON.parse(map!);
	expect(Object.keys(imports)).toContain("react");
	for (const url of Object.values(imports)) {
		expect(url).toMatch(/^\/assets\/[\w-]+-[\w-]{8}\.js$/);
		expect((await request.get(url)).headers()["cache-control"]).toContain("immutable");
	}
});

test("the page requests each Box's module and stylesheet by the one version it preloads", async ({ page }) => {
	const requested: string[] = [];
	page.on("request", (request) => {
		const { pathname, search } = new URL(request.url());
		if (/^\/boxes\/memory\/client\.(?:js|css)$/.test(pathname)) requested.push(pathname + search);
	});
	await page.goto("/");
	await expect(await memoryRow(page)).toBeVisible();
	const version = new URL(requested[0]!, page.url()).search;
	expect(version).toMatch(/^\?v=\w+$/);
	expect(new Set(requested)).toEqual(new Set([`/boxes/memory/client.js${version}`, `/boxes/memory/client.css${version}`]));
});

test("a Box that fails while the build probe stalls still lets the app render", async ({ page }) => {
	await page.route("**/boxes/memory/client.js?v=*", (route) => route.fulfill({ status: 404 }));
	await page.route("**/assets/index-*.js", (route) => (route.request().method() === "HEAD" ? undefined : route.fallback()));
	await page.goto("/");
	await expect(await memoryRow(page)).toContainText("Did not load");
});
