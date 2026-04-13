/**
 * wsClient.js — WebSocket connection manager.
 *
 * Handles:
 *   • Initial connection and join handshake
 *   • Automatic reconnection with last-revision replay
 *   • Node rotation: after ROTATE_AFTER failures on one node, tries the next
 *   • Graceful teardown and manual node-switch
 */

export const WS_STATUS = {
  CONNECTING:   'connecting',
  CONNECTED:    'connected',
  RECONNECTING: 'reconnecting',
  FAILED:       'failed',
};

// After this many consecutive failures on the current node, rotate to the next.
const ROTATE_AFTER    = 3;
const RECONNECT_DELAYS = [400, 800, 1_600, 3_200, 5_000]; // ms

/**
 * createWsClient(options) → client
 *
 * options:
 *   nodeUrl          – preferred/initial ws URL (ws://localhost:300X/client)
 *   allNodeUrls      – all WS URLs in the cluster (for rotation)
 *   docId            – document to join
 *   clientName       – display name
 *   onMessage(msg)         – called for every incoming message
 *   onStatusChange(s)      – called with a WS_STATUS value
 *   onNodeChange(url)      – called whenever the active node URL changes
 *   getLastRevision()      – called on reconnect to get the last known revision
 */
export function createWsClient({
  nodeUrl,
  allNodeUrls,
  docId,
  clientName,
  onMessage,
  onStatusChange,
  onNodeChange,
  getLastRevision,
}) {
  const urls = allNodeUrls ?? [nodeUrl];

  // Start on the preferred node.
  let urlIdx            = Math.max(0, urls.indexOf(nodeUrl));
  let attemptsOnCurrent = 0;
  let totalAttempt      = 0;
  let ws                = null;
  let destroyed         = false;
  let reconnectTimer    = null;

  function currentUrl() { return urls[urlIdx]; }

  // ── Connect ────────────────────────────────────────────────────────────────

  function connect() {
    if (destroyed) return;

    onStatusChange(totalAttempt === 0 ? WS_STATUS.CONNECTING : WS_STATUS.RECONNECTING);

    try {
      ws = new WebSocket(currentUrl());
    } catch {
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      // Reset counters on any successful connection.
      attemptsOnCurrent = 0;
      totalAttempt      = 0;
      onStatusChange(WS_STATUS.CONNECTED);
      onNodeChange?.(currentUrl());

      ws.send(JSON.stringify({
        type:         'join',
        docId,
        name:         clientName,
        lastRevision: getLastRevision(),
      }));
    };

    ws.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch { return; }
      onMessage(msg);
    };

    ws.onerror = () => { /* triggers onclose */ };

    ws.onclose = () => {
      if (!destroyed) scheduleReconnect();
      else            onStatusChange(WS_STATUS.FAILED);
    };
  }

  // ── Reconnect with node rotation ───────────────────────────────────────────

  function scheduleReconnect() {
    attemptsOnCurrent++;
    totalAttempt++;

    // After ROTATE_AFTER consecutive failures on this node, move to the next.
    if (attemptsOnCurrent >= ROTATE_AFTER && urls.length > 1) {
      urlIdx            = (urlIdx + 1) % urls.length;
      attemptsOnCurrent = 0;
      console.info(`[wsClient] rotating to ${currentUrl()}`);
      onNodeChange?.(currentUrl()); // let UI show "trying node X…"
    }

    const delay = RECONNECT_DELAYS[Math.min(totalAttempt - 1, RECONNECT_DELAYS.length - 1)];
    onStatusChange(WS_STATUS.RECONNECTING);
    reconnectTimer = setTimeout(connect, delay);
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  function send(msg) {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  /** Immediately switch to a specific node URL (manual switch). */
  function switchTo(url) {
    const idx = urls.indexOf(url);
    if (idx === -1 || url === currentUrl()) return;
    urlIdx            = idx;
    attemptsOnCurrent = 0;
    totalAttempt      = 0;
    clearTimeout(reconnectTimer);
    ws?.close();            // triggers onclose → scheduleReconnect, but we call connect directly
    destroyed = false;      // keep alive
    connect();
  }

  function destroy() {
    destroyed = true;
    clearTimeout(reconnectTimer);
    ws?.close();
  }

  connect();

  return { send, switchTo, destroy, getCurrentUrl: currentUrl };
}