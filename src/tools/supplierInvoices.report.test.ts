import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/api.js", () => ({
  fortnoxRequest: vi.fn(),
  fetchAllPages: vi.fn()
}));

import { fetchAllPages } from "../services/api.js";
import { registerSupplierInvoiceTools, totalsByCurrency, invoiceCurrency } from "./supplierInvoices.js";

const pages = vi.mocked(fetchAllPages);

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

function report(args: Record<string, unknown>) {
  const tools = new Map<string, Handler>();
  const server = { registerTool: (n: string, _def: unknown, handler: Handler) => tools.set(n, handler) };
  registerSupplierInvoiceTools(server as never);
  // The handler is called directly, so the schema defaults are given here.
  return tools.get("fortnox_payables_report")!({ group_by: "both", include_details: true, response_format: "json", ...args });
}

async function json(args: Record<string, unknown> = {}) {
  return JSON.parse((await report(args)).content[0].text);
}

async function markdown(args: Record<string, unknown> = {}) {
  return (await report({ ...args, response_format: "markdown" })).content[0].text;
}

// List items as GET /3/supplierinvoices returns them: Total and Balance as strings, Currency per invoice.
const item = (n: number, supplier: string, balance: string, currency: string | undefined, dueDate: string) => ({
  GivenNumber: String(n), SupplierNumber: supplier === "Acme AB" ? "1" : "2", SupplierName: supplier,
  InvoiceNumber: `INV-${1000 + n}`, DueDate: dueDate, Total: balance, Balance: balance, Booked: true,
  ...(currency === undefined ? {} : { Currency: currency })
});

// Today is 2026-06-15 in these tests: 2026-07-01 is not due, 2026-06-01 is 1-30 days overdue.
const NOT_DUE = "2026-07-01";
const OVERDUE = "2026-06-01";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-15T12:00:00"));
  pages.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

function mockInvoices(items: unknown[]) {
  pages.mockResolvedValue({ items, total: items.length, pagesFetched: 1, truncated: false } as never);
}

describe("invoiceCurrency and totalsByCurrency", () => {
  it("treats a missing currency as SEK and normalises case", () => {
    expect(invoiceCurrency({})).toBe("SEK");
    expect(invoiceCurrency({ Currency: "" })).toBe("SEK");
    expect(invoiceCurrency({ Currency: "eur" })).toBe("EUR");
  });
  it("sums per currency, never across currencies", () => {
    const totals = totalsByCurrency([
      { GivenNumber: "1", SupplierNumber: "1", Total: 100, Balance: 100, Currency: "EUR" },
      { GivenNumber: "2", SupplierNumber: "1", Total: 1000, Balance: 400 },
      { GivenNumber: "3", SupplierNumber: "1", Total: 50, Balance: 50, Currency: "EUR" }
    ]);
    expect(totals).toEqual([
      { currency: "SEK", count: 1, total_invoice_amount: 1000, total_balance: 400 },
      { currency: "EUR", count: 2, total_invoice_amount: 150, total_balance: 150 }
    ]);
  });
});

describe("fortnox_payables_report currencies", () => {
  it("keeps the single totals when every invoice has the same currency", async () => {
    mockInvoices([
      item(1, "Acme AB", "1000", "SEK", NOT_DUE),
      item(2, "Acme AB", "500", undefined, OVERDUE)
    ]);

    const out = await json();

    expect(out.summary).toMatchObject({
      total_invoices: 2,
      currency: "SEK",
      total_invoice_amount: 1500,
      total_payable_balance: 1500,
      by_currency: [{ currency: "SEK", count: 2, total_invoice_amount: 1500, total_balance: 1500 }]
    });
    expect(out.summary.totals_note).toBeUndefined();
    expect(out.by_age_bucket[0]).toMatchObject({ bucket: "not_due", count: 1, currency: "SEK", total_balance: 1000 });
    expect(out.by_age_bucket[1]).toMatchObject({ bucket: "1-30 days", count: 1, currency: "SEK", total_balance: 500 });
    // An empty bucket has a zero balance and no currency.
    expect(out.by_age_bucket[2]).toEqual({ bucket: "31-60 days", count: 0, currency: null, total_balance: 0, by_currency: [] });
    expect(out.by_supplier).toEqual([{
      supplier: "Acme AB", count: 2, currency: "SEK", total_balance: 1500,
      by_currency: [{ currency: "SEK", count: 2, total_balance: 1500 }]
    }]);
    expect(out.invoices.map((i: { currency: string }) => i.currency)).toEqual(["SEK", "SEK"]);
  });

  it("never adds balances in different currencies together", async () => {
    mockInvoices([
      item(1, "Acme AB", "1000", "SEK", NOT_DUE),
      item(2, "Acme AB", "100", "EUR", NOT_DUE),
      item(3, "Globex Ltd", "200", "USD", OVERDUE),
      item(4, "Globex Ltd", "300", "USD", OVERDUE)
    ]);

    const out = await json();

    expect(out.summary).toMatchObject({
      total_invoices: 4,
      currency: null,
      total_invoice_amount: null,
      total_payable_balance: null,
      unique_suppliers: 2,
      by_currency: [
        { currency: "SEK", count: 1, total_invoice_amount: 1000, total_balance: 1000 },
        { currency: "EUR", count: 1, total_invoice_amount: 100, total_balance: 100 },
        { currency: "USD", count: 2, total_invoice_amount: 500, total_balance: 500 }
      ]
    });
    expect(out.summary.totals_note).toMatch(/more than one currency/);

    // A bucket that mixes currencies has no single total; one with a single currency keeps it.
    expect(out.by_age_bucket[0]).toEqual({
      bucket: "not_due", count: 2, currency: null, total_balance: null,
      by_currency: [{ currency: "SEK", count: 1, total_balance: 1000 }, { currency: "EUR", count: 1, total_balance: 100 }]
    });
    expect(out.by_age_bucket[1]).toMatchObject({ bucket: "1-30 days", count: 2, currency: "USD", total_balance: 500 });

    // Likewise per supplier; a supplier with several currencies comes last.
    expect(out.by_supplier).toEqual([
      { supplier: "Globex Ltd", count: 2, currency: "USD", total_balance: 500, by_currency: [{ currency: "USD", count: 2, total_balance: 500 }] },
      {
        supplier: "Acme AB", count: 2, currency: null, total_balance: null,
        by_currency: [{ currency: "SEK", count: 1, total_balance: 1000 }, { currency: "EUR", count: 1, total_balance: 100 }]
      }
    ]);

    // Invoices are ordered by currency (SEK first), then balance; each carries its currency.
    expect(out.invoices.map((i: { given_number: string; currency: string; balance: number }) => [i.given_number, i.currency, i.balance]))
      .toEqual([["1", "SEK", 1000], ["2", "EUR", 100], ["4", "USD", 300], ["3", "USD", 200]]);
  });

  it("shows the currency on every amount in markdown, per currency when mixed", async () => {
    mockInvoices([
      item(1, "Acme AB", "1000", "SEK", NOT_DUE),
      item(2, "Acme AB", "100", "EUR", NOT_DUE)
    ]);

    const text = await markdown();

    expect(text).toMatch(/2 currencies \(SEK, EUR\)/);
    expect(text).toContain("| **Total Payable (EUR)** | **100,00 EUR** |");
    expect(text).toContain("| **Total Payable (SEK)** | **1 000,00 SEK** |");
    expect(text).not.toContain("1 100,00");
    expect(text).toContain("| not_due | 1 | 100,00 EUR |");
    expect(text).toContain("| not_due | 1 | 1 000,00 SEK |");
    expect(text).toContain("| Acme AB | 1 | 100,00 EUR |");
    expect(text).toContain("| Acme AB | 1 | 1 000,00 SEK |");
    expect(text).toContain("| #2 | Acme AB | 2026-07-01 | 100,00 EUR | not_due |");
  });

  it("shows the one currency in markdown when all invoices share it", async () => {
    mockInvoices([item(1, "Acme AB", "100", "EUR", NOT_DUE), item(2, "Acme AB", "50", "EUR", OVERDUE)]);

    const text = await markdown();

    expect(text).not.toMatch(/currencies/);
    expect(text).toContain("| Total Invoice Amount | 150,00 EUR |");
    expect(text).toContain("| **Total Payable** | **150,00 EUR** |");
  });

  it("reports zero totals when there are no unpaid invoices", async () => {
    mockInvoices([]);

    const out = await json();

    expect(out.summary).toMatchObject({ total_invoices: 0, currency: null, total_invoice_amount: 0, total_payable_balance: 0, by_currency: [] });
    expect(await markdown()).toContain("| **Total Payable** | **0,00 SEK** |");
  });
});
