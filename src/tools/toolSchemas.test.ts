import { describe, it, expect } from "vitest";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

// The field names of a tool's zod input schema, looking through wrappers such as .refine().
function zodFieldNames(schema: unknown): string[] {
  let s = schema as z.ZodTypeAny | Record<string, z.ZodTypeAny> | undefined;
  if (!s) return [];
  if (!(s instanceof z.ZodType)) return Object.keys(s);
  // zod 3 wraps a refined schema in ZodEffects; zod 4 has no such class and keeps it a ZodObject.
  const Effects = (z as unknown as { ZodEffects?: new (...a: never[]) => { innerType(): z.ZodTypeAny } }).ZodEffects;
  while (Effects && s instanceof Effects) s = (s as unknown as { innerType(): z.ZodTypeAny }).innerType();
  return s instanceof z.ZodObject ? Object.keys(s.shape) : [];
}

// Registers every tool module (every register* export in src/tools) on one server, the way the
// entry points do, and records the zod schema each tool was registered with.
async function serverWithAllTools() {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  const zodSchemas = new Map<string, unknown>();
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: { inputSchema?: unknown }, cb: never) => {
    zodSchemas.set(name, config.inputSchema);
    return register(name, config as never, cb);
  }) as typeof server.registerTool;

  const dir = fileURLToPath(new URL(".", import.meta.url));
  const modules = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  for (const file of modules) {
    const mod = await import(/* @vite-ignore */ `./${file}`);
    for (const [name, fn] of Object.entries(mod)) {
      if (name.startsWith("register") && typeof fn === "function") (fn as (s: McpServer) => void)(server);
    }
  }
  return { server, zodSchemas };
}

describe("listed tool input schemas", () => {
  it("lists exactly the arguments each tool's zod schema declares", async () => {
    const { server, zodSchemas } = await serverWithAllTools();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.length).toBe(zodSchemas.size);

    const broken = tools.flatMap((tool) => {
      const fields = zodFieldNames(zodSchemas.get(tool.name));
      const listed = Object.keys(tool.inputSchema.properties ?? {});
      return [...fields].sort().join() === [...listed].sort().join() ? [] : [tool.name];
    });
    expect(broken).toEqual([]);

    await client.close();
  });
});
