import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const client=new Client({name:"authorized-checkout-206-diagnostics",version:"1.0.0"});
await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve("dist/mcp/main.js")],cwd:resolve("."),stderr:"pipe",env:{
  ...process.env as Record<string,string>,GPM_MCP_API_VERSION:"v3",GPM_MCP_PORT:"19995",
  GPM_MCP_FULL_CONTROL:"true",GPM_MCP_TRUSTED_INPUT:"false",GPM_MCP_ALLOW_BROWSER_LIFECYCLE:"false",
  GPM_MCP_ALLOWED_ORIGINS:"[]",GPM_MCP_CONCURRENCY:"2",GPM_MCP_MAX_SESSIONS:"2",
  GPM_MCP_JOURNAL_PATH:resolve("artifacts/gpm-checkout-206-requests.json")
}}));
console.log(JSON.stringify({stage:"MCP-ready",tools:(await client.listTools()).tools.map(tool=>tool.name)}));
const input=createInterface({input:process.stdin,terminal:false});
try {
  for await (const line of input) {
    if(line==="quit") break;
    try {
      const request=JSON.parse(line);
      if(request.args.profileId!=="a107a3c5-30c4-40a1-a7ca-8cdb7fc5af33") throw new Error("Wrong profile");
      const result=await client.callTool({name:request.name,arguments:request.args});
      console.log(JSON.stringify({id:request.id,output:result.structuredContent}).replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,"[redacted-email]"));
    } catch { console.log(JSON.stringify({error:"MCP request failed; inspect state before retry"})); }
  }
} finally { input.close(); await client.close(); }
