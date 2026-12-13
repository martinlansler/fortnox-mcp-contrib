import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../services/api.js", () => ({
  fortnoxRequest: vi.fn(),
  fetchAllPages: vi.fn()
}));

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { registerVoucherTools, fetchVoucherDetails, incompleteMessage, VOUCHER_RETRY_DELAY_MS } from "./vouchers.js";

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

describe("reading vouchers in full", () => {
  const voucher = (series: string, n: number) => ({
    Voucher: {
      VoucherSeries: series, VoucherNumber: n, TransactionDate: "2026-01-15", Description: "Acme AB",
      VoucherRows: [{ Account: 2440, Debit: 100, Credit: 0 }, { Account: 1930, Debit: 0, Credit: 100 }]
    }
  });
  const list = [{ VoucherSeries: "D", VoucherNumber: 1 }, { VoucherSeries: "E", VoucherNumber: 1 }, { VoucherSeries: "E", VoucherNumber: 2 }];
  const rateLimited = () => new Error("Rate limit exceeded. Fortnox allows 25 requests per 5 seconds.");
  // Fails each listed voucher `failures` times, then answers.
  const fortnox = (failures: Record<string, number>) => {
    const left = { ...failures };
    request.mockImplementation(async (endpoint: string) => {
      const m = endpoint.match(/^\/3\/vouchers\/(\w+)\/(\d+)$/);
      if (!m) throw new Error(`unexpected ${endpoint}`);
      const key = `${m[1]}${m[2]}`;
      if ((left[key] ?? 0) > 0) { left[key]--; throw rateLimited(); }
      return voucher(m[1], Number(m[2])) as never;
    });
  };

  beforeEach(() => {
    request.mockReset();
    fetchAll.mockReset();
    vi.useRealTimers();
  });

  it("reads a voucher again after a pause when the first read fails", async () => {
    fortnox({ E1: 1 });
    const waits: number[] = [];
    const res = await fetchVoucherDetails(list, 1, async (ms) => { waits.push(ms); });
    expect(res.failed).toEqual([]);
    expect(res.vouchers.map((v) => `${v.VoucherSeries}${v.VoucherNumber}`).sort()).toEqual(["D1", "E1", "E2"]);
    expect(waits).toEqual([VOUCHER_RETRY_DELAY_MS]);
  });

  it("reports a voucher that fails twice instead of leaving it out", async () => {
    fortnox({ E2: 2 });
    const res = await fetchVoucherDetails(list, 1, async () => {});
    expect(res.vouchers).toHaveLength(2);
    expect(res.failed).toEqual([{ voucher: "E2", error: expect.stringMatching(/Rate limit exceeded/) }]);
  });

  it("names every different error, and suggests trying again only for a temporary one", () => {
    const limited = incompleteMessage([
      { voucher: "E1", error: "Rate limit exceeded." }, { voucher: "E2", error: "Rate limit exceeded." }]);
    expect(limited).toBe("Could not read 2 voucher(s) (E1, E2): Rate limit exceeded. " +
      "The answer would leave them out, so none is given. Try again in a moment.");
    const missing = incompleteMessage([
      { voucher: "E1", error: "Resource not found." }, { voucher: "E2", error: "The response has no voucher." }]);
    expect(missing).toMatch(/Resource not found\. \/ The response has no voucher\. .*Check that the vouchers still exist/);
    expect(missing).not.toMatch(/Try again/);
  });

  it("shows an error repeated on many vouchers once, without its endpoint, and at most three", () => {
    const many = Array.from({ length: 150 }, (_, i) => ({
      voucher: `E${i + 1}`,
      error: `[/3/vouchers/E/${i + 1}] Rate limit exceeded. Fortnox allows 25 requests per 5 seconds.`
    }));
    const msg = incompleteMessage(many);
    expect(msg.match(/Rate limit exceeded/g)).toHaveLength(1);
    expect(msg).not.toContain("[/3/vouchers");
    expect(msg).toMatch(/^Could not read 150 voucher\(s\) \(E1, .*E10, \.\.\.\): Rate limit exceeded\./);
    expect(msg).toMatch(/Try again in a moment\.$/);
    const varied = incompleteMessage(["A", "B", "C", "D", "E"].map((e, i) => ({ voucher: `D${i}`, error: `Error ${e}.` })));
    expect(varied).toContain("Error A. / Error B. / Error C. (and 2 other errors). The answer");
  });

  it("ends the error list with a full stop, and says '1 other error'", () => {
    const four = incompleteMessage(["A", "B", "C", "D"].map((e, i) => ({ voucher: `D${i}`, error: `[/3/vouchers/D/${i}] API error 409: Error ${e}` })));
    expect(four).toContain("API error 409: Error A / API error 409: Error B / API error 409: Error C (and 1 other error). The answer");
    const one = incompleteMessage([{ voucher: "D1", error: "[/3/vouchers/D/1] API error 409: conflict" }]);
    expect(one).toBe("Could not read 1 voucher(s) (D1): API error 409: conflict. " +
      "The answer would leave them out, so none is given. Check that the vouchers still exist and can be read.");
  });

  it("leaves an error without an endpoint as it is, and shows a temporary error first", () => {
    const msg = incompleteMessage([
      { voucher: "D1", error: "The response has no voucher." }, { voucher: "D2", error: "Error B." },
      { voucher: "D3", error: "Error C." }, { voucher: "E1", error: "[/3/vouchers/E/1] Rate limit exceeded." }]);
    expect(msg).toContain("(D1, D2, D3, E1): Rate limit exceeded. / The response has no voucher. / Error B. (and 1 other error).");
    expect(msg).toMatch(/Try again in a moment\.$/);
  });

  it("doesn't wait when every voucher was read", async () => {
    fortnox({});
    const waits: number[] = [];
    await fetchVoucherDetails(list, 1, async (ms) => { waits.push(ms); });
    expect(waits).toEqual([]);
  });

  // Through the tools, with the real pause run on fake timers.
  async function callWithFakeTimers(name: string, args: Record<string, unknown>) {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const client = await connectedClient();
      const pending = client.callTool({ name, arguments: args });
      await vi.advanceTimersByTimeAsync(VOUCHER_RETRY_DELAY_MS * 3);
      const res = await pending;
      await client.close();
      return res;
    } finally {
      vi.useRealTimers();
    }
  }

  it("fortnox_account_activity refuses to answer when a voucher can't be read", async () => {
    fetchAll.mockResolvedValue({ items: list, total: 3, pagesFetched: 1, truncated: false } as never);
    fortnox({ E2: 2 });
    const res = await callWithFakeTimers("fortnox_account_activity", { account_number: 2440, financial_year: 1, response_format: "json" });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/Could not read 1 voucher\(s\) \(E2\): Rate limit exceeded.*none is given/s);
  });

  it("fortnox_account_activity counts a voucher that needed a second read", async () => {
    fetchAll.mockResolvedValue({ items: list, total: 3, pagesFetched: 1, truncated: false } as never);
    fortnox({ E1: 1 });
    const res = await callWithFakeTimers("fortnox_account_activity", { account_number: 2440, financial_year: 1, response_format: "json" });
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(text(res));
    expect(out.summary).toEqual([expect.objectContaining({ account: 2440, total_debit: 300, transaction_count: 3 })]);
  });

  it("fortnox_search_vouchers with include_rows refuses to answer when a voucher can't be read", async () => {
    fetchAll.mockResolvedValue({ items: list, total: 3, pagesFetched: 1, truncated: false } as never);
    fortnox({ D1: 2 });
    const res = await callWithFakeTimers("fortnox_search_vouchers", { search_text: "Acme", financial_year: 1, include_rows: true });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/Could not read 1 voucher\(s\) \(D1\)/);
  });
});

describe("voucher totals", () => {
  beforeEach(() => { request.mockReset(); fetchAll.mockReset(); });

  // 1000.1 + 0.2 is 1000.3000000000001 as floats.
  const detail = {
    Voucher: {
      VoucherSeries: "A", VoucherNumber: 7, Year: 1, TransactionDate: "2026-02-10", Description: "Acme AB",
      VoucherRows: [
        { Account: 6540, Debit: 1000.1, Credit: 0 },
        { Account: 3740, Debit: 0.2, Credit: 0 },
        { Account: 2440, Debit: 0, Credit: 1000.3 },
        { Account: 6540, Debit: 500, Credit: 0, Removed: true }
      ]
    }
  };

  it("fortnox_get_voucher sums the rows in whole öre, leaving out removed rows", async () => {
    request.mockResolvedValue(detail as never);
    const client = await connectedClient();
    const res = await client.callTool({ name: "fortnox_get_voucher", arguments: { voucher_series: "A", voucher_number: 7, response_format: "json" } });
    const out = JSON.parse(text(res));
    expect(out.total_debit).toBe(1000.3);
    expect(out.total_credit).toBe(1000.3);
    await client.close();
  });

  it("fortnox_list_vouchers with include_totals does the same", async () => {
    request.mockImplementation(async (endpoint: string) => {
      if (endpoint === "/3/vouchers/A/7") return detail as never;
      if (endpoint.startsWith("/3/vouchers")) {
        return { Vouchers: [{ VoucherSeries: "A", VoucherNumber: 7, Year: 1, TransactionDate: "2026-02-10", Description: "Acme AB" }],
          MetaInformation: { "@TotalResources": 1 } } as never;
      }
      throw new Error(`unexpected ${endpoint}`);
    });
    fetchAll.mockResolvedValue({ items: [{ VoucherSeries: "A", VoucherNumber: 7, Year: 1, TransactionDate: "2026-02-10", Description: "Acme AB" }],
      total: 1, pagesFetched: 1, truncated: false } as never);
    const client = await connectedClient();
    const res = await client.callTool({ name: "fortnox_list_vouchers", arguments: { financial_year: 1, include_totals: true, response_format: "json" } });
    const out = JSON.parse(text(res));
    expect(out.vouchers).toEqual([expect.objectContaining({ voucher_series: "A", voucher_number: 7, total_debit: 1000.3, total_credit: 1000.3 })]);
    await client.close();
  });
});
