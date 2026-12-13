// Every stream served through subscriptionEvents sends a byte at least this often. Bun closes
// a connection idle for 30 s and proxies close quiet streams, so silence
// spanning several heartbeats tells a client its stream is dead.
export const SSE_HEARTBEAT_MS = 15_000;
