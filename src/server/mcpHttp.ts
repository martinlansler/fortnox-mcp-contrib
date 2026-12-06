import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

/**
 * Answer one stateless MCP request over Streamable HTTP with its own server and transport.
 *
 * A server can only be connected to one transport at a time, and the SDK refuses a second
 * connect() while the first is open. Sharing one server between requests therefore fails as
 * soon as two requests overlap, and could mix up responses between clients. So every request
 * gets a fresh server from `createServer`, which is closed again when the response ends.
 */
export async function handleStatelessMcpRequest(
  createServer: () => McpServer,
  req: Request,
  res: Response
): Promise<void> {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
