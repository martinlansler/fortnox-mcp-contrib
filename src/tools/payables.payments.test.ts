import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/api.js", () => ({
  fortnoxRequest: vi.fn(),
  fetchAllPages: vi.fn()
}));

import { fetchAllPages, fortnoxRequest } from "../services/api.js";
import { registerPayablesTools, paymentDetails, isTransientError, retryDelayMs, unbookedPaymentsTotal } from "./payables.js";

const request = vi.mocked(fortnoxRequest);
const pages = vi.mocked(fetchAllPages);

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

function tool(name: string): Handler {
  const tools = new Map<string, Handler>();
  const server = { registerTool: (n: string, _def: unknown, handler: Handler) => tools.set(n, handler) };
  registerPayablesTools(server as never);
  return tools.get(name)!;
}

const listTool = () => tool("fortnox_list_supplier_invoice_payments");

async function call(args: Record<string, unknown>) {
  const res = await listTool()(args);
  return JSON.parse(res.content[0].text);
}

// List items as GET /3/supplierinvoicepayments returns them: no ModeOfPayment, voucher or AmountCurrency.
const listItem = (n: number, invoice = "7", extra: Record<string, unknown> = {}) => ({
  Number: n, InvoiceNumber: invoice, Amount: 1000, Currency: "SEK", PaymentDate: "2026-03-15", Booked: true, ...extra
});

const detail = (n: number, extra: Record<string, unknown> = {}) => ({
  SupplierInvoicePayment: {
    ...listItem(n), ModeOfPayment: "BG", VoucherSeries: "E", VoucherNumber: 40 + n, VoucherYear: 3, ...extra
  }
});

beforeEach(() => {
  request.mockReset();
  pages.mockReset();
  // No payments on the invoice unless a test says otherwise.
  pages.mockResolvedValue({ items: [], total: 0, truncated: false } as never);
});

describe("fortnox_list_supplier_invoice_payments", () => {
  it("fetches each payment's details when filtered to one invoice", async () => {
    pages.mockResolvedValue({ items: [listItem(1), listItem(2), listItem(3, "8")], total: 3, truncated: false } as never);
    request.mockImplementation(async (endpoint: string) => detail(Number(endpoint.split("/").pop())) as never);

    const out = await call({ given_number: "7" });

    expect(pages.mock.calls[0][0]).toBe("/3/supplierinvoicepayments");
    expect(pages.mock.calls[0][1]).toEqual({ invoicenumber: "7" });
    // Payment 3 belongs to another invoice: filtered out client-side, not fetched.
    expect(request.mock.calls.map((c) => [c[0], c[1] ?? "GET"])).toEqual([
      ["/3/supplierinvoicepayments/1", "GET"],
      ["/3/supplierinvoicepayments/2", "GET"]
    ]);
    expect(out.payments.map((p: { payment_number: number }) => p.payment_number)).toEqual([1, 2]);
    expect(out.truncated).toBeUndefined();
  });

  it("maps mode of payment, voucher and the invoice-currency amount from the details", async () => {
    pages.mockResolvedValue({
      items: [listItem(5, "7", { Currency: "EUR", Amount: 1100 })], total: 1, truncated: false
    } as never);
    // The detail wins over the list item where both carry a field (here Amount and Information).
    request.mockResolvedValue(detail(5, { Currency: "EUR", Amount: 1150, AmountCurrency: 100, Information: "paid" }) as never);

    const out = await call({ given_number: "7" });

    expect(out.payments).toEqual([{
      payment_number: 5,
      given_number: "7",
      amount: 100,
      currency: "EUR",
      amount_sek: 1150,
      payment_date: "2026-03-15",
      mode_of_payment: "BG",
      information: "paid",
      booked: true,
      voucher: "E45",
      voucher_year: 3
    }]);
  });

  it("keeps the list fields and reports the error when a detail call fails", async () => {
    pages.mockResolvedValue({ items: [listItem(1), listItem(2)], total: 2, truncated: false } as never);
    request.mockImplementation(async (endpoint: string) => {
      if (endpoint.endsWith("/2")) throw new Error("Fortnox API error 500");
      return detail(1) as never;
    });

    const out = await call({ given_number: "7" });

    expect(out.payments[0]).toMatchObject({ payment_number: 1, mode_of_payment: "BG", voucher: "E41" });
    expect(out.payments[0].detail_error).toBeUndefined();
    expect(out.payments[1]).toMatchObject({
      payment_number: 2, amount_sek: 1000, booked: true, mode_of_payment: null, voucher: null,
      detail_error: "Fortnox API error 500"
    });
  });

  it("reports a detail response without a payment as an error, keeping the list fields", async () => {
    pages.mockResolvedValue({ items: [listItem(1)], total: 1, truncated: false } as never);
    request.mockResolvedValue({} as never);

    const out = await call({ given_number: "7" });

    expect(out.payments).toEqual([expect.objectContaining({
      payment_number: 1, amount_sek: 1000, mode_of_payment: null, voucher: null,
      detail_error: "Fortnox returned no SupplierInvoicePayment"
    })]);
  });

  it("reports truncation from the list", async () => {
    pages.mockResolvedValue({ items: [listItem(1)], total: 600, truncated: true, truncationReason: "limit" } as never);
    request.mockResolvedValue(detail(1) as never);

    const out = await call({ given_number: "7" });

    expect(out).toMatchObject({ truncated: true, truncation_reason: "limit" });
  });

  it("leaves the unfiltered list as list items, without detail calls", async () => {
    pages.mockResolvedValue({ items: [listItem(1), listItem(2, "8")], total: 2, truncated: false } as never);

    const out = await call({});

    expect(pages.mock.calls[0][1]).toEqual({});
    expect(request).not.toHaveBeenCalled();
    expect(out.payments).toHaveLength(2);
    expect(out.payments[0]).toMatchObject({ payment_number: 1, amount: 1000, mode_of_payment: null, voucher: null });
    expect(out.payments[0].detail_error).toBeUndefined();
  });
});

// Errors as fortnoxRequest throws them (FortnoxApiError): the message plus the HTTP status.
const apiError = (status: number, retryAfterMs?: number) =>
  Object.assign(new Error(`Fortnox API error ${status}`), { status, retryAfterMs });

describe("payment detail retries", () => {
  const waits: number[] = [];
  const wait = async (ms: number) => { waits.push(ms); };
  const endpoints = () => request.mock.calls.map((c) => c[0]);

  beforeEach(() => { waits.length = 0; });

  it("classifies 429 and 5xx as transient, other errors not", () => {
    expect(isTransientError(apiError(429))).toBe(true);
    expect(isTransientError(apiError(500))).toBe(true);
    expect(isTransientError(apiError(503))).toBe(true);
    expect(isTransientError(apiError(400))).toBe(false);
    expect(isTransientError(apiError(401))).toBe(false);
    expect(isTransientError(apiError(404))).toBe(false);
    expect(isTransientError(new Error("Fortnox API error 500"))).toBe(false);
    expect(isTransientError(undefined)).toBe(false);
  });

  it("waits Retry-After when given (capped), else a short default", () => {
    expect(retryDelayMs(apiError(429, 2000))).toBe(2000);
    expect(retryDelayMs(apiError(429, 0))).toBe(0);
    expect(retryDelayMs(apiError(429, 600000))).toBe(10000);
    expect(retryDelayMs(apiError(503))).toBe(1000);
  });

  it("retries a rate-limited detail call once, after Retry-After", async () => {
    request.mockRejectedValueOnce(apiError(429, 2000)).mockResolvedValueOnce(detail(1) as never);

    const out = await paymentDetails([listItem(1)] as never, wait);

    expect(endpoints()).toEqual(["/3/supplierinvoicepayments/1", "/3/supplierinvoicepayments/1"]);
    expect(waits).toEqual([2000]);
    expect(out[0]).toMatchObject({ payment_number: 1, mode_of_payment: "BG", voucher: "E41" });
    expect(out[0].detail_error).toBeUndefined();
  });

  it("retries a server error once, after the default pause", async () => {
    request.mockRejectedValueOnce(apiError(502)).mockResolvedValueOnce(detail(1) as never);

    const out = await paymentDetails([listItem(1)] as never, wait);

    expect(request).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([1000]);
    expect(out[0].detail_error).toBeUndefined();
  });

  it("reports detail_error when the retry fails too, and goes on with the next payment", async () => {
    request
      .mockRejectedValueOnce(apiError(429))
      .mockRejectedValueOnce(apiError(429))
      .mockResolvedValueOnce(detail(2) as never);

    const out = await paymentDetails([listItem(1), listItem(2)] as never, wait);

    expect(endpoints()).toEqual([
      "/3/supplierinvoicepayments/1", "/3/supplierinvoicepayments/1", "/3/supplierinvoicepayments/2"
    ]);
    expect(waits).toEqual([1000]);
    expect(out[0]).toMatchObject({ payment_number: 1, amount_sek: 1000, voucher: null,
      detail_error: "Fortnox API error 429 (after one retry)" });
    expect(out[1]).toMatchObject({ payment_number: 2, voucher: "E42" });
  });

  it("does not retry client errors such as 401 and 404", async () => {
    request.mockRejectedValueOnce(apiError(401)).mockRejectedValueOnce(apiError(404));

    const out = await paymentDetails([listItem(1), listItem(2)] as never, wait);

    expect(request).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([]);
    expect(out.map((p) => p.detail_error)).toEqual(["Fortnox API error 401", "Fortnox API error 404"]);
  });

  describe("through the tool, with the real pause", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("waits before the retry and then fills in the details", async () => {
      pages.mockResolvedValue({ items: [listItem(1)], total: 1, truncated: false } as never);
      request.mockRejectedValueOnce(apiError(503)).mockResolvedValueOnce(detail(1) as never);

      const pending = call({ given_number: "7" });
      await vi.advanceTimersByTimeAsync(999);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      const out = await pending;

      expect(request).toHaveBeenCalledTimes(2);
      expect(out.payments[0]).toMatchObject({ payment_number: 1, mode_of_payment: "BG" });
      expect(out.payments[0].detail_error).toBeUndefined();
    });
  });
});

describe("fortnox_create_supplier_invoice_payment on an unbooked invoice", () => {
  const args = { given_number: "7", amount: 100, payment_date: "2026-03-15", mode_of_payment: "BG" };
  const invoice = (extra: Record<string, unknown> = {}) =>
    ({ SupplierInvoice: { Balance: 100, Booked: false, Currency: "SEK", InvoiceDate: "2026-03-01", ...extra } });
  const posts = () => request.mock.calls.filter((c) => c[1] === "POST");

  const mockFortnox = (method: string | Error) => request.mockImplementation(async (endpoint: string, verb?: string) => {
    if (endpoint === "/3/supplierinvoices/7") return invoice() as never;
    if (endpoint === "/3/financialyears") {
      if (method instanceof Error) throw method;
      return { FinancialYears: [{ Id: 3, FromDate: "2026-01-01", ToDate: "2026-12-31", AccountingMethod: method }] } as never;
    }
    if (endpoint === "/3/supplierinvoicepayments" && verb === "POST") {
      return { SupplierInvoicePayment: { Number: 9, InvoiceNumber: "7", Amount: 100, Booked: false } } as never;
    }
    throw new Error(`unexpected ${verb ?? "GET"} ${endpoint}`);
  });

  it("refuses under the accrual method and registers nothing", async () => {
    mockFortnox("ACCRUAL");
    const res = await tool("fortnox_create_supplier_invoice_payment")(args);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/isn't booked yet/);
    expect(res.content[0].text).toMatch(/Nothing was registered/);
    expect(request.mock.calls.find((c) => c[0] === "/3/financialyears")?.[3]).toEqual({ date: "2026-03-01" });
    expect(posts()).toEqual([]);
  });

  it("refuses under the accrual method even with allow_overpayment", async () => {
    mockFortnox("ACCRUAL");
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, allow_overpayment: true });
    expect(res.content[0].text).toMatch(/isn't booked yet/);
    expect(posts()).toEqual([]);
  });

  it("registers the payment under the cash method", async () => {
    mockFortnox("CASH");
    const res = await tool("fortnox_create_supplier_invoice_payment")(args);
    expect(res.isError).toBeFalsy();
    expect(posts()).toHaveLength(1);
  });

  it("leaves it to Fortnox when the accounting method can't be read", async () => {
    mockFortnox(new Error("Fortnox API error 500"));
    await tool("fortnox_create_supplier_invoice_payment")(args);
    expect(posts()).toHaveLength(1);
  });

  it("uses the year that contains the invoice date, whatever order Fortnox returns the years in", async () => {
    const years = [
      { Id: 1, FromDate: "2025-01-01", ToDate: "2025-12-31", AccountingMethod: "CASH" },
      { Id: 2, FromDate: "2026-01-01", ToDate: "2026-12-31", AccountingMethod: "ACCRUAL" }
    ];
    for (const order of [years, [...years].reverse()]) {
      request.mockReset();
      request.mockImplementation(async (endpoint: string, verb?: string) => {
        if (endpoint === "/3/supplierinvoices/7") return invoice() as never;
        if (endpoint === "/3/financialyears") return { FinancialYears: order } as never;
        if (endpoint === "/3/supplierinvoicepayments" && verb === "POST") return { SupplierInvoicePayment: { Number: 9 } } as never;
        throw new Error(`unexpected ${verb ?? "GET"} ${endpoint}`);
      });
      const res = await tool("fortnox_create_supplier_invoice_payment")(args);
      expect(res.content[0].text).toMatch(/isn't booked yet/);
      expect(posts()).toEqual([]);
    }
  });

  it("leaves it to Fortnox when no returned year contains the invoice date", async () => {
    request.mockImplementation(async (endpoint: string, verb?: string) => {
      if (endpoint === "/3/supplierinvoices/7") return invoice() as never;
      if (endpoint === "/3/financialyears") {
        return { FinancialYears: [{ Id: 1, FromDate: "2025-01-01", ToDate: "2025-12-31", AccountingMethod: "ACCRUAL" }] } as never;
      }
      if (endpoint === "/3/supplierinvoicepayments" && verb === "POST") return { SupplierInvoicePayment: { Number: 9 } } as never;
      throw new Error(`unexpected ${verb ?? "GET"} ${endpoint}`);
    });
    await tool("fortnox_create_supplier_invoice_payment")(args);
    expect(posts()).toHaveLength(1);
  });

  it("skips the accounting-method lookup for a booked invoice", async () => {
    mockFortnox("ACCRUAL");
    request.mockImplementationOnce(async () => invoice({ Booked: true }) as never);
    await tool("fortnox_create_supplier_invoice_payment")(args);
    expect(request.mock.calls.map((c) => c[0])).not.toContain("/3/financialyears");
    expect(posts()).toHaveLength(1);
  });
});

describe("fortnox_create_supplier_invoice_payment on a credit note (refund)", () => {
  const creditNote = (extra: Record<string, unknown> = {}) =>
    ({ SupplierInvoice: { Credit: true, Balance: -200, Total: -200, Booked: true, Currency: "SEK", InvoiceDate: "2026-03-01", ...extra } });
  const posted = () => request.mock.calls.filter((c) => c[1] === "POST").map((c) => (c[2] as { SupplierInvoicePayment: Record<string, unknown> }).SupplierInvoicePayment);

  const mockFortnox = (inv: unknown) => request.mockImplementation(async (endpoint: string, verb?: string) => {
    if (endpoint === "/3/supplierinvoices/7") return inv as never;
    if (endpoint === "/3/supplierinvoicepayments" && verb === "POST") {
      return { SupplierInvoicePayment: { Number: 9, InvoiceNumber: "7", Amount: -200, Booked: false } } as never;
    }
    throw new Error(`unexpected ${verb ?? "GET"} ${endpoint}`);
  });
  const args = { given_number: "7", payment_date: "2026-03-20", mode_of_payment: "BG" };

  it("registers the refund as a negative payment", async () => {
    mockFortnox(creditNote());
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 200 });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)).toMatchObject({ success: true, refund: true });
    expect(posted()).toEqual([expect.objectContaining({ InvoiceNumber: "7", Amount: -200, ModeOfPayment: "BG" })]);
  });

  it("refuses a refund larger than the remaining credit, unless allow_overpayment", async () => {
    mockFortnox(creditNote({ Balance: -50 }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 200 });
    expect(res.content[0].text).toMatch(/exceeds the credit note's remaining credit 50\.00.*Nothing was registered/s);
    expect(posted()).toEqual([]);
    await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 200, allow_overpayment: true });
    expect(posted()).toEqual([expect.objectContaining({ Amount: -200 })]);
  });

  it("refuses a second refund on a fully refunded credit note", async () => {
    mockFortnox(creditNote({ Balance: 0 }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 200 });
    expect(res.content[0].text).toMatch(/already fully refunded/);
    expect(posted()).toEqual([]);
  });

  it("keeps a normal invoice's payment positive", async () => {
    mockFortnox({ SupplierInvoice: { Balance: 200, Total: 200, Booked: true, Currency: "SEK" } });
    await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 200 });
    expect(posted()).toEqual([expect.objectContaining({ Amount: 200 })]);
  });

  it("keeps a payment on an overpaid ordinary invoice positive, and refuses it as a duplicate", async () => {
    const overpaid = { SupplierInvoice: { Credit: false, Balance: -200, Total: 1000, Booked: true, Currency: "SEK" } };
    mockFortnox(overpaid);
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100 });
    expect(res.content[0].text).toMatch(/already fully paid/);
    expect(posted()).toEqual([]);
    await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100, allow_overpayment: true });
    expect(posted()).toEqual([expect.objectContaining({ Amount: 100 })]);
  });

  it("negates both amounts of a foreign-currency refund", async () => {
    mockFortnox(creditNote({ Balance: -100, Total: -100, Currency: "EUR", CurrencyRate: 11, CurrencyUnit: 1 }));
    await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100, amount_sek: 1150 });
    expect(posted()).toEqual([expect.objectContaining({ Amount: -1150, AmountCurrency: -100, CurrencyRate: 11.5 })]);
    // Fortnox refuses Currency and CurrencyUnit on a payment: they are read-only there.
    expect(posted()[0]).not.toHaveProperty("Currency");
    expect(posted()[0]).not.toHaveProperty("CurrencyUnit");
  });
});

describe("fortnox_create_supplier_invoice_payment counts the invoice's unbooked payments", () => {
  const posted = () => request.mock.calls.filter((c) => c[1] === "POST").map((c) => (c[2] as { SupplierInvoicePayment: Record<string, unknown> }).SupplierInvoicePayment);
  const args = { given_number: "7", payment_date: "2026-03-20", mode_of_payment: "BG" };
  const creditNote = (extra: Record<string, unknown> = {}) =>
    ({ SupplierInvoice: { Credit: true, Balance: -1000, Total: -1000, Booked: true, Currency: "SEK", ...extra } });

  const mockFortnox = (inv: unknown, details: Record<string, unknown> = {}) => request.mockImplementation(async (endpoint: string, verb?: string) => {
    if (endpoint === "/3/supplierinvoices/7") return inv as never;
    if (endpoint === "/3/supplierinvoicepayments" && verb === "POST") {
      return { SupplierInvoicePayment: { Number: 9, InvoiceNumber: "7", Booked: false } } as never;
    }
    const m = endpoint.match(/^\/3\/supplierinvoicepayments\/(\d+)$/);
    if (m && details[m[1]]) return { SupplierInvoicePayment: details[m[1]] } as never;
    throw new Error(`unexpected ${verb ?? "GET"} ${endpoint}`);
  });
  const payments = (...items: unknown[]) =>
    pages.mockResolvedValue({ items, total: items.length, truncated: false } as never);

  it("refuses a refund that, with an unbooked refund, exceeds the credit", async () => {
    mockFortnox(creditNote());
    payments(listItem(31, "7", { Amount: -400, Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 700 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Refund 700\.00 exceeds the credit note's remaining credit 600\.00, counting unbooked refunds of 400\.00\..*Nothing was registered/s);
    expect(posted()).toEqual([]);
    expect(pages).toHaveBeenCalledWith("/3/supplierinvoicepayments", { invoicenumber: "7" }, expect.any(Function), expect.any(Function));
  });

  it("registers a refund that fits the credit left after the unbooked refunds", async () => {
    mockFortnox(creditNote());
    payments(listItem(31, "7", { Amount: -400, Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 600 });
    expect(res.isError).toBeFalsy();
    expect(posted()).toEqual([expect.objectContaining({ Amount: -600 })]);
  });

  it("refuses a duplicate refund when unbooked refunds already cover the credit", async () => {
    mockFortnox(creditNote());
    payments(listItem(31, "7", { Amount: -400, Booked: false }), listItem(32, "7", { Amount: -600, Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100 });
    expect(res.content[0].text).toMatch(/already fully refunded \(remaining credit 0\.00, counting unbooked refunds of 1000\.00\)/);
    expect(posted()).toEqual([]);
  });

  it("ignores booked payments (already in the balance) and other invoices' payments", async () => {
    mockFortnox({ SupplierInvoice: { Balance: 600, Total: 1000, Booked: true, Currency: "SEK" } });
    payments(listItem(31, "7", { Amount: 400, Booked: true }), listItem(32, "8", { Amount: 600, Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 600 });
    expect(res.isError).toBeFalsy();
    expect(posted()).toEqual([expect.objectContaining({ Amount: 600 })]);
  });

  it("refuses an ordinary payment that unbooked payments already cover", async () => {
    mockFortnox({ SupplierInvoice: { Balance: 1000, Total: 1000, Booked: true, Currency: "SEK" } });
    payments(listItem(31, "7", { Amount: 1000, Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 1000 });
    expect(res.content[0].text).toMatch(/already fully paid \(balance 0\.00, counting unbooked payments of 1000\.00\)/);
    expect(posted()).toEqual([]);
  });

  it("counts a foreign-currency payment in the invoice currency, from the payment itself", async () => {
    mockFortnox(creditNote({ Balance: -100, Total: -100, Currency: "EUR", CurrencyRate: 11, CurrencyUnit: 1 }),
      { 31: { Number: 31, InvoiceNumber: "7", Amount: -440, AmountCurrency: -40, Booked: false } });
    payments(listItem(31, "7", { Amount: -440, Currency: "EUR", Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 70 });
    expect(res.content[0].text).toMatch(/remaining credit 60\.00, counting unbooked refunds of 40\.00/);
    expect(posted()).toEqual([]);
  });

  it("refuses when the payments can't all be read, unless allow_overpayment", async () => {
    mockFortnox(creditNote());
    pages.mockResolvedValue({ items: [], total: 600, truncated: true, truncationReason: "too many pages" } as never);
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100 });
    expect(res.content[0].text).toMatch(/Could not check the invoice's unbooked payments: not every payment could be read: too many pages\. Nothing was registered.*turns off every balance check/s);
    expect(posted()).toEqual([]);
    pages.mockClear();
    await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100, allow_overpayment: true });
    expect(pages).not.toHaveBeenCalled();
    expect(posted()).toEqual([expect.objectContaining({ Amount: -100 })]);
  });
  it("shows a balance that unbooked payments pushed below zero", async () => {
    mockFortnox({ SupplierInvoice: { Balance: 1000, Total: 1000, Booked: true, Currency: "SEK" } });
    payments(listItem(31, "7", { Amount: 1500, Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100 });
    expect(res.content[0].text).toMatch(/already fully paid \(balance -500\.00, counting unbooked payments of 1500\.00\)/);
  });

  it("refuses when a foreign payment can't be read, or has no AmountCurrency", async () => {
    const inv = creditNote({ Balance: -100, Total: -100, Currency: "EUR", CurrencyRate: 11, CurrencyUnit: 1 });
    payments(listItem(31, "7", { Amount: -440, Currency: "EUR", Booked: false }));
    mockFortnox(inv); // no detail for payment 31: the GET throws
    let res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 10 });
    expect(res.content[0].text).toMatch(/Could not check the invoice's unbooked payments.*Nothing was registered/s);
    mockFortnox(inv, { 31: { Number: 31, InvoiceNumber: "7", Amount: -440, Booked: false } });
    res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 10 });
    expect(res.content[0].text).toMatch(/payment 31 has no amount/);
    expect(posted()).toEqual([]);
  });

  it("refuses when listing the payments fails", async () => {
    mockFortnox(creditNote());
    pages.mockRejectedValue(new Error("Fortnox API error 500"));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100 });
    expect(res.content[0].text).toMatch(/Could not check the invoice's unbooked payments: Fortnox API error 500/);
    expect(posted()).toEqual([]);
  });

  it("reads a SEK payment's amount from the payment when the list item lacks it", async () => {
    mockFortnox(creditNote(), { 31: { Number: 31, InvoiceNumber: "7", Amount: -400, Booked: false } });
    payments(listItem(31, "7", { Amount: undefined, Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 700 });
    expect(res.content[0].text).toMatch(/remaining credit 600\.00, counting unbooked refunds of 400\.00/);
  });

  it("counts an unbooked payment on an ordinary foreign-currency invoice", async () => {
    mockFortnox({ SupplierInvoice: { Balance: 100, Total: 100, Booked: true, Currency: "EUR", CurrencyRate: 11, CurrencyUnit: 1 } },
      { 31: { Number: 31, InvoiceNumber: "7", Amount: 660, AmountCurrency: 60, Booked: false } });
    payments(listItem(31, "7", { Amount: 660, Currency: "EUR", Booked: false }));
    const res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 50 });
    expect(res.content[0].text).toMatch(/Amount 50\.00 exceeds the remaining balance 40\.00, counting unbooked payments of 60\.00/);
    expect(posted()).toEqual([]);
  });

  it("reads Booked from the payment when the list item lacks it, and refuses if that lacks it too", async () => {
    payments(listItem(31, "7", { Amount: -400, Booked: undefined }));
    mockFortnox(creditNote(), { 31: { Number: 31, InvoiceNumber: "7", Amount: -400, Booked: false } });
    let res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 700 });
    expect(res.content[0].text).toMatch(/remaining credit 600\.00, counting unbooked refunds of 400\.00/);
    mockFortnox(creditNote(), { 31: { Number: 31, InvoiceNumber: "7", Amount: -400 } });
    res = await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 100 });
    expect(res.content[0].text).toMatch(/payment 31 doesn't say whether it is booked/);
    expect(posted()).toEqual([]);
  });

  it("with allow_overpayment, skips the lookup and every balance check", async () => {
    mockFortnox({ SupplierInvoice: { Balance: 500, Total: 1000, Booked: true, Currency: "SEK" } });
    await tool("fortnox_create_supplier_invoice_payment")({ ...args, amount: 5000, allow_overpayment: true });
    expect(pages).not.toHaveBeenCalled();
    expect(posted()).toEqual([expect.objectContaining({ Amount: 5000 })]);
  });

  it("retries a payment read once after a rate limit", async () => {
    const waits: number[] = [];
    payments(listItem(31, "7", { Amount: -440, Currency: "EUR", Booked: false }));
    request.mockRejectedValueOnce(apiError(429, 1500))
      .mockResolvedValueOnce({ SupplierInvoicePayment: { Number: 31, InvoiceNumber: "7", AmountCurrency: -40, Booked: false } } as never);
    expect(await unbookedPaymentsTotal("7", "EUR", async (ms) => { waits.push(ms); })).toBe(-40);
    expect(waits).toEqual([1500]);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
