import { spyOn } from "bun:test";

export const stubCpuClock = (msPerReading: number) => {
	let user = 0;
	const clock = spyOn(process, "threadCpuUsage").mockImplementation(() => ({ user: (user += msPerReading * 1000), system: 0 }));
	return { [Symbol.dispose]: () => clock.mockRestore() };
};
