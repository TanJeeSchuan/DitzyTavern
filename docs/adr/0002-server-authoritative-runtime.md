# Put application and generation authority on the server

The server will own conversation state, prompt assembly, generation lifecycles, persistence, and coordination across simultaneously connected clients. Clients issue revisioned HTTP commands and render state published through resumable SSE instead of reproducing SillyTavern's frontend-heavy processing model.

The browser is a thin reactive SPA whose local state is limited to ephemeral presentation concerns. Refreshing a client reconstructs every authoritative Conversation, Revision, Variant, and Generation view from the server.

The client may show a Requested selection, Requested Send or Requested Swipe before the server acknowledges it, so slow acceptance never freezes the writer. Conversation commands from one client run one at a time per Conversation; a failed command reports its own failure while later queued commands still run against their current Revision, keeping any Revision an earlier command produced. Requested state is never sent to the server as anything other than the command that created it.

When multiple clients open the same Conversation, they are synchronized views of one live server-owned state, including any generation in progress and its final result. Conversation and generation state must survive individual client refreshes and disconnects.

Each Conversation permits at most one active target Message at a time. Multiple Generations may run concurrently only to create sibling Variants for that same latest Message from the same prompt snapshot; the server rejects commands that would advance or otherwise mutate Conversation history until every sibling Generation has completed or been stopped.

Generated text is not discarded when a Generation is interrupted. If an interrupted Generation has produced text, the server persists that partial text into the Conversation.

This guarantee applies when the running server observes the interruption, such as cancellation or provider failure. The system will not checkpoint live token output merely to recover partial text after an abrupt server-process failure.

The persisted partial Message is marked as interrupted, but that status is informational: it remains part of prompt history and does not prevent the Conversation from continuing normally.

Every command that mutates a Conversation must include its expected Revision, except deleting the Chat, stopping Generations and starting a Sibling Generation, which act on the Conversation as it stands. The server applies the command atomically only when that Revision is current; otherwise it rejects the stale command so the client can synchronize before retrying. Transient streamed text does not advance the Revision, while durable Message and Generation lifecycle changes do.

The ordinary Send command persists a Message for the human-controlled Participant and immediately starts one Generation; failure to generate does not roll back that Message. A separate Generate command starts a model-controlled Participant Message without first adding a human-controlled Message.

## Transport: revisioned HTTP commands and resumable SSE

Clients will mutate server-owned Conversations through HTTP commands carrying an expected Revision, while server-to-client state changes and Generation output flow through resumable Server-Sent Events. This matches the asymmetric traffic, keeps command validation in ordinary request-response semantics, and avoids designing WebSocket-specific acknowledgement, ordering, and reconnection protocols.

Each SSE event has an ordered event ID. Reconnecting clients may present their last received ID so the server can replay missed events or return current state when replay is unavailable.

The persisted current Conversation state and Revision are authoritative. SSE events are retained only in a bounded replay buffer; when a requested event is unavailable, or after server restart, the client receives a fresh Conversation snapshot rather than replaying a permanent domain-event history.
