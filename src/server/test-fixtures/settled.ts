export const settled = async (condition: () => boolean, attempts = 2000, delay = 2) => {
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		if (condition()) return;
		await Bun.sleep(delay);
	}
	if (!condition()) throw new Error("The condition never became true.");
};
