# Coding Agent Explorer

**Real-time AI Agent Proxy** — Intercept and visualize all communication between Claude Code (or any AI agent) and the LLM API.

```
┌──────────────┐          ┌─────────────────┐          ┌──────────┐
│  Claude Code │  ──────► │  Proxy (:3012)  │  ──────► │  LLM API │
│   (Agent)    │  ◄────── │                 │  ◄────── │          │
└──────────────┘          └────────┬────────┘          └──────────┘
                                   │ WebSocket
                          ┌────────▼────────┐
                          │ Dashboard (:3011)│
                          └─────────────────┘
```

## Features

### HTTP Inspector
- Table view of every proxied request with timing, status, tokens
- Expandable detail rows with tabs: **Request**, **Response**, **Tools**, **SSE Events**, **Meta**
- Full request/response JSON bodies
- SSE event timeline for streaming requests
- Tool use blocks with input parameters
- Cache token tracking (creation + read)
- Color-coded latency and status indicators

### Conversation View
- Chat-style display of each LLM interaction
- System prompt, user messages, assistant responses
- Tool use blocks rendered inline
- Token usage and stop reason per conversation turn

### Live Features
- Real-time WebSocket updates as traffic flows
- Pause/resume live feed
- Filter by keyword, status, streaming type
- Aggregate stats: total tokens, avg latency, error count, tool usage
- Demo mode with realistic simulated traffic

## Quick Start

### 1. Install dependencies
```bash
cd coding-agent-explorer
npm install
```

### 2. Start the proxy
```bash
npm start
```

This starts:
- **Proxy** on `http://localhost:3012` (intercepts LLM API calls)
- **Dashboard** on `http://localhost:3011` (serves the UI + WebSocket)

### 3. Configure your agent

Set the API base URL to point at the proxy instead of directly at Anthropic:

```bash
# For Claude Code
export ANTHROPIC_BASE_URL=http://localhost:3012

# Then run Claude Code as usual
claude
```

### 4. Open the dashboard

Navigate to `http://localhost:3011` in your browser.

Or just open `dashboard.html` directly and click **Demo** to see simulated traffic.

## How It Works

The proxy server:
1. Receives HTTP requests from the AI agent on port 3012
2. Forwards them to `https://api.anthropic.com` unchanged
3. Captures request headers, body, and all metadata
4. For streaming responses, intercepts SSE events in real-time
5. Extracts token usage, tool calls, model info, cache stats
6. Broadcasts everything to connected dashboard clients via WebSocket
7. Returns the original response to the agent unmodified

**The proxy is transparent** — your agent works exactly the same, it just routes through the inspector.

## Configuration

Edit the top of `proxy-server.js` to change:
```javascript
const PROXY_PORT = 3012;      // Agent connects here
const DASHBOARD_PORT = 3011;  // Dashboard served here
const TARGET_API = 'https://api.anthropic.com';  // Forwarding target
```

## Standalone Mode

The `dashboard.html` file works standalone — just open it in any browser and use the **Demo** button to generate simulated traffic. No server required for demo mode.

## License

MIT
