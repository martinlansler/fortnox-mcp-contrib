import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { ResponseFormat } from "../constants.js";
import {
  buildToolResponse,
  buildErrorResponse,
  formatMoney,
  formatDisplayDate,
  formatListMarkdown,
  buildPaginationMeta
} from "../services/formatters.js";
import {
  periodToDateRange,
  getPeriodDescription,
  getAgeBucket,
  type AgeBucket
} from "../services/dateHelpers.js";
import {
  ListSupplierInvoicesSchema,
  GetSupplierInvoiceSchema,
  ApproveSupplierInvoiceSchema,
  PayablesReportSchema,
  type ListSupplierInvoicesInput,
  type GetSupplierInvoiceInput,
  type ApproveSupplierInvoiceInput,
  type PayablesReportInput
} from "../schemas/supplierInvoices.js";

// API response types
interface FortnoxSupplierInvoiceRow {
  ArticleNumber?: string;
  Account?: number;
  Code?: string;
  AccountDescription?: string;
  Debit?: number;
  Credit?: number;
  Total?: number;
  Project?: string;
  CostCenter?: string;
  TransactionInformation?: string;
}

interface FortnoxSupplierInvoice {
  GivenNumber: string;
  SupplierNumber: string;
  SupplierName?: string;
  InvoiceNumber?: string;
  InvoiceDate?: string;
  DueDate?: string;
  Total?: number;
  Balance?: number;
  Currency?: string;
  Booked?: boolean;
  Cancelled?: boolean;
  Credit?: boolean;
  PaymentPending?: boolean;
  OCR?: string;
  Comments?: string;
  VATType?: string;
  VoucherSeries?: string;
  VoucherNumber?: number;
  VoucherYear?: number;
  Vouchers?: Array<{ Number?: number | string; Series?: string; Year?: number | string; ReferenceType?: string }>;
  SupplierInvoiceRows?: FortnoxSupplierInvoiceRow[];
  "@url"?: string;
}

interface FortnoxSupplierInvoiceListItem {
  GivenNumber: string;
  SupplierNumber: string;
  SupplierName?: string;
  InvoiceNumber?: string;
  InvoiceDate?: string;
  DueDate?: string;
  Total?: number;
  Balance?: number;
  Currency?: string;
  Booked?: boolean;
  Cancelled?: boolean;
  "@url"?: string;
}

interface SupplierInvoiceListResponse {
  SupplierInvoices: FortnoxSupplierInvoiceListItem[];
  MetaInformation?: {
    "@TotalResources": number;
    "@TotalPages": number;
    "@CurrentPage": number;
  };
}

interface SupplierInvoiceResponse {
  SupplierInvoice: FortnoxSupplierInvoice;
}

/**
 * Fortnox returns Total, Balance, VAT etc. as strings ("0", "1250.5") and some
 * flags as strings ("false"). Normalise once, right after each API call, so that
 * comparisons and sums below work on real numbers and booleans.
 */
export function toNum(v: unknown): number {
  if (v === undefined || v === null || v === "") return 0;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function toBool(v: unknown): boolean {
  return v === true || v === "true";
}

function bookingVoucher(invoice: FortnoxSupplierInvoice) {
  const vs = invoice.Vouchers || [];
  return vs.find((v) => (v.ReferenceType || "").toUpperCase() === "SUPPLIERINVOICE") || vs[0];
}

function toNumOrNull(v: unknown): number | null {
  return v === undefined || v === null || v === "" ? null : Number(v);
}

export function normalizeInvoice<T extends FortnoxSupplierInvoiceListItem | FortnoxSupplierInvoice>(inv: T): T {
  const out = { ...inv } as T & Record<string, unknown>;
  out.Total = toNum(inv.Total);
  out.Balance = toNum(inv.Balance);
  out.Booked = toBool(inv.Booked);
  // The list endpoint calls the flag Cancel; the single-invoice endpoint calls it Cancelled.
  out.Cancelled = toBool(inv.Cancelled ?? (inv as { Cancel?: unknown }).Cancel);
  if ("Credit" in inv) out.Credit = toBool((inv as FortnoxSupplierInvoice).Credit);
  if ("PaymentPending" in inv) out.PaymentPending = toBool((inv as FortnoxSupplierInvoice).PaymentPending);
  return out;
}

/**
 * Get supplier invoice status
 */
export function getSupplierInvoiceStatus(inv: FortnoxSupplierInvoiceListItem): string {
  if (inv.Cancelled) return "cancelled";
  if (!inv.Booked) return "unbooked";
  const total = toNum(inv.Total);
  const signed = toNum(inv.Balance);
  if (signed === 0) return "fully_paid";
  // A balance with the opposite sign to the total means more was paid than owed.
  if (total !== 0 && Math.sign(signed) !== Math.sign(total)) return "overpaid";
  // Compare magnitudes: on a credit note both Balance and Total are negative.
  if (Math.abs(signed) < Math.abs(total)) return "partially_paid";
  return "unpaid";
}

/** The invoice's currency code; Fortnox leaves it out on SEK invoices, so a missing one is SEK. */
export function invoiceCurrency(inv: { Currency?: string }): string {
  return (inv.Currency || "SEK").toUpperCase();
}

export interface CurrencyTotal {
  currency: string;
  count: number;
  total_invoice_amount: number;
  total_balance: number;
}

/**
 * Totals of a group of invoices, one entry per currency (sorted by currency code). Amounts are in
 * each invoice's own currency and are never converted or added across currencies.
 */
export function totalsByCurrency(invoices: FortnoxSupplierInvoiceListItem[]): CurrencyTotal[] {
  const totals = new Map<string, CurrencyTotal>();
  for (const inv of invoices) {
    const currency = invoiceCurrency(inv);
    const t = totals.get(currency) ?? { currency, count: 0, total_invoice_amount: 0, total_balance: 0 };
    t.count++;
    t.total_invoice_amount += inv.Total || 0;
    t.total_balance += inv.Balance || 0;
    totals.set(currency, t);
  }
  return Array.from(totals.values()).sort((a, b) => compareCurrency(a.currency, b.currency));
}

/**
 * The single currency of a group, or null when the group mixes currencies (or is empty).
 * A group's single-number totals are only given when this is not null, or the group is empty.
 */
function singleCurrency(totals: CurrencyTotal[]): string | null {
  return totals.length === 1 ? totals[0].currency : null;
}

/** A group's total balance as one number: 0 when empty, null when it mixes currencies. */
function groupBalance(totals: CurrencyTotal[]): number | null {
  if (totals.length === 0) return 0;
  return totals.length === 1 ? totals[0].total_balance : null;
}

/** Group summary for the payables report: one currency's numbers, or per-currency totals only. */
function groupSummary(items: FortnoxSupplierInvoiceListItem[]) {
  const byCurrency = totalsByCurrency(items);
  return {
    count: items.length,
    currency: singleCurrency(byCurrency),
    total_balance: groupBalance(byCurrency),
    by_currency: byCurrency.map(({ currency, count, total_balance }) => ({ currency, count, total_balance }))
  };
}

/** Order invoices by currency code, then by balance (largest first) within a currency. */
/** SEK (the books' own currency) first, then the other currencies in code order. */
export function compareCurrency(a: string, b: string): number {
  return (a === "SEK" ? 0 : 1) - (b === "SEK" ? 0 : 1) || a.localeCompare(b);
}

function byCurrencyThenBalance(a: FortnoxSupplierInvoiceListItem, b: FortnoxSupplierInvoiceListItem): number {
  return compareCurrency(invoiceCurrency(a), invoiceCurrency(b)) || (b.Balance || 0) - (a.Balance || 0);
}

/**
 * Register all supplier invoice-related tools
 */
export function registerSupplierInvoiceTools(server: McpServer): void {
  // List supplier invoices
  server.registerTool(
    "fortnox_list_supplier_invoices",
    {
      title: "List Fortnox Supplier Invoices",
      description: `List supplier invoices (accounts payable) from Fortnox.

Retrieves a paginated list of supplier invoices with optional filtering by status, supplier, date range, or amount.

Args:
  - limit (number): Max results per page, 1-100 (default: 20)
  - page (number): Page number for pagination (default: 1)
  - filter ('cancelled' | 'fullypaid' | 'unpaid' | 'unpaidoverdue' | 'unbooked' | 'pendingpayment'): Filter by invoice status
  - supplier_number (string): Filter by supplier number
  - from_date (string): Filter invoices from this date (YYYY-MM-DD)
  - to_date (string): Filter invoices to this date (YYYY-MM-DD)
  - period ('today' | 'yesterday' | ... | 'last_year'): Convenience date period, overrides from_date/to_date
  - from_final_pay_date (string): Filter by due date from (YYYY-MM-DD)
  - to_final_pay_date (string): Filter by due date to (YYYY-MM-DD)
  - sortby ('suppliername' | 'suppliernumber' | 'invoicenumber' | 'invoicedate' | 'total'): Field to sort by
  - sortorder ('ascending' | 'descending'): Sort order (default: ascending)
  - fetch_all (boolean): Fetch all results by auto-paginating (max 10,000 results)
  - min_amount (number): Filter invoices >= this amount (client-side)
  - max_amount (number): Filter invoices <= this amount (client-side)
  - response_format ('markdown' | 'json'): Output format

Returns:
  List of supplier invoices with supplier, dates, amounts, and status.

Examples:
  - List unpaid supplier invoices: filter="unpaid"
  - Last month's supplier invoices: period="last_month"
  - Supplier invoices this year: supplier_number="1", period="this_year"`,
      inputSchema: ListSupplierInvoicesSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: ListSupplierInvoicesInput) => {
      try {
        // Build query params
        const queryParams: Record<string, string | number | boolean | undefined> = {};

        if (params.filter) queryParams.filter = params.filter;
        if (params.supplier_number) queryParams.suppliernumber = params.supplier_number;

        // Handle period convenience filter (overrides explicit dates)
        if (params.period) {
          const dateRange = periodToDateRange(params.period);
          queryParams.fromdate = dateRange.from_date;
          queryParams.todate = dateRange.to_date;
        } else {
          if (params.from_date) queryParams.fromdate = params.from_date;
          if (params.to_date) queryParams.todate = params.to_date;
        }

        if (params.from_final_pay_date) queryParams.fromfinalpaydate = params.from_final_pay_date;
        if (params.to_final_pay_date) queryParams.tofinalpaydate = params.to_final_pay_date;

        // Handle sorting
        if (params.sortby) queryParams.sortby = params.sortby;
        if (params.sortorder) queryParams.sortorder = params.sortorder;

        let invoices: FortnoxSupplierInvoiceListItem[];
        let total: number;
        let pagesFetched = 1;
        let truncated = false;
        let truncationReason: string | undefined;

        if (params.fetch_all) {
          // Use fetchAllPages for complete dataset
          const result = await fetchAllPages<FortnoxSupplierInvoiceListItem, SupplierInvoiceListResponse>(
            "/3/supplierinvoices",
            queryParams,
            (r) => r.SupplierInvoices || [],
            (r) => r.MetaInformation?.["@TotalResources"] || 0
          );
          invoices = result.items.map(normalizeInvoice);
          total = result.total;
          pagesFetched = result.pagesFetched;
          truncated = result.truncated;
          truncationReason = result.truncationReason;
        } else {
          // Single page request
          queryParams.limit = params.limit;
          queryParams.page = params.page;

          const response = await fortnoxRequest<SupplierInvoiceListResponse>("/3/supplierinvoices", "GET", undefined, queryParams);
          invoices = (response.SupplierInvoices || []).map(normalizeInvoice);
          total = response.MetaInformation?.["@TotalResources"] || invoices.length;
        }

        // Apply client-side amount filters
        if (params.min_amount !== undefined) {
          invoices = invoices.filter(inv => (inv.Total || 0) >= params.min_amount!);
        }
        if (params.max_amount !== undefined) {
          invoices = invoices.filter(inv => (inv.Total || 0) <= params.max_amount!);
        }

        // Build pagination metadata
        const paginationMeta = params.fetch_all
          ? {
              total,
              count: invoices.length,
              fetched_all: true,
              pages_fetched: pagesFetched,
              truncated,
              truncation_reason: truncationReason
            }
          : {
              ...buildPaginationMeta(total, params.page, params.limit, invoices.length),
              next_offset: params.page * params.limit < total ? params.page * params.limit : undefined
            };

        const output = {
          ...paginationMeta,
          period_description: params.period ? getPeriodDescription(params.period) : undefined,
          invoices: invoices.map((inv) => ({
            given_number: inv.GivenNumber,
            supplier_number: inv.SupplierNumber,
            supplier_name: inv.SupplierName || null,
            invoice_number: inv.InvoiceNumber || null,
            invoice_date: inv.InvoiceDate || null,
            due_date: inv.DueDate || null,
            total: inv.Total || 0,
            balance: inv.Balance || 0,
            currency: inv.Currency || "SEK",
            booked: inv.Booked ?? false,
            cancelled: inv.Cancelled ?? false,
            status: getSupplierInvoiceStatus(inv)
          }))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const title = params.period
            ? `Supplier Invoices - ${getPeriodDescription(params.period)}`
            : "Supplier Invoices";

          if (params.fetch_all) {
            const lines: string[] = [
              `# ${title}`,
              "",
              `Showing ${invoices.length} of ${total} total supplier invoices`,
              `(${pagesFetched} pages fetched)`
            ];

            if (truncated) {
              lines.push("");
              lines.push(`**Results truncated**: ${truncationReason}`);
            }

            lines.push("");

            for (const inv of invoices) {
              const status = getSupplierInvoiceStatus(inv);
              lines.push(`## Supplier Invoice #${inv.GivenNumber}`);
              lines.push(`- **Supplier**: ${inv.SupplierName || inv.SupplierNumber}`);
              lines.push(`- **Invoice Number**: ${inv.InvoiceNumber || "-"}`);
              lines.push(`- **Date**: ${formatDisplayDate(inv.InvoiceDate)} | **Due**: ${formatDisplayDate(inv.DueDate)}`);
              lines.push(`- **Total**: ${formatMoney(inv.Total, inv.Currency)} | **Balance**: ${formatMoney(inv.Balance, inv.Currency)}`);
              lines.push(`- **Status**: ${status.toUpperCase()}`);
              lines.push("");
            }

            textContent = lines.join("\n");
          } else {
            textContent = formatListMarkdown(
              title,
              invoices,
              total,
              params.page,
              params.limit,
              (inv) => {
                const status = getSupplierInvoiceStatus(inv);
                return `## Supplier Invoice #${inv.GivenNumber}\n` +
                  `- **Supplier**: ${inv.SupplierName || inv.SupplierNumber}\n` +
                  `- **Invoice Number**: ${inv.InvoiceNumber || "-"}\n` +
                  `- **Date**: ${formatDisplayDate(inv.InvoiceDate)} | **Due**: ${formatDisplayDate(inv.DueDate)}\n` +
                  `- **Total**: ${formatMoney(inv.Total, inv.Currency)} | **Balance**: ${formatMoney(inv.Balance, inv.Currency)}\n` +
                  `- **Status**: ${status.toUpperCase()}`;
              }
            );
          }
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Get single supplier invoice
  server.registerTool(
    "fortnox_get_supplier_invoice",
    {
      title: "Get Fortnox Supplier Invoice",
      description: `Retrieve detailed information about a specific supplier invoice including all line items.

Args:
  - given_number (string): The supplier invoice given number to retrieve (required)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Complete supplier invoice details including supplier info, dates, amounts, line items, and payment status.`,
      inputSchema: GetSupplierInvoiceSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: GetSupplierInvoiceInput) => {
      try {
        const response = await fortnoxRequest<SupplierInvoiceResponse>(
          `/3/supplierinvoices/${encodeURIComponent(params.given_number)}`
        );
        const invoice = normalizeInvoice(response.SupplierInvoice);

        const output = {
          given_number: invoice.GivenNumber,
          supplier_number: invoice.SupplierNumber,
          supplier_name: invoice.SupplierName || null,
          invoice_number: invoice.InvoiceNumber || null,
          invoice_date: invoice.InvoiceDate || null,
          due_date: invoice.DueDate || null,
          total: invoice.Total || 0,
          balance: invoice.Balance || 0,
          currency: invoice.Currency || "SEK",
          ocr: invoice.OCR || null,
          booked: invoice.Booked ?? false,
          cancelled: invoice.Cancelled ?? false,
          credit: invoice.Credit ?? false,
          payment_pending: invoice.PaymentPending ?? false,
          status: getSupplierInvoiceStatus(invoice),
          vat_type: invoice.VATType || null,
          // GET returns the booking voucher in Vouchers[]; the bookkeep response uses flat fields.
          voucher_series: invoice.VoucherSeries || bookingVoucher(invoice)?.Series || null,
          voucher_number: invoice.VoucherNumber ?? toNumOrNull(bookingVoucher(invoice)?.Number),
          voucher_year: invoice.VoucherYear ?? toNumOrNull(bookingVoucher(invoice)?.Year),
          comments: invoice.Comments || null,
          rows: (invoice.SupplierInvoiceRows || []).map((row) => ({
            article_number: row.ArticleNumber || null,
            account: row.Account || null,
            account_description: row.AccountDescription || null,
            debit: row.Debit || 0,
            credit: row.Credit || 0,
            total: row.Total || 0,
            transaction_information: row.TransactionInformation || null,
            project: row.Project || null,
            cost_center: row.CostCenter || null
          }))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const status = getSupplierInvoiceStatus(invoice).toUpperCase();

          const lines = [
            `# Supplier Invoice #${invoice.GivenNumber}`,
            "",
            `**Status**: ${status}${invoice.PaymentPending ? " (Payment Pending)" : ""}`,
            "",
            "## Supplier",
            `- **Number**: ${invoice.SupplierNumber}`,
            `- **Name**: ${invoice.SupplierName || "-"}`,
            "",
            "## Invoice Details",
            `- **Invoice Number**: ${invoice.InvoiceNumber || "-"}`,
            `- **Invoice Date**: ${formatDisplayDate(invoice.InvoiceDate)}`,
            `- **Due Date**: ${formatDisplayDate(invoice.DueDate)}`,
            `- **OCR**: ${invoice.OCR || "-"}`,
            "",
            "## Amounts",
            `- **Total**: ${formatMoney(invoice.Total, invoice.Currency)}`,
            `- **Balance**: ${formatMoney(invoice.Balance, invoice.Currency)}`,
            ""
          ];

          if (invoice.SupplierInvoiceRows && invoice.SupplierInvoiceRows.length > 0) {
            lines.push("## Line Items", "");
            lines.push("| Account | Description | Debit | Credit |");
            lines.push("|---------|-------------|-------|--------|");
            for (const row of invoice.SupplierInvoiceRows) {
              lines.push(
                `| ${row.Account || "-"} | ${row.AccountDescription || "-"} | ${formatMoney(row.Debit)} | ${formatMoney(row.Credit)} |`
              );
            }
          }

          if (invoice.Comments) {
            lines.push("", "## Comments", invoice.Comments);
          }

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Approve supplier invoice for payment
  server.registerTool(
    "fortnox_approve_supplier_invoice",
    {
      title: "Approve Supplier Invoice for Payment",
      description: `Approve a supplier invoice for payment.

This approves the invoice and marks it ready for payment processing.

Args:
  - given_number (string): The supplier invoice given number to approve (required)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Confirmation that the invoice has been approved for payment.`,
      inputSchema: ApproveSupplierInvoiceSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params: ApproveSupplierInvoiceInput) => {
      try {
        const response = await fortnoxRequest<SupplierInvoiceResponse>(
          `/3/supplierinvoices/${encodeURIComponent(params.given_number)}/approvalpayment`,
          "PUT"
        );
        const invoice = normalizeInvoice(response.SupplierInvoice);

        const output = {
          success: true,
          message: `Supplier invoice #${invoice.GivenNumber} has been approved for payment`,
          given_number: invoice.GivenNumber,
          supplier_name: invoice.SupplierName || null,
          total: invoice.Total || 0,
          payment_pending: true
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          textContent = `# Supplier Invoice Approved\n\n` +
            `Supplier invoice **#${invoice.GivenNumber}** has been approved for payment.\n\n` +
            `**Supplier**: ${invoice.SupplierName || invoice.SupplierNumber}\n` +
            `**Total**: ${formatMoney(invoice.Total, invoice.Currency)}\n\n` +
            `The invoice is now marked as pending payment.`;
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Payables aging report
  server.registerTool(
    "fortnox_payables_report",
    {
      title: "Accounts Payable Aging Report",
      description: `Generate an accounts payable aging report for unpaid supplier invoices.

Answers questions like:
- "What supplier invoices are overdue?"
- "How much do we owe each supplier?"
- "Show me aging breakdown of payables"
- "Which supplier invoices over 10,000 SEK are unpaid?"

Args:
  - min_amount (number): Only include invoices with balance >= this amount, in each invoice's own currency
  - supplier_number (string): Filter by specific supplier
  - group_by ('supplier' | 'age_bucket' | 'both'): How to group report (default: both)
  - include_details (boolean): Include individual invoice list (default: true)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Aging report with summary, breakdowns by supplier and age bucket.

Currencies:
  Amounts are in each invoice's own currency (an invoice without a currency is SEK) and are never
  converted or added across currencies. Every total comes per currency in by_currency. The single
  totals (summary.total_payable_balance, total_invoice_amount and each group's total_balance) are
  given, with their currency, only when the invoices in that group share one currency; otherwise
  they are null.

Age Buckets:
  - not_due: Due date is in the future
  - 1-30 days: Overdue 1-30 days
  - 31-60 days: Overdue 31-60 days
  - 61-90 days: Overdue 61-90 days
  - 90+ days: Overdue more than 90 days

Examples:
  - Full payables report: (use defaults)
  - Large unpaid invoices: min_amount=50000
  - Specific supplier: supplier_number="1"`,
      inputSchema: PayablesReportSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: PayablesReportInput) => {
      try {
        // Build query params - fetch unpaid invoices
        const queryParams: Record<string, string | number | boolean | undefined> = {
          filter: "unpaid"
        };

        if (params.supplier_number) queryParams.suppliernumber = params.supplier_number;

        const result = await fetchAllPages<FortnoxSupplierInvoiceListItem, SupplierInvoiceListResponse>(
          "/3/supplierinvoices",
          queryParams,
          (r) => r.SupplierInvoices || [],
          (r) => r.MetaInformation?.["@TotalResources"] || 0
        );

        let invoices = result.items.map(normalizeInvoice);

        // Apply min_amount filter (in each invoice's own currency)
        if (params.min_amount !== undefined) {
          invoices = invoices.filter(inv => (inv.Balance || 0) >= params.min_amount!);
        }

        // Overall totals, per currency. Amounts in different currencies are never added together:
        // the single-number totals are only given when every invoice has the same currency.
        const currencyTotals = totalsByCurrency(invoices);
        const mixedCurrencies = currencyTotals.length > 1;
        const reportCurrency = singleCurrency(currencyTotals);
        const totalPayable = mixedCurrencies ? null : (currencyTotals[0]?.total_balance ?? 0);
        const totalInvoiceAmount = mixedCurrencies ? null : (currencyTotals[0]?.total_invoice_amount ?? 0);

        // Group by age bucket
        const byAgeBucket = new Map<AgeBucket, FortnoxSupplierInvoiceListItem[]>();
        const ageBucketOrder: AgeBucket[] = ["not_due", "1-30 days", "31-60 days", "61-90 days", "90+ days"];

        for (const bucket of ageBucketOrder) {
          byAgeBucket.set(bucket, []);
        }

        for (const inv of invoices) {
          const bucket = getAgeBucket(inv.DueDate);
          byAgeBucket.get(bucket)!.push(inv);
        }

        // Group by supplier
        const bySupplier = new Map<string, FortnoxSupplierInvoiceListItem[]>();

        for (const inv of invoices) {
          const key = inv.SupplierName || inv.SupplierNumber || "unknown";
          if (!bySupplier.has(key)) {
            bySupplier.set(key, []);
          }
          bySupplier.get(key)!.push(inv);
        }

        // Suppliers ordered by currency (SEK first), then by balance; a supplier with several currencies last.
        const supplierGroups = Array.from(bySupplier.entries())
          .map(([supplier, items]) => ({ supplier, ...groupSummary(items) }))
          .sort((a, b) => {
            if (a.currency === null || b.currency === null) {
              return (a.currency === null ? 1 : 0) - (b.currency === null ? 1 : 0);
            }
            return compareCurrency(a.currency, b.currency) || (b.total_balance ?? 0) - (a.total_balance ?? 0);
          });

        const sortedInvoices = [...invoices].sort(byCurrencyThenBalance);

        // Build output
        const output: Record<string, unknown> = {
          summary: {
            total_invoices: invoices.length,
            currency: reportCurrency,
            total_invoice_amount: totalInvoiceAmount,
            total_payable_balance: totalPayable,
            by_currency: currencyTotals,
            unique_suppliers: bySupplier.size,
            ...(mixedCurrencies ? {
              totals_note: "The invoices are in more than one currency, so total_invoice_amount and " +
                "total_payable_balance are null. See by_currency: amounts are in each invoice's own " +
                "currency and are not converted or added across currencies."
            } : {})
          },
          truncated: result.truncated,
          truncation_reason: result.truncationReason
        };

        // Add groupings based on params
        if (params.group_by === "age_bucket" || params.group_by === "both") {
          output.by_age_bucket = ageBucketOrder.map(bucket => ({
            bucket,
            ...groupSummary(byAgeBucket.get(bucket)!)
          }));
        }

        if (params.group_by === "supplier" || params.group_by === "both") {
          output.by_supplier = supplierGroups;
        }

        if (params.include_details) {
          output.invoices = sortedInvoices.map(inv => ({
            given_number: inv.GivenNumber,
            supplier_number: inv.SupplierNumber,
            supplier_name: inv.SupplierName || null,
            invoice_number: inv.InvoiceNumber || null,
            invoice_date: inv.InvoiceDate || null,
            due_date: inv.DueDate || null,
            currency: invoiceCurrency(inv),
            total: inv.Total || 0,
            balance: inv.Balance || 0,
            age_bucket: getAgeBucket(inv.DueDate)
          }));
        }

        // Format output
        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines: string[] = [
            "# Payables Aging Report (Accounts Payable)",
            ""
          ];

          if (result.truncated) {
            lines.push(`**Note**: ${result.truncationReason}`);
            lines.push("");
          }

          if (mixedCurrencies) {
            lines.push(
              `**Note**: The invoices are in ${currencyTotals.length} currencies ` +
              `(${currencyTotals.map(t => t.currency).join(", ")}). Amounts are shown per currency ` +
              `and are not converted or added together.`
            );
            lines.push("");
          }

          lines.push("## Summary");
          lines.push("");
          lines.push(`| Metric | Value |`);
          lines.push(`|--------|-------|`);
          lines.push(`| Unpaid Invoices | ${invoices.length} |`);
          if (!mixedCurrencies) {
            const currency = reportCurrency ?? "SEK";
            lines.push(`| Total Invoice Amount | ${formatMoney(totalInvoiceAmount!, currency)} |`);
            lines.push(`| **Total Payable** | **${formatMoney(totalPayable!, currency)}** |`);
          } else {
            for (const t of currencyTotals) {
              lines.push(`| Total Invoice Amount (${t.currency}) | ${formatMoney(t.total_invoice_amount, t.currency)} |`);
              lines.push(`| **Total Payable (${t.currency})** | **${formatMoney(t.total_balance, t.currency)}** |`);
            }
          }
          lines.push(`| Unique Suppliers | ${bySupplier.size} |`);

          if (params.group_by === "age_bucket" || params.group_by === "both") {
            lines.push("");
            lines.push("## Aging Breakdown");
            lines.push("");
            lines.push("| Age Bucket | Count | Balance |");
            lines.push("|------------|-------|---------|");

            for (const bucket of ageBucketOrder) {
              // One row per currency in the bucket.
              for (const t of totalsByCurrency(byAgeBucket.get(bucket)!)) {
                lines.push(`| ${bucket} | ${t.count} | ${formatMoney(t.total_balance, t.currency)} |`);
              }
            }
          }

          if (params.group_by === "supplier" || params.group_by === "both") {
            lines.push("");
            lines.push("## By Supplier");
            lines.push("");
            lines.push("| Supplier | Invoices | Balance |");
            lines.push("|----------|----------|---------|");

            // One row per supplier and currency.
            for (const entry of supplierGroups.slice(0, 20)) { // Limit to top 20 in markdown
              for (const t of entry.by_currency) {
                lines.push(`| ${entry.supplier} | ${t.count} | ${formatMoney(t.total_balance, t.currency)} |`);
              }
            }

            if (bySupplier.size > 20) {
              lines.push(`| ... and ${bySupplier.size - 20} more | | |`);
            }
          }

          if (params.include_details && invoices.length > 0) {
            lines.push("");
            lines.push("## Invoice Details");
            lines.push("");
            lines.push("| Invoice | Supplier | Due Date | Balance | Age |");
            lines.push("|---------|----------|----------|---------|-----|");

            const displayInvoices = sortedInvoices.slice(0, 50); // Limit to top 50 in markdown

            for (const inv of displayInvoices) {
              const bucket = getAgeBucket(inv.DueDate);
              lines.push(
                `| #${inv.GivenNumber} ` +
                `| ${inv.SupplierName || inv.SupplierNumber} ` +
                `| ${inv.DueDate || "-"} ` +
                `| ${formatMoney(inv.Balance, invoiceCurrency(inv))} ` +
                `| ${bucket} |`
              );
            }

            if (invoices.length > 50) {
              lines.push(`| ... and ${invoices.length - 50} more | | | | |`);
            }
          }

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );
}
