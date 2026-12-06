import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { handleStatelessMcpRequest } from "./mcpHttp.js";

// A server with one slow tool, so that requests sent together overlap.
function slowServer(): McpServer {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  server.registerTool("echo_slow", { inputSchema: { value: z.string() } }, async ({ value }) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { content: [{ type: "text" as const, text: value }] };
  });
  return server;
}

let http: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve())));

async function start(): Promise<string> {
  const app = express();
  app.use(express.json());
  app.post("/mcp", async (req, res) => {
    try {
      await handleStatelessMcpRequest(slowServer, req, res);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
    }
  });
  http = app.listen(0);
  await new Promise((resolve) => http!.once("listening", resolve));
  return `http://127.0.0.1:${(http!.address() as AddressInfo).port}/mcp`;
}

const call = (url: string, id: number) => fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo_slow", arguments: { value: `call-${id}` } } })
});

describe("handleStatelessMcpRequest", () => {
  it("answers overlapping requests, each with its own result", async () => {
    const url = await start();
    const responses = await Promise.all([1, 2, 3, 4].map((id) => call(url, id)));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const bodies = await Promise.all(responses.map((r) => r.json()));
    expect(bodies.map((b: { id: number; result: { content: Array<{ text: string }> } }) => [b.id, b.result.content[0].text]))
      .toEqual([[1, "call-1"], [2, "call-2"], [3, "call-3"], [4, "call-4"]]);
  });
});
