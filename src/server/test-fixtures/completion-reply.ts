let callNumber = 0;

export const completionReply = (reply: { text: string; finish?: string } | { calls: readonly { name: string; arguments: string }[] }) => {
	const delta =
		"calls" in reply
			? {
					role: "assistant",
					tool_calls: reply.calls.map((tool, index) => ({ index, id: `call_${++callNumber}`, type: "function", function: tool })),
				}
			: { role: "assistant", content: reply.text };
	const chunk = (body: typeof delta | Record<string, never>, finish: string | null) =>
		`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 1, model: "coder-1", choices: [{ index: 0, delta: body, finish_reason: finish }] })}\n\n`;
	const finish = "calls" in reply ? "tool_calls" : (reply.finish ?? "stop");
	return new Response(`${chunk(delta, null)}${chunk({}, finish)}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};
