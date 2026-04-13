// ─── Cluster topology ─────────────────────────────────────────────────────────
// All three nodes run on localhost; each gets a unique port.
// Change host values here if you later deploy on separate machines.

export const NODES = [
  { id: 1, host: 'localhost', port: 3001 },
  { id: 2, host: 'localhost', port: 3002 },
  { id: 3, host: 'localhost', port: 3003 },
];

// Identity of this process – set via environment variable when starting.
export const NODE_ID   = parseInt(process.env.NODE_ID ?? '1', 10);
export const PORT      = parseInt(process.env.PORT    ?? '3001', 10);

// ─── Tuning constants ─────────────────────────────────────────────────────────

// How often each node pings its peers (ms).
export const HEARTBEAT_INTERVAL_MS = 1_000;

// A peer is declared FAILED after this many consecutive missed heartbeat ACKs.
export const HEARTBEAT_MISS_LIMIT  = 3;

// Minimum number of nodes (including self) that must ACK an op before it
// is committed and confirmed to the authoring client.
export const QUORUM = 2;

// How long to wait for quorum ACKs before giving up on an in-flight op (ms).
export const QUORUM_TIMEOUT_MS = 5_000;

// How often a recovering node retries connecting to peers (ms).
export const PEER_RECONNECT_MS = 3_000;