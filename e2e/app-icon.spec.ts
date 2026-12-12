import { test, expect } from "./fixtures";

test("the app icon follows Settings from the desktop rail to the mobile header after reload", async ({ page }) => {
	await page.goto("/");
	const rail = page.getByRole("img", { name: "DitzyTavern" });
	const tab = page.locator('head link[rel="icon"]');
	await expect(rail).toHaveAttribute("src", "/icons/foxtail.svg");
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByRole("radio", { name: "Dog Ear" }).click();
	await expect(rail).toHaveAttribute("src", "/icons/dog-ear.svg");
	await expect(tab).toHaveAttribute("href", "/icons/dog-ear.svg");

	await page.setViewportSize({ width: 390, height: 844 });
	await page.reload();
	const menu = page.getByRole("button", { name: "Open navigation" });
	await expect(menu.locator("img")).toHaveAttribute("src", "/icons/dog-ear.svg");
	await expect(tab).toHaveAttribute("href", "/icons/dog-ear.svg");
	await menu.click();
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await expect(page.getByRole("radio", { name: "Dog Ear" })).toBeChecked();
});
