import { describe, expect, test } from "bun:test";
import { monitorSseActivity } from "./sse-activity";

const encoder = new TextEncoder();

function responseFromChunks(chunks: readonly string[]): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		}),
		{
			status: 207,
			statusText: "Multi-Status",
			headers: { "content-type": "text/event-stream", "x-test": "preserved" },
		},
	);
}

async function observe(source: readonly string[]) {
	let activityCount = 0;
	const monitored = monitorSseActivity(responseFromChunks(source), {
		onActivity: () => {
			activityCount += 1;
		},
		onReadFailure: () => {},
		signal: new AbortController().signal,
	});
	expect(await monitored.text()).toBe(source.join(""));
	return { monitored, activityCount };
}

describe("SSE activity monitor", () => {
	test("passes through bytes and treats comment pings and terminal frames as activity", async () => {
		const { monitored, activityCount } = await observe([
			": keep-alive\r\n",
			"\r\n",
			`data: ${JSON.stringify({
				choices: [{ delta: { content: "Visible" }, finish_reason: null }],
			})}\r\n\r\n`,
			"data: [DONE]\r\n\r\n",
		]);
		expect(monitored.status).toBe(207);
		expect(monitored.statusText).toBe("Multi-Status");
		expect(monitored.headers.get("x-test")).toBe("preserved");
		expect(activityCount).toBe(3);
	});

	test("buffers CRLF-delimited frames and ignores malformed or empty data", async () => {
		const { activityCount } = await observe([
			"data: {not-json}\r\n",
			"\r\n",
			`data: ${JSON.stringify({
				choices: [{ delta: { reasoning_content: "Thinking" }, finish_reason: null }],
			})}\r\n\r\n`,
			`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: null }] })}\r\n\r\n`,
			"event: ping\r\ndata:\r\n\r\n",
		]);
		expect(activityCount).toBe(1);
	});

	test("counts only recognizable, well-typed activity fields", async () => {
		const { activityCount } = await observe([
			`data: ${JSON.stringify({ choices: [{ delta: { content: 42 } }] })}\r\n\r\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { reasoning: false } }] })}\r\n\r\n`,
			`data: ${JSON.stringify({ usage: {} })}\r\n\r\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { reasoning_details: { type: "reasoning" } } }] })}\r\n\r\n`,
		]);
		expect(activityCount).toBe(2);
	});

	test("reads activity from the first choice only, ignoring empty and later choices", async () => {
		const { activityCount } = await observe([
			`data: ${JSON.stringify({ choices: [] })}\r\n\r\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\r\n\r\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: "Hi" } }, { delta: { role: "assistant" } }] })}\r\n\r\n`,
		]);
		expect(activityCount).toBe(1);
	});

	test("cancels the underlying reader when the signal aborts", async () => {
		let cancelled = false;
		let resolveCancelled: (() => void) | undefined;
		const cancelledPromise = new Promise<void>((resolve) => {
			resolveCancelled = resolve;
		});
		const source = new ReadableStream<Uint8Array>({
			cancel() {
				cancelled = true;
				resolveCancelled?.();
			},
		});
		const controller = new AbortController();
		monitorSseActivity(new Response(source), {
			onActivity: () => {},
			onReadFailure: () => {},
			signal: controller.signal,
		});

		controller.abort();
		await cancelledPromise;
		expect(cancelled).toBe(true);
	});

	test("survives an abort that already errored the body, as fetch does, and hands the consumer the abort", async () => {
		let unhandled = 0;
		const record = () => {
			unhandled += 1;
		};
		process.on("unhandledRejection", record);
		try {
			const controller = new AbortController();
			const source = new ReadableStream<Uint8Array>({
				start(stream) {
					controller.signal.addEventListener("abort", () => stream.error(controller.signal.reason), { once: true });
				},
			});
			const monitored = monitorSseActivity(new Response(source), {
				onActivity: () => {},
				onReadFailure: () => {},
				signal: controller.signal,
			});
			const read = monitored.body!.getReader().read();

			controller.abort();
			await expect(read).rejects.toMatchObject({ name: "AbortError" });
			await Bun.sleep(0);
			expect(unhandled).toBe(0);
		} finally {
			process.off("unhandledRejection", record);
		}
	});
});
