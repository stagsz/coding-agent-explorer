/**
 * Coding Agent Explorer — Real-time AI Agent Proxy
 * 
 * This proxy server sits between Claude Code (or any AI agent) and the LLM API.
 * It intercepts, logs, and broadcasts all requests/responses to the web dashboard.
 * 
 * Architecture:
 *   Claude Code  →  Proxy (:3012)  →  Anthropic API (api.anthropic.com)
 *                      ↓
 *               Dashboard (:3011) via WebSocket
 * 
 * Usage:
 *   1. npm install express http-proxy-middleware express-ws cors
 *   2. node proxy-server.js
 *   3. Configure Claude Code to use http://localhost:3012 as the API base URL
 *      (set ANTHROPIC_BASE_URL=http://localhost:3012)
 *   4. Open dashboard.html in your browser
 */

const express = require('express');
const http = require('http');
const https = require('https');
const { WebSocketServer } = require('ws');
const cors = require('cors');
const { createGunzip, createBrotliDecompress, createInflate } = require('zlib');
const path = require('path');
const fs = require('fs');

// === Configuration ===
const PROXY_PORT = 3012;
const DASHBOARD_PORT = 3011;
const TARGET_API = 'https://api.anthropic.com';

// === State ===
let requestLog = [];
let requestIdCounter = 0;
const MAX_LOG_SIZE = 500;

// ============================================================
// DASHBOARD SERVER (serves HTML + WebSocket for live updates)
// ============================================================
const dashApp = express();
const dashServer = http.createServer(dashApp);
const wss = new WebSocketServer({ server: dashServer });

dashApp.use(cors());

// Serve the dashboard HTML
dashApp.get('/', (req, res) => {
  const htmlPath = path.join(__dirname, 'dashboard.html');
  if (fs.existsSync(htmlPath)) {
    res.sendFile(htmlPath);
  } else {
    res.send('<h1>Dashboard HTML not found. Place dashboard.html in the same directory.</h1>');
  }
});

// REST endpoint: get full log history
dashApp.get('/api/log', (req, res) => {
  res.json(requestLog);
});

// REST endpoint: clear log
dashApp.post('/api/clear', (req, res) => {
  requestLog = [];
  broadcast({ type: 'clear' });
  res.json({ ok: true });
});

// WebSocket: broadcast to all connected dashboards
function broadcast(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === 1) client.send(msg);
  });
}

wss.on('connection', (ws) => {
  console.log('[Dashboard] Client connected');
  // Send full history on connect
  ws.send(JSON.stringify({ type: 'history', data: requestLog }));
  ws.on('close', () => console.log('[Dashboard] Client disconnected'));
});

dashServer.listen(DASHBOARD_PORT, () => {
  console.log(`\n  ╔══════════════════════════════════════════════════╗`);
  console.log(`  ║       Coding Agent Explorer — Proxy Server       ║`);
  console.log(`  ╠══════════════════════════════════════════════════╣`);
  console.log(`  ║  Dashboard:  http://localhost:${DASHBOARD_PORT}              ║`);
  console.log(`  ║  Proxy:      http://localhost:${PROXY_PORT}              ║`);
  console.log(`  ║  Target:     ${TARGET_API}       ║`);
  console.log(`  ╠══════════════════════════════════════════════════╣`);
  console.log(`  ║  Set in your agent / Claude Code:               ║`);
  console.log(`  ║  ANTHROPIC_BASE_URL=http://localhost:${PROXY_PORT}       ║`);
  console.log(`  ╚══════════════════════════════════════════════════╝\n`);
});

// ============================================================
// PROXY SERVER (intercepts agent ↔ LLM traffic)
// ============================================================
const proxyApp = express();

// Parse raw body for inspection, but keep it available for forwarding
proxyApp.use((req, res, next) => {
  let body = [];
  req.on('data', chunk => body.push(chunk));
  req.on('end', () => {
    req.rawBody = Buffer.concat(body);
    next();
  });
});

proxyApp.use(cors());

// Intercept ALL requests to the API
proxyApp.all('*', (req, res) => {
  const requestId = ++requestIdCounter;
  const startTime = Date.now();

  // Parse request body
  let requestBody = null;
  try {
    if (req.rawBody && req.rawBody.length > 0) {
      requestBody = JSON.parse(req.rawBody.toString('utf-8'));
    }
  } catch (e) {
    requestBody = req.rawBody ? req.rawBody.toString('utf-8') : null;
  }

  // Extract useful metadata from request
  const isStreaming = requestBody?.stream === true;
  const model = requestBody?.model || null;
  const tools = requestBody?.tools || [];
  const toolNames = tools.map(t => t.name || t.function?.name || 'unknown');
  const messageCount = requestBody?.messages?.length || 0;
  const systemPrompt = requestBody?.system
    ? (typeof requestBody.system === 'string'
      ? requestBody.system.slice(0, 500)
      : JSON.stringify(requestBody.system).slice(0, 500))
    : null;

  // Build the log entry (request phase)
  const entry = {
    id: requestId,
    timestamp: new Date().toISOString(),
    method: req.method,
    path: req.path,
    url: `${TARGET_API}${req.path}`,
    headers: { ...req.headers },
    requestBody,
    model,
    isStreaming,
    tools: toolNames,
    messageCount,
    systemPrompt,
    status: null,
    responseHeaders: null,
    responseBody: null,
    sseEvents: [],
    latencyMs: null,
    inputTokens: null,
    outputTokens: null,
    cacheCreationTokens: null,
    cacheReadTokens: null,
    stopReason: null,
    toolUse: [],
    error: null,
    phase: 'pending',
  };

  // Broadcast request start
  broadcast({ type: 'request_start', data: entry });

  // Forward headers (remove host, adjust for target)
  const fwdHeaders = { ...req.headers };
  delete fwdHeaders['host'];
  delete fwdHeaders['content-length'];
  if (req.rawBody) fwdHeaders['content-length'] = req.rawBody.length;

  // Parse target URL
  const targetUrl = new URL(`${TARGET_API}${req.path}`);

  const options = {
    hostname: targetUrl.hostname,
    port: 443,
    path: targetUrl.pathname + targetUrl.search,
    method: req.method,
    headers: fwdHeaders,
  };

  const proxyReq = https.request(options, (proxyRes) => {
    entry.status = proxyRes.statusCode;
    entry.responseHeaders = { ...proxyRes.headers };

    // Set response headers on client
    Object.entries(proxyRes.headers).forEach(([key, val]) => {
      // Skip encoding since we'll decompress
      if (key.toLowerCase() === 'content-encoding') return;
      if (key.toLowerCase() === 'transfer-encoding') return;
      res.setHeader(key, val);
    });
    res.statusCode = proxyRes.statusCode;

    // Handle decompression
    let stream = proxyRes;
    const encoding = proxyRes.headers['content-encoding'];
    if (encoding === 'gzip') stream = proxyRes.pipe(createGunzip());
    else if (encoding === 'br') stream = proxyRes.pipe(createBrotliDecompress());
    else if (encoding === 'deflate') stream = proxyRes.pipe(createInflate());

    if (isStreaming && proxyRes.statusCode === 200) {
      // SSE streaming: parse and broadcast events in real time
      let buffer = '';
      entry.phase = 'streaming';

      stream.on('data', (chunk) => {
        const text = chunk.toString('utf-8');
        res.write(chunk); // Forward to agent
        buffer += text;

        // Parse SSE events from buffer
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // Keep incomplete line

        let currentEvent = {};
        for (const line of lines) {
          if (line.startsWith('event: ')) {
            currentEvent.event = line.slice(7).trim();
          } else if (line.startsWith('data: ')) {
            const dataStr = line.slice(6).trim();
            try {
              currentEvent.data = JSON.parse(dataStr);
            } catch {
              currentEvent.data = dataStr;
            }

            if (currentEvent.event || currentEvent.data) {
              entry.sseEvents.push({ ...currentEvent, receivedAt: Date.now() - startTime });

              // Extract key data from SSE events
              const evt = currentEvent;
              if (evt.event === 'message_start' && evt.data?.message) {
                entry.model = evt.data.message.model;
                if (evt.data.message.usage) {
                  entry.inputTokens = evt.data.message.usage.input_tokens;
                  entry.cacheCreationTokens = evt.data.message.usage.cache_creation_input_tokens || null;
                  entry.cacheReadTokens = evt.data.message.usage.cache_read_input_tokens || null;
                }
              }
              if (evt.event === 'message_delta' && evt.data?.usage) {
                entry.outputTokens = evt.data.usage.output_tokens;
                entry.stopReason = evt.data.delta?.stop_reason || null;
              }
              if (evt.event === 'content_block_start' && evt.data?.content_block?.type === 'tool_use') {
                entry.toolUse.push({
                  id: evt.data.content_block.id,
                  name: evt.data.content_block.name,
                  input: '',
                });
              }
              if (evt.event === 'input_json_delta' && evt.data?.delta?.partial_json) {
                const lastTool = entry.toolUse[entry.toolUse.length - 1];
                if (lastTool) lastTool.input += evt.data.delta.partial_json;
              }

              // Broadcast SSE event to dashboard
              broadcast({
                type: 'sse_event',
                requestId,
                event: currentEvent,
              });
            }
            currentEvent = {};
          } else if (line.trim() === '') {
            currentEvent = {};
          }
        }
      });

      stream.on('end', () => {
        entry.latencyMs = Date.now() - startTime;
        entry.phase = 'complete';

        // Parse tool use input JSON
        entry.toolUse.forEach(t => {
          try { t.input = JSON.parse(t.input); } catch { /* keep as string */ }
        });

        // Store and broadcast
        storeEntry(entry);
        broadcast({ type: 'request_complete', data: entry });
        res.end();
      });

    } else {
      // Non-streaming: collect full response
      let responseChunks = [];
      stream.on('data', (chunk) => {
        responseChunks.push(chunk);
        res.write(chunk);
      });
      stream.on('end', () => {
        const fullBody = Buffer.concat(responseChunks).toString('utf-8');
        try {
          entry.responseBody = JSON.parse(fullBody);
          // Extract token usage
          if (entry.responseBody.usage) {
            entry.inputTokens = entry.responseBody.usage.input_tokens;
            entry.outputTokens = entry.responseBody.usage.output_tokens;
            entry.cacheCreationTokens = entry.responseBody.usage.cache_creation_input_tokens || null;
            entry.cacheReadTokens = entry.responseBody.usage.cache_read_input_tokens || null;
          }
          entry.stopReason = entry.responseBody.stop_reason || null;
          // Extract tool use from response content
          if (entry.responseBody.content) {
            entry.toolUse = entry.responseBody.content
              .filter(b => b.type === 'tool_use')
              .map(b => ({ id: b.id, name: b.name, input: b.input }));
          }
          if (entry.responseBody.error) {
            entry.error = entry.responseBody.error;
          }
        } catch {
          entry.responseBody = fullBody;
        }
        entry.latencyMs = Date.now() - startTime;
        entry.phase = 'complete';

        storeEntry(entry);
        broadcast({ type: 'request_complete', data: entry });
        res.end();
      });
    }

    stream.on('error', (err) => {
      entry.error = { type: 'stream_error', message: err.message };
      entry.latencyMs = Date.now() - startTime;
      entry.phase = 'error';
      storeEntry(entry);
      broadcast({ type: 'request_error', data: entry });
    });
  });

  proxyReq.on('error', (err) => {
    entry.error = { type: 'proxy_error', message: err.message };
    entry.latencyMs = Date.now() - startTime;
    entry.phase = 'error';
    storeEntry(entry);
    broadcast({ type: 'request_error', data: entry });
    res.statusCode = 502;
    res.end(JSON.stringify({ error: { type: 'proxy_error', message: err.message } }));
  });

  if (req.rawBody && req.rawBody.length > 0) {
    proxyReq.write(req.rawBody);
  }
  proxyReq.end();
});

function storeEntry(entry) {
  requestLog.push(entry);
  if (requestLog.length > MAX_LOG_SIZE) {
    requestLog = requestLog.slice(-MAX_LOG_SIZE);
  }
}

proxyApp.listen(PROXY_PORT, () => {
  console.log(`  [Proxy] Listening on port ${PROXY_PORT}`);
});
