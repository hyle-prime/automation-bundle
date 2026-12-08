# GPM MCP DevTools

GPM MCP 0.3 adds `gpm_devtools` and `gpm_evaluate` beside the existing seven tools. Connections use the verified profile/session/generation/tab from `gpm_session` and `gpm_tabs`; callers cannot supply a browser websocket or arbitrary CDP target.

## Setup

Enable `GPM_MCP_FULL_CONTROL=true` and `GPM_MCP_DEVTOOLS=true` for diagnostics. `GPM_MCP_EVALUATE=true` separately enables Console JavaScript; `GPM_MCP_DEBUGGER_CONTROL=true` enables pause, stepping and unconditional breakpoints. Browser lifecycle and trusted input remain independent.

After rebuilding with `npm run build`, reconnect the MCP server in its host to load the new tools and environment. An already running MCP process retains old code/settings. No extension update is needed.

## Workflow

1. Attach to an already running GPM profile; list tabs and select the intended HTTP(S) tab.
2. Call `gpm_devtools` with `operation: "open"`, verified target fields and a fresh `requestId`. It returns `diagnosticId`.
3. Use `operation: "command"` with that handle, a fresh `requestId`, an enumerated `method` and its parameters. The tool schema lists the commands. Subsequent node/object/script/cache IDs must come from this diagnostic's results/events.
4. Read `operation: "events"` with an `after` cursor for Console, exceptions, scripts, stylesheets, security, issues and Network events. Enable the relevant domain first, such as `Debugger.enable`, `CSS.enable`, `Network.enable`, `Security.enable` or `Audits.enable`.
5. Close the diagnostic and release the session. Release preserves the browser.

For Console, call `gpm_evaluate` with the target, diagnostic handle, expression and fresh request ID. The default `allowSideEffects=false` uses Chromium throw-on-side-effect inspection. Setting it to true permits actual JavaScript effects and must match the user's requested operation. A timeout is uncertain after dispatch and does not guarantee execution stopped. Duplicate request IDs are not dispatched again.

## Coverage

| DevTools area | Supported operations |
| --- | --- |
| Console | Console messages, exceptions, Runtime events, properties and gated JavaScript evaluation |
| Elements | DOM tree, selectors, attributes, HTML, box model and event listeners |
| Styles | Computed/matched/inline styles and stylesheet text |
| Sources | Scripts/source, search, possible breakpoints, gated pause/resume/stepping and unconditional breakpoints |
| Network | Existing bounded body capture; Network events with sanitized headers, timing/failures, observed request bodies and WebSocket events |
| Application | Current-origin cookies (values hidden), local/session storage, quota, IndexedDB, CacheStorage, resources/app manifest and ServiceWorker events |
| Performance | Metrics, CPU profiles, coverage and timeline trace with fixed categories |
| Memory | Heap usage, DOM counters and heap sampling profiles |
| Security | Security state events when supported by the browser |
| Accessibility | Full/partial accessibility tree |
| Issues | Audits issue events; no Lighthouse audit |
| Screenshot | Bounded viewport JPEG as an MCP image; pixels are not redacted |

The allowlist is in `src/mcp/adapters/devtoolsSession.ts`. Unsupported browser-version commands return an explicit error. This toolkit is not a clone of every DevTools UI operation. Full heap snapshots, arbitrary storage edits/deletion, request replay/interception, conditional breakpoints and browser management commands are not exposed.

## Scope and lifecycle

Diagnostics expire within 120 seconds. Navigation, reload, detach or expiry invalidates handles and retained results. Outputs are capped at 128 KiB per call; retained events are bounded. Oversized source/body results are explicitly truncated or omitted. Cookie values and recognizable credentials are hidden; redaction cannot guarantee discovery of every opaque secret in ordinary text. Screenshots remain visible pixels.

Most diagnostics attach to the selected page. Timeline tracing is browser-wide within the verified profile and may include other tabs; output identifies that scope. Profiling and debugger control affect page execution. Closing cleans up instrumentation started by this connection and preserves tabs.

If a browser-wide trace start loses its acknowledgement, CDP provides no trace owner identifier. The tool reports uncertainty and refuses another start/end until ownership is resolved; it cannot promise cleanup of an unacknowledged trace without risking another client's trace. Inspect that profile before starting another trace.

Browser contents stay in memory. The durable journal stores fingerprints and dispatch/result identifiers, not expressions, source, storage or Console output. Expired results cannot be recovered by replaying their request ID.
