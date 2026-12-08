import { serveGpmMcp } from "./server.js";

serveGpmMcp().catch(() => {
  // Raw third-party errors may contain credentials or browser page content.
  console.error("GPM MCP startup failed. Check runtime limits and local configuration.");
  process.exitCode = 1;
});
