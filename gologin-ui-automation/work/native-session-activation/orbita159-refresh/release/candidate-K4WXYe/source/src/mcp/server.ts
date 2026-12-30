import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { GpmMcpController, type ControllerOptions } from "./controller.js";
import { actionSchema, jobSchema, profilesSchema, sessionSchema, snapshotSchema, tabsSchema, networkSchema, McpControlError } from "./contracts.js";
import { JournalUncertainError, JournalWriterBusyError } from "./jobJournal.js";
import { devtoolsSchema, evaluateSchema } from "./devtoolsContracts.js";

export function createGpmMcpServer(options: ControllerOptions = {}) {
  const controller = new GpmMcpController(options);
  const server = new McpServer({ name: "gpm-login-controller", version: "0.3.0" }, { instructions: "Attach profiles by verified profileId; never create/delete profiles. Start/stop disabled by default. Full-control mode supports existing HTTP(S) tabs on all origins. DevTools, Console evaluation and debugger control each require their explicit capabilities. DevTools is a bounded command allowlist, not unrestricted CDP access; source/storage/console results are memory-only and sensitive values are redacted. Screenshots contain unredacted pixels. Tracing observes the verified browser profile, not only one page. Navigation, reload and expiry invalidate diagnostic handles. Caller JavaScript may have side effects only through the explicitly gated gpm_evaluate tool; timeout does not prove execution stopped. Use current profile/session/generation/tab handles and unique requestId; inspect uncertain effects before retrying. Release disconnects without closing browsers. Bound concurrency to two profiles until larger live workloads are verified." });
  const tools = [
    { name: "gpm_profiles", schema: profilesSchema, description: "List GPM profiles without opening browsers or exposing proxy credentials. Names are display labels; target actions by profileId.", readOnly: true },
    { name: "gpm_session", schema: sessionSchema, description: "Attach an existing GPM profile by verified profile directory, browser process, listener and CDP identity. Attach/release require requestId. Profile start/stop are disabled by default; no profile create/delete tool exists. Release disconnects without closing browsers. Held sessions block Electron automation via the shared lock.", readOnly: false },
    { name: "gpm_tabs", schema: tabsSchema, description: "List, create or close tabs in a specific session. Only MCP-created tabs can be closed. Create/close require requestId; tab IDs must come from this tool.", readOnly: false },
    { name: "gpm_snapshot", schema: snapshotSchema, description: "Read bounded DOM and fresh element references. Full-control mode supports existing HTTP(S) tabs on all websites; restricted mode requires owned allowed tabs. Form values and credentials are not returned.", readOnly: true },
    { name: "gpm_network", schema: networkSchema, description: "Full-control mode: start/read/stop a passive bounded Network capture for a verified session tab. Start requires requestId; read/stop require captureId. Captures URL filter and optional method, status, request payload and response, with secrets redacted and no headers. Data stays in memory; no requests are intercepted or replayed. Default filter checkout; use empty filter for all URLs. Timeout stops observation without closing tabs.", readOnly: false },
    { name: "gpm_devtools", schema: devtoolsSchema, description: "Open a bounded DevTools diagnostic on a verified HTTP(S) tab, issue allowlisted DOM/CSS, Sources/Debugger, Application storage, Performance/Memory, Security, Accessibility, Network and Issues commands, read Console/protocol events, or close it. Requires GPM_MCP_DEVTOOLS=true and full-control mode. Open/command require unique requestId; events/close require diagnosticId. Command method and parameters must match the fixed allowlist. Debugger mutations require GPM_MCP_DEBUGGER_CONTROL=true. Storage/cookies stay scoped to the selected page origin. Secrets are redacted; screenshots contain unredacted pixels. Profiling/tracing is instrumented, not passive; tracing covers this browser profile. Navigation/reload/expiry invalidate handles. Large outputs are explicitly bounded; a missing browser-version method returns unsupported. No storage deletion, browser closure, or request interception/replay.", readOnly: false },
    { name: "gpm_evaluate", schema: evaluateSchema, description: "Evaluate caller JavaScript like DevTools Console in an open diagnostic's verified tab. Requires GPM_MCP_EVALUATE=true, DevTools/full-control capability, diagnosticId and unique requestId. Defaults to throw-on-side-effect inspection; allowSideEffects=true can change page state, send requests or cause other effects and must match the user's task authorization. Results are redacted, bounded and memory-only; only dispatch metadata is journaled. A timeout yields uncertain after dispatch and does not guarantee JavaScript stopped. Never automatically retry an uncertain evaluation.", readOnly: false },
    { name: "gpm_action", schema: actionSchema, description: "Navigate, fill, click, select, scroll, wait or gated keypress (e.g. Ctrl+Shift+8). Full-control mode operates existing HTTP(S) tabs on any website. Use explicit tab and current snapshot references. requestId prevents duplicate dispatch. Success requires verification; dispatch without a verified effect returns uncertain. Browser extension shortcut execution must be independently observed.", readOnly: false },
    { name: "gpm_job", schema: jobSchema, description: "Submit/status/cancel version-1 workflows (navigate/wait/snapshot) on explicit profile/tab targets. Profiles run with bounded concurrency and serial per-profile queues. Cancel may leave already-dispatched effects; inspect per-target outcomes.", readOnly: false }
  ] as const;
  for (const tool of tools) {
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: tool.schema,
      annotations: { readOnlyHint: tool.readOnly, destructiveHint: tool.name === "gpm_evaluate" || tool.name === "gpm_devtools", idempotentHint: tool.readOnly, openWorldHint: true }
    }, async (args: unknown) => {
      try {
        const output = await controller.call(tool.name, args);
        if (tool.name === "gpm_devtools" && (args as { method?: string }).method === "Page.captureScreenshot") {
          const result = output.result as { data?: unknown; format?: string } | undefined;
          if (output.status === "success" && typeof result?.data === "string") {
            const { data, ...imageMetadata } = result;
            const structuredContent = { ...output, result: { ...imageMetadata, imageDelivered: true, pixelsRedacted: false } };
            return { content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }, { type: "image" as const, data, mimeType: result.format === "png" ? "image/png" : "image/jpeg" }], structuredContent, isError: false };
          }
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(output) }], structuredContent: output, isError: output.status === "failed" || output.status === "uncertain" };
      } catch (error) {
        const uncertain = error instanceof JournalUncertainError || (error as { code?: string })?.code === "FAILED_UNCERTAIN";
        const code = error instanceof McpControlError || error instanceof JournalWriterBusyError ? error.code : uncertain ? "uncertain_previous_request" : "request_failed";
        const output = { status: uncertain ? "uncertain" : "failed", error: { code, message: error instanceof McpControlError || error instanceof JournalUncertainError || error instanceof JournalWriterBusyError ? error.message : "Request could not be completed. Inspect session state and capability restrictions before issuing a new mutation request." }, retryAllowed: error instanceof JournalWriterBusyError };
        return { content: [{ type: "text" as const, text: JSON.stringify(output) }], structuredContent: output, isError: true };
      }
    });
  }
  return { server, controller };
}

function positiveInteger(name: string, fallback: number, max = 65535): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${name}.`);
  return value;
}

export async function serveGpmMcp(): Promise<void> {
  const version = process.env.GPM_MCP_API_VERSION ?? "v3";
  if (version !== "v3" && version !== "v1") throw new Error("Invalid GPM_MCP_API_VERSION.");
  const allowedOrigins: unknown = JSON.parse(process.env.GPM_MCP_ALLOWED_ORIGINS ?? "[]");
  if (!Array.isArray(allowedOrigins) || allowedOrigins.some(value => typeof value !== "string") || allowedOrigins.length > 50) throw new Error("Invalid GPM_MCP_ALLOWED_ORIGINS.");
  if (process.env.GPM_MCP_ALLOW_BROWSER_LIFECYCLE && process.env.GPM_MCP_ALLOW_BROWSER_LIFECYCLE !== "true" && process.env.GPM_MCP_ALLOW_BROWSER_LIFECYCLE !== "false") throw new Error("Invalid browser lifecycle option.");
  for (const name of ["GPM_MCP_FULL_CONTROL", "GPM_MCP_TRUSTED_INPUT", "GPM_MCP_DEVTOOLS", "GPM_MCP_EVALUATE", "GPM_MCP_DEBUGGER_CONTROL"]) if (process.env[name] && !["true", "false"].includes(process.env[name]!)) throw new Error("Invalid browser capability option.");
  const { server, controller } = createGpmMcpServer({
    apiVersion: version,
    port: positiveInteger("GPM_MCP_PORT", version === "v3" ? 19995 : 9495),
    maxConcurrent: positiveInteger("GPM_MCP_CONCURRENCY", 1, 16),
    maxSessions: positiveInteger("GPM_MCP_MAX_SESSIONS", 2, 16),
    maxQueued: positiveInteger("GPM_MCP_MAX_QUEUED", 50, 1000),
    minFreeMemoryMB: positiveInteger("GPM_MCP_RAM_RESERVE_MB", 2048, 65536),
    journalPath: process.env.GPM_MCP_JOURNAL_PATH,
    lockPath: process.env.GPM_MCP_LOCK_PATH,
    allowedOrigins,
    fixtureNonce: process.env.GPM_MCP_FIXTURE_NONCE,
    fullControl: process.env.GPM_MCP_FULL_CONTROL === "true",
    enableTrustedInput: process.env.GPM_MCP_TRUSTED_INPUT === "true",
    enableDevtools: process.env.GPM_MCP_DEVTOOLS === "true",
    enableEvaluate: process.env.GPM_MCP_EVALUATE === "true",
    enableDebuggerControl: process.env.GPM_MCP_DEBUGGER_CONTROL === "true",
    allowBrowserLifecycle: process.env.GPM_MCP_ALLOW_BROWSER_LIFECYCLE === "true"
  });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try { await controller.shutdown(); }
    finally { await server.close(); }
  };
  process.once("SIGINT", () => { void stop().catch(() => { process.exitCode = 1; }); });
  process.once("SIGTERM", () => { void stop().catch(() => { process.exitCode = 1; }); });
  process.stdin.once("end", () => { void stop().catch(() => { process.exitCode = 1; }); });
  // Codex starts additional clients for discovery and separate chats. Handshakes
  // and read-only calls must not claim the mutation journal's single-writer lease.
  try { await server.connect(new StdioServerTransport()); }
  catch (error) { await controller.shutdown().catch(() => {}); throw error; }
}
