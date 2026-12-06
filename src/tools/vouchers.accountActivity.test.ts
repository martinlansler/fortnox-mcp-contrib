import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../services/api.js", () => ({
  fortnoxRequest: vi.fn(),
  fetchAllPages: vi.fn()
}));

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { registerVoucherTools } from "./vouchers.js";

const request = vi.mocked(fortnoxRequest);
const fetchAll = vi.mocked(fetchAllPages);

async function connectedClient() {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  registerVoucherTools(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

const text = (res: unknown) => (res as { content: Array<{ text: string }> }).content[0].text;

describe("fortnox_account_activity", () => {
  beforeEach(() => {
    request.mockReset();
    fetchAll.mockReset();
    fetchAll.mockResolvedValue({
      items: [{ VoucherSeries: "A", VoucherNumber: 1, TransactionDate: "2026-01-15" }],
      total: 1, pagesFetched: 1, truncated: false
    } as never);
    request.mockResolvedValue({
      Voucher: {
        VoucherSeries: "A", VoucherNumber: 1, TransactionDate: "2026-01-15", Description: "Acme AB office rent",
        VoucherRows: [
          { Account: 6540, Debit: 1000, Credit: 0 },
          { Account: 1930, Debit: 0, Credit: 1000 }
        ]
      }
    } as never);
  });

  it("is listed with all its arguments and their types", async () => {
    const client = await connectedClient();
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === "fortnox_account_activity")!.inputSchema;
    const props = schema.properties as Record<string, { type?: string }>;
    expect(Object.keys(props).sort()).toEqual([
      "account_number", "account_numbers", "account_range", "financial_year", "from_date",
      "include_summary", "max_vouchers", "period", "response_format", "to_date", "voucher_series"
    ]);
    expect(props.account_number.type).toBe("integer");
    expect(props.account_numbers.type).toBe("array");
    expect(props.account_range.type).toBe("object");
    expect(props.financial_year.type).toBe("integer");
    await client.close();
  });

  it("refuses a call without an account filter, before calling Fortnox", async () => {
    const client = await connectedClient();
    const res = await client.callTool({ name: "fortnox_account_activity", arguments: { financial_year: 1 } });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("Must specify at least one of: account_number, account_numbers, or account_range");
    expect(fetchAll).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await client.close();
  });

  it("refuses an empty account_numbers list, before calling Fortnox", async () => {
    const client = await connectedClient();
    const res = await client.callTool({ name: "fortnox_account_activity", arguments: { account_numbers: [] } });
    expect(res.isError).toBe(true);
    expect(fetchAll).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await client.close();
  });

  it("accepts a single account_number", async () => {
    const client = await connectedClient();
    const res = await client.callTool({ name: "fortnox_account_activity", arguments: { account_number: 1930, response_format: "json" } });
    expect(res.isError).toBeFalsy();
    expect(fetchAll).toHaveBeenCalledTimes(1);
    expect(JSON.parse(text(res)).transactions).toEqual([expect.objectContaining({ account: 1930, credit: 1000 })]);
    await client.close();
  });

  it("passes account_numbers and financial_year through to Fortnox", async () => {
    const client = await connectedClient();
    const res = await client.callTool({
      name: "fortnox_account_activity",
      arguments: { account_numbers: [4010, 6540], financial_year: 1, response_format: "json" }
    });
    expect(res.isError).toBeFalsy();
    expect(fetchAll).toHaveBeenCalledWith("/3/vouchers", expect.objectContaining({ financialyear: 1 }),
      expect.any(Function), expect.any(Function), expect.anything());
    expect(request).toHaveBeenCalledWith("/3/vouchers/A/1", "GET", undefined, { financialyear: 1 });
    expect(JSON.parse(text(res)).transactions).toEqual([expect.objectContaining({ account: 6540, debit: 1000 })]);
    await client.close();
  });

  it("sums per account as debit minus credit, rounded to two decimals", async () => {
    fetchAll.mockResolvedValue({
      items: [1, 2, 3].map((n) => ({ VoucherSeries: "A", VoucherNumber: n, TransactionDate: "2026-01-15" })),
      total: 3, pagesFetched: 1, truncated: false
    } as never);
    // 0.1 + 0.2 is 0.30000000000000004 in floating point; the summary must show 0.3.
    const rows: Record<number, Array<{ Account: number; Debit: number; Credit: number }>> = {
      1: [{ Account: 1930, Debit: 0, Credit: 1000 }, { Account: 6540, Debit: 1000, Credit: 0 }],
      2: [{ Account: 1930, Debit: 0.1, Credit: 0 }, { Account: 6540, Debit: 0, Credit: 0.1 }],
      3: [{ Account: 1930, Debit: 0.2, Credit: 0 }, { Account: 6540, Debit: 0, Credit: 0.2 }]
    };
    request.mockImplementation(async (endpoint: string) => {
      const n = Number(endpoint.split("/").pop());
      return { Voucher: { VoucherSeries: "A", VoucherNumber: n, TransactionDate: "2026-01-15", Description: "Acme AB", VoucherRows: rows[n] } } as never;
    });
    const client = await connectedClient();
    const res = await client.callTool({ name: "fortnox_account_activity", arguments: { account_numbers: [1930, 6540], response_format: "json" } });
    const summary = JSON.parse(text(res)).summary;
    expect(summary).toEqual([
      { account: 1930, total_debit: 0.3, total_credit: 1000, net_change: -999.7, transaction_count: 3 },
      { account: 6540, total_debit: 1000, total_credit: 0.3, net_change: 999.7, transaction_count: 3 }
    ]);
    await client.close();
  });

  it("shows a balanced account as exactly 0, and the sign in the markdown table", async () => {
    fetchAll.mockResolvedValue({
      items: [1, 2].map((n) => ({ VoucherSeries: "A", VoucherNumber: n, TransactionDate: "2026-01-15" })),
      total: 2, pagesFetched: 1, truncated: false
    } as never);
    // Debit 0.1 + 0.2 against credit 0.3 is -5.5e-17 in floating point.
    const rows: Record<number, Array<{ Account: number; Debit: number; Credit: number }>> = {
      1: [{ Account: 1930, Debit: 0.1, Credit: 0 }, { Account: 1930, Debit: 0.2, Credit: 0 }, { Account: 2440, Debit: 0, Credit: 0.3 }],
      2: [{ Account: 1930, Debit: 0, Credit: 0.3 }, { Account: 2440, Debit: 0.3, Credit: 0 }]
    };
    request.mockImplementation(async (endpoint: string) => {
      const n = Number(endpoint.split("/").pop());
      return { Voucher: { VoucherSeries: "A", VoucherNumber: n, TransactionDate: "2026-01-15", Description: "Acme AB", VoucherRows: rows[n] } } as never;
    });
    const client = await connectedClient();
    const json = await client.callTool({ name: "fortnox_account_activity", arguments: { account_numbers: [1930], response_format: "json" } });
    const net = JSON.parse(text(json)).summary[0].net_change;
    expect(Object.is(net, 0)).toBe(true);
    const md = text(await client.callTool({ name: "fortnox_account_activity", arguments: { account_number: 1930 } }));
    expect(md).toContain("| Account | Total Debit | Total Credit | Net (Debit − Credit) | Transactions |");
    expect(md).not.toContain("-0,00");
    await client.close();
  });

  it("still rejects an argument of the wrong type", async () => {
    const client = await connectedClient();
    const res = await client.callTool({ name: "fortnox_account_activity", arguments: { account_number: "1930" } });
    expect(res.isError).toBe(true);
    expect(fetchAll).not.toHaveBeenCalled();
    await client.close();
  });
});
