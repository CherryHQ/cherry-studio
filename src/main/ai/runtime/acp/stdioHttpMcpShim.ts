const SHIM_SOURCE = `
const { createInterface } = require('node:readline');
const url = process.env.CHERRY_MCP_URL;
const token = process.env.CHERRY_MCP_TOKEN;
if (!url || !token) process.exit(1);

let sessionId;
let protocolVersion;
let shuttingDown = false;
let sseController;
let sseStarted = false;
let sseRetryTimer;
const writeLine = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const writeJsonText = (text) => {
  const trimmed = text.trim();
  if (!trimmed) return;
  try {
    writeLine(JSON.parse(trimmed));
  } catch {
    // Drop non-JSON SSE chunks or bodies so the stdio JSON-RPC stream stays valid.
  }
};

const flushSse = async (body, onEvent) => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventData = [];
  const emitEvent = () => {
    if (!eventData.length) return;
    const payload = eventData.join('\\n').trim();
    eventData = [];
    if (payload) {
      if (onEvent) onEvent();
      writeJsonText(payload);
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\\r?\\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (line === '') emitEvent();
      else if (line.startsWith('data:')) eventData.push(line.slice(5).trimStart());
    }
  }
  buffer += decoder.decode();
  for (const line of buffer.split(/\\r?\\n/)) {
    if (line === '') emitEvent();
    else if (line.startsWith('data:')) eventData.push(line.slice(5).trimStart());
  }
  emitEvent();
};

const scheduleSseReconnect = (attempt) => {
  if (shuttingDown || !sessionId || sseRetryTimer) return;
  const delayMs = Math.min(5000, 200 * Math.pow(2, Math.min(attempt, 5)));
  sseRetryTimer = setTimeout(() => {
    sseRetryTimer = undefined;
    void openSseStream(attempt + 1);
  }, delayMs);
  if (typeof sseRetryTimer.unref === 'function') sseRetryTimer.unref();
};

const openSseStream = async (attempt = 0) => {
  if (shuttingDown || !sessionId) return;
  sseController = new AbortController();
  const headers = {
    Authorization: 'Bearer ' + token,
    Accept: 'text/event-stream',
    'MCP-Session-Id': sessionId
  };
  if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion;
  try {
    const res = await fetch(url, { method: 'GET', headers, signal: sseController.signal });
    if (res.status === 405 || res.status === 404 || res.status === 410) return;
    if (!res.ok || !res.body) {
      scheduleSseReconnect(attempt);
      return;
    }
    const connectedAt = Date.now();
    let receivedEvent = false;
    await flushSse(res.body, () => {
      receivedEvent = true;
    });
    if (!shuttingDown) {
      const healthy = receivedEvent || Date.now() - connectedAt >= 5000;
      scheduleSseReconnect(healthy ? 0 : attempt + 1);
    }
  } catch {
    if (!shuttingDown && !sseController.signal.aborted) {
      scheduleSseReconnect(attempt);
    }
  }
};

const maybeStartSse = () => {
  if (sseStarted || shuttingDown || !sessionId) return;
  sseStarted = true;
  void openSseStream(0);
};

const closeRemoteSession = async () => {
  if (!sessionId) return;
  const headers = {
    Authorization: 'Bearer ' + token,
    'MCP-Session-Id': sessionId
  };
  if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    await fetch(url, { method: 'DELETE', headers, signal: controller.signal });
  } catch {
    // Best-effort session cleanup during shutdown.
  } finally {
    clearTimeout(timer);
  }
};

const relay = async (parsed, body, controller) => {
  const headers = {
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  };
  if (sessionId) headers['MCP-Session-Id'] = sessionId;
  // Modern clients start with server/discover and carry the version on each request.
  const requestVersion = parsed.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  if (typeof requestVersion === 'string' && parsed.id !== undefined && typeof parsed.method === 'string') {
    headers['MCP-Protocol-Version'] = requestVersion;
    headers['Mcp-Method'] = parsed.method;
    if (parsed.method === 'tools/call' && typeof parsed.params.name === 'string') headers['Mcp-Name'] = parsed.params.name;
  } else if (protocolVersion && parsed.method !== 'initialize') {
    headers['MCP-Protocol-Version'] = protocolVersion;
  }
  try {
    const res = await fetch(url, { method: 'POST', headers, body, signal: controller && controller.signal });
    const nextSessionId = res.headers.get('mcp-session-id');
    if (nextSessionId) {
      sessionId = nextSessionId;
      maybeStartSse();
    }
    if (!res.ok) {
      if (parsed && parsed.id !== undefined && !cancelledIds.has(parsed.id)) {
        writeLine({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: 'MCP HTTP ' + res.status } });
      }
      return;
    }
    if (res.status === 202 || res.status === 204) return;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('text/event-stream') && res.body) {
      await flushSse(res.body);
    } else if (!(parsed && parsed.id !== undefined && cancelledIds.has(parsed.id))) {
      writeJsonText(await res.text());
    }
  } catch (err) {
    if (controller && controller.signal.aborted) return;
    if (parsed && parsed.id !== undefined && !cancelledIds.has(parsed.id)) {
      writeLine({ jsonrpc: '2.0', id: parsed.id, error: { code: -32000, message: err && err.message ? err.message : String(err) } });
    }
  } finally {
    if (parsed && parsed.id !== undefined) cancelledIds.delete(parsed.id);
    if (controller && inFlight.get(parsed.id) === controller) inFlight.delete(parsed.id);
  }
};

const inFlight = new Map();
const cancelledIds = new Set();
const pending = new Set();
let initialized = Promise.resolve();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;
  if (parsed.method === 'notifications/cancelled') {
    const targetId = parsed.params && parsed.params.requestId;
    if (targetId !== undefined) {
      cancelledIds.add(targetId);
      const controller = inFlight.get(targetId);
      if (controller) controller.abort();
    }
    const cancelTask = initialized.then(() => relay(parsed, trimmed, undefined));
    pending.add(cancelTask);
    cancelTask.finally(() => pending.delete(cancelTask));
    return;
  }
  let controller;
  if (parsed.id !== undefined && typeof parsed.method === 'string') {
    controller = new AbortController();
    inFlight.set(parsed.id, controller);
  }
  let task;
  if (parsed.method === 'initialize') {
    if (parsed.params && typeof parsed.params.protocolVersion === 'string') protocolVersion = parsed.params.protocolVersion;
    task = initialized = relay(parsed, trimmed, controller);
  } else {
    task = initialized.then(() => relay(parsed, trimmed, controller));
  }
  pending.add(task);
  task.finally(() => pending.delete(task));
});
rl.on('close', () => {
  shuttingDown = true;
  if (sseRetryTimer) {
    clearTimeout(sseRetryTimer);
    sseRetryTimer = undefined;
  }
  if (sseController) sseController.abort();
  for (const controller of inFlight.values()) controller.abort();
  Promise.allSettled(pending)
    .then(() => closeRemoteSession())
    .finally(() => process.exit(0));
});
`.trim()

export interface StdioHttpMcpShimConfig {
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

/** Build an ACP stdio MCP server config relaying JSON-RPC and GET SSE notifications to the loopback gateway. */
export function buildStdioHttpMcpShimConfig(url: string, token: string): StdioHttpMcpShimConfig {
  return {
    command: process.execPath,
    args: ['-e', SHIM_SOURCE],
    env: [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'CHERRY_MCP_URL', value: url },
      { name: 'CHERRY_MCP_TOKEN', value: token }
    ]
  }
}
