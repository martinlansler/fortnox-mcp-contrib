import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../services/api.js", () => ({
  fortnoxRequest: vi.fn(),
  fetchAllPages: vi.fn()
}));

import { fetchAllPages, fortnoxRequest } from "../services/api.js";
import { registerPayablesTools } from "./payables.js";

const request = vi.mocked(fortnoxRequest);
const pages = vi.mocked(fetchAllPages);

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

function listTool(): Handler {
  const tools = new Map<string, Handler>();
  const server = { registerTool: (name: string, _def: unknown, handler: Handler) => tools.set(name, handler) };
  registerPayablesTools(server as never);
  return tools.get("fortnox_list_supplier_invoice_payments")!;
}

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
