import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fortnoxRequest, fetchAllPages } from "../services/api.js";
import { ResponseFormat, FETCH_ALL_DELAY_MS } from "../constants.js";
import {
  buildToolResponse,
  buildErrorResponse,
  formatMoney,
  formatDisplayDate,
  formatListMarkdown,
  buildPaginationMeta
} from "../services/formatters.js";
import { periodToDateRange, getPeriodDescription } from "../services/dateHelpers.js";
import {
  ListVouchersSchema,
  GetVoucherSchema,
  CreateVoucherSchema,
  ListVoucherSeriesSchema,
  AccountActivitySchema,
  SearchVouchersSchema,
  type ListVouchersInput,
  type GetVoucherInput,
  type CreateVoucherInput,
  type ListVoucherSeriesInput,
  type AccountActivityInput,
  type SearchVouchersInput
} from "../schemas/vouchers.js";

// API response types
interface FortnoxVoucherRow {
  Account: number;
  Debit?: number;
  Credit?: number;
  /** Fortnox fills this with the account name; the row's own text is TransactionInformation. */
  Description?: string;
  TransactionInformation?: string;
  /** True for a row struck out by a correction; it does not count towards the voucher. */
  Removed?: boolean;
  CostCenter?: string;
  Project?: string;
}

interface FortnoxVoucher {
  VoucherSeries: string;
  VoucherNumber: number;
  Year: number;
  Description: string;
  TransactionDate: string;
  VoucherRows?: FortnoxVoucherRow[];
  "@url"?: string;
}

interface FortnoxVoucherListItem {
  VoucherSeries: string;
  VoucherNumber: number;
  Description: string;
  TransactionDate: string;
  /** Fortnox financial year ID the voucher belongs to */
  Year?: number;
  "@url"?: string;
}

/** Series + number only identify a voucher within one financial year. */
function totalsKey(v: FortnoxVoucherListItem, year: number | undefined): string {
  return `${year ?? ""}:${v.VoucherSeries}:${v.VoucherNumber}`;
}

interface VoucherListResponse {
  Vouchers: FortnoxVoucherListItem[];
  MetaInformation?: {
    "@TotalResources": number;
    "@TotalPages": number;
    "@CurrentPage": number;
  };
}

interface VoucherResponse {
  Voucher: FortnoxVoucher;
}

interface FortnoxVoucherSeries {
  Code: string;
  Description: string;
  Manual?: boolean;
  "@url"?: string;
}

interface VoucherSeriesListResponse {
  VoucherSeriesCollection: FortnoxVoucherSeries[];
}

/**
 * An amount in whole öre. Account totals are summed in öre, so they are exact and don't show
 * floating-point noise such as 1000.3000000000001.
 */
export function toOre(amount: number | undefined): number {
  const a = amount || 0;
  // Round half away from zero, the same for debit and credit amounts. The multiplication is in
  // binary, so a value with more than two decimals such as 1.005 can round down; Fortnox amounts
  // have two decimals, which this rounds exactly.
  return Math.sign(a) * Math.round(Math.abs(a) * 100);
}

/** Öre back to kronor; never -0, so a balanced account shows 0. */
export function fromOre(ore: number): number {
  return ore === 0 ? 0 : ore / 100;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Pause before reading a voucher a second time, long enough for Fortnox's rate-limit window to move. */
export const VOUCHER_RETRY_DELAY_MS = 5000;

export interface VoucherDetailFailure { voucher: string; error: string }

/**
 * Read each listed voucher in full, ten at a time. A voucher that can't be read (for example a
 * rate-limit 429) is read once more after a pause; one that still fails is reported in `failed`,
 * never silently left out, since a missing voucher makes totals and searches wrong.
 */
export async function fetchVoucherDetails(
  list: Array<{ VoucherSeries: string; VoucherNumber: number }>,
  financialYear: number | undefined,
  wait: (ms: number) => Promise<void> = sleep
): Promise<{ vouchers: FortnoxVoucher[]; failed: VoucherDetailFailure[] }> {
  const read = async (v: { VoucherSeries: string; VoucherNumber: number }) => {
    const detail = await fortnoxRequest<VoucherResponse>(
      `/3/vouchers/${encodeURIComponent(v.VoucherSeries)}/${v.VoucherNumber}`, "GET", undefined,
      { financialyear: financialYear });
    if (!detail?.Voucher) throw new Error("The response has no voucher.");
    return detail.Voucher;
  };
  const vouchers: FortnoxVoucher[] = [];
  const retry: Array<{ VoucherSeries: string; VoucherNumber: number }> = [];
  const batchSize = 10;
  for (let i = 0; i < list.length; i += batchSize) {
    const batch = list.slice(i, i + batchSize);
    const results = await Promise.allSettled(batch.map(read));
    results.forEach((r, j) => {
      if (r.status === "fulfilled") vouchers.push(r.value);
      else retry.push(batch[j]);
    });
    // A short pause between batches, as before; the rate limiter in fortnoxRequest does the rest.
    if (i + batchSize < list.length) await wait(FETCH_ALL_DELAY_MS);
  }
  const failed: VoucherDetailFailure[] = [];
  if (retry.length > 0) {
    await wait(VOUCHER_RETRY_DELAY_MS);
    for (const v of retry) {
      try {
        vouchers.push(await read(v));
      } catch (e) {
        failed.push({ voucher: `${v.VoucherSeries}${v.VoucherNumber}`, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return { vouchers, failed };
}

/**
 * The refusal when some vouchers couldn't be read: an answer without them would look complete but
 * be wrong. Up to three different errors are shown, temporary ones first; retrying is only
 * suggested when one looks temporary.
 */
export function incompleteMessage(failed: VoucherDetailFailure[]): string {
  const names = failed.slice(0, 10).map((f) => f.voucher).join(", ") + (failed.length > 10 ? ", ..." : "");
  // Each Fortnox error starts with its endpoint ("[/3/vouchers/E/2] ..."); without it the same error
  // on many vouchers reads the same, so it is shown once.
  const isTemporary = (e: string) => /rate limit|server error|timed? ?out|ECONN|ETIMEDOUT|network/i.test(e);
  const errors = [...new Set(failed.map((f) => f.error.replace(/^\[[^\]]*\]\s*/, "")))]
    .sort((a, b) => Number(isTemporary(b)) - Number(isTemporary(a)));
  const temporary = errors.some(isTemporary);
  const others = errors.length - 3;
  let shown = errors.slice(0, 3).join(" / ") + (others > 0 ? ` (and ${others} other error${others === 1 ? "" : "s"})` : "");
  if (!/[.!?]$/.test(shown)) shown += ".";
  return `Could not read ${failed.length} voucher(s) (${names}): ${shown} ` +
    `The answer would leave them out, so none is given.` +
    (temporary ? " Try again in a moment." : " Check that the vouchers still exist and can be read.");
}

/**
 * Register all voucher-related tools
 */
export function registerVoucherTools(server: McpServer): void {
  // List vouchers
  server.registerTool(
    "fortnox_list_vouchers",
    {
      title: "List Fortnox Vouchers",
      description: `List vouchers (accounting entries) from Fortnox.

Retrieves a paginated list of vouchers with optional filtering.

IMPORTANT: The financial_year parameter uses Fortnox sequential IDs (1, 2, 3...), NOT calendar years.
Use fortnox_list_financial_years first to find the correct ID for your target year.

Args:
  - limit (number): Max results per page, 1-100 (default: 20)
  - page (number): Page number for pagination (default: 1)
  - voucher_series (string): Filter by voucher series (e.g., 'A', 'B')
  - financial_year (number): Fortnox financial year ID (use fortnox_list_financial_years to find)
  - from_date (string): Filter vouchers from this date (YYYY-MM-DD)
  - to_date (string): Filter vouchers to this date (YYYY-MM-DD)
  - sort_by ('date' | 'number'): Sort client-side (Fortnox has no server-side voucher sort); fetches all matching vouchers first
  - sort_order ('ascending' | 'descending'): Sort direction (default: ascending)
  - include_totals (boolean): Add total_debit/total_credit per voucher (one extra request per voucher on the page)
  - response_format ('markdown' | 'json'): Output format

Returns:
  List of vouchers with series, number, description, and date.

Examples:
  - First call fortnox_list_financial_years to find that ID 4 = 2025
  - List vouchers for 2025: financial_year=4
  - List manual vouchers: voucher_series="A", financial_year=4`,
      inputSchema: ListVouchersSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: ListVouchersInput) => {
      try {
        let endpoint = "/3/vouchers";
        const queryParams: Record<string, string | number | boolean | undefined> = {
          limit: params.limit,
          page: params.page
        };

        // Use sublist endpoint if filtering by series
        if (params.voucher_series) {
          endpoint = `/3/vouchers/sublist/${encodeURIComponent(params.voucher_series)}`;
        }

        queryParams.financialyear = params.financial_year;
        if (params.from_date) queryParams.fromdate = params.from_date;
        if (params.to_date) queryParams.todate = params.to_date;

        let vouchers: FortnoxVoucherListItem[];
        let total: number;
        let truncationReason: string | undefined;
        if (params.sort_by) {
          // Fortnox /3/vouchers has no sort parameter: fetch the whole (filtered)
          // set, sort here, then return the requested page.
          const { limit: _l, page: _p, ...filterParams } = queryParams;
          const all = await fetchAllPages<FortnoxVoucherListItem, VoucherListResponse>(
            endpoint,
            filterParams,
            (r) => r.Vouchers || [],
            (r) => r.MetaInformation?.["@TotalResources"] || 0
          );
          const dir = params.sort_order === "descending" ? -1 : 1;
          const sorted = [...all.items].sort((a, b) => {
            const primary = params.sort_by === "date"
              ? a.TransactionDate.localeCompare(b.TransactionDate)
              : 0;
            return dir * (primary ||
              a.VoucherSeries.localeCompare(b.VoucherSeries) ||
              a.VoucherNumber - b.VoucherNumber);
          });
          total = all.truncated ? Math.max(all.total, sorted.length) : sorted.length;
          if (all.truncated) {
            truncationReason = `Sorted only the first ${sorted.length} of ${total} vouchers (${all.truncationReason}). ` +
              `Narrow the date range or series to sort the full set.`;
          }
          const start = (params.page - 1) * params.limit;
          vouchers = sorted.slice(start, start + params.limit);
        } else {
          const response = await fortnoxRequest<VoucherListResponse>(endpoint, "GET", undefined, queryParams);
          vouchers = response.Vouchers || [];
          total = response.MetaInformation?.["@TotalResources"] || vouchers.length;
        }

        // Optional per-voucher totals: the list endpoint has no amounts, so this
        // costs one extra request per voucher on the returned page.
        const totals = new Map<string, { debit: number; credit: number }>();
        if (params.include_totals) {
          for (const v of vouchers) {
            // Series + number is only unique within a financial year: always look up the
            // voucher's own year, or a date-filtered list in an older year gets the wrong totals.
            const year = v.Year ?? params.financial_year;
            if (year === undefined) {
              throw new Error("include_totals needs financial_year: Fortnox did not say which year the vouchers belong to.");
            }
            const detail = await fortnoxRequest<VoucherResponse>(
              `/3/vouchers/${encodeURIComponent(v.VoucherSeries)}/${v.VoucherNumber}`,
              "GET",
              undefined,
              { financialyear: year }
            );
            const rows = (detail.Voucher.VoucherRows || []).filter((r) => !r.Removed);
            totals.set(totalsKey(v, year), {
              // Summed in whole öre, so 1000.1 + 0.2 gives 1000.3 and not 1000.3000000000001.
              debit: fromOre(rows.reduce((sum, r) => sum + toOre(r.Debit), 0)),
              credit: fromOre(rows.reduce((sum, r) => sum + toOre(r.Credit), 0))
            });
          }
        }

        const output = {
          ...buildPaginationMeta(total, params.page, params.limit, vouchers.length),
          ...(truncationReason ? { truncated: true, truncation_reason: truncationReason } : {}),
          vouchers: vouchers.map((v) => {
            const t = totals.get(totalsKey(v, v.Year ?? params.financial_year));
            return {
              voucher_series: v.VoucherSeries,
              voucher_number: v.VoucherNumber,
              description: v.Description,
              transaction_date: v.TransactionDate,
              ...(t ? { total_debit: t.debit, total_credit: t.credit } : {})
            };
          })
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          textContent = formatListMarkdown(
            "Vouchers",
            vouchers,
            total,
            params.page,
            params.limit,
            (v) => `- **${v.VoucherSeries}${v.VoucherNumber}** (${formatDisplayDate(v.TransactionDate)}): ${v.Description}`
          );
          if (truncationReason) textContent += `\n\n⚠️ **Note**: ${truncationReason}`;
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Get single voucher
  server.registerTool(
    "fortnox_get_voucher",
    {
      title: "Get Fortnox Voucher",
      description: `Retrieve detailed information about a specific voucher including all accounting rows.

IMPORTANT: The financial_year parameter uses Fortnox sequential IDs (1, 2, 3...), NOT calendar years.
Use fortnox_list_financial_years first to find the correct ID for your target year.

Args:
  - voucher_series (string): Voucher series (e.g., 'A') (required)
  - voucher_number (number): Voucher number within the series (required)
  - financial_year (number): Fortnox financial year ID (use fortnox_list_financial_years to find)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Complete voucher details including all debit/credit rows.`,
      inputSchema: GetVoucherSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: GetVoucherInput) => {
      try {
        let endpoint = `/3/vouchers/${encodeURIComponent(params.voucher_series)}/${params.voucher_number}`;
        const queryParams: Record<string, string | number | boolean | undefined> = {};

        if (params.financial_year) {
          queryParams.financialyear = params.financial_year;
        }

        const response = await fortnoxRequest<VoucherResponse>(endpoint, "GET", undefined, queryParams);
        const voucher = response.Voucher;

        const output = {
          voucher_series: voucher.VoucherSeries,
          voucher_number: voucher.VoucherNumber,
          year: voucher.Year,
          description: voucher.Description,
          transaction_date: voucher.TransactionDate,
          rows: (voucher.VoucherRows || []).map((row) => ({
            account_number: row.Account,
            account_name: row.Description || null,
            transaction_information: row.TransactionInformation || null,
            debit: row.Debit || 0,
            credit: row.Credit || 0,
            removed: row.Removed ?? false,
            cost_center: row.CostCenter || null,
            project: row.Project || null
          })),
          // Totals exclude struck-out (removed) rows, matching what Fortnox shows as Summa.
          // Summed in whole öre, so 1000.1 + 0.2 gives 1000.3 and not 1000.3000000000001.
          total_debit: fromOre((voucher.VoucherRows || []).filter((r) => !r.Removed).reduce((sum, r) => sum + toOre(r.Debit), 0)),
          total_credit: fromOre((voucher.VoucherRows || []).filter((r) => !r.Removed).reduce((sum, r) => sum + toOre(r.Credit), 0))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines = [
            `# Voucher ${voucher.VoucherSeries}${voucher.VoucherNumber}`,
            "",
            `**Description**: ${voucher.Description}`,
            `**Date**: ${formatDisplayDate(voucher.TransactionDate)}`,
            `**Year**: ${voucher.Year}`,
            "",
            "## Accounting Rows",
            "",
            "| Account | Name | Transaction info | Debit | Credit |",
            "|---------|------|------------------|-------|--------|"
          ];

          let totalDebit = 0;
          let totalCredit = 0;

          for (const row of voucher.VoucherRows || []) {
            const strike = (t: string) => (row.Removed ? `~~${t}~~` : t);
            if (!row.Removed) {
              totalDebit += row.Debit || 0;
              totalCredit += row.Credit || 0;
            }
            lines.push(
              `| ${strike(String(row.Account))} | ${strike(row.Description || "-")} | ${row.TransactionInformation || "-"} | ${row.Debit ? strike(formatMoney(row.Debit)) : ""} | ${row.Credit ? strike(formatMoney(row.Credit)) : ""} |` +
              (row.Removed ? " (removed)" : "")
            );
          }

          lines.push(`| **Total** | | | **${formatMoney(totalDebit)}** | **${formatMoney(totalCredit)}** |`);

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Create voucher
  server.registerTool(
    "fortnox_create_voucher",
    {
      title: "Create Fortnox Voucher",
      description: `Create a new voucher (manual accounting entry) in Fortnox.

IMPORTANT: The sum of debits must equal the sum of credits (balanced entry).

Args:
  - voucher_series (string): Voucher series (e.g., 'A', 'B') (required)
  - description (string): Voucher description (required)
  - transaction_date (string): Transaction date YYYY-MM-DD (required)
  - rows (array): Accounting rows, minimum 2 (required)
    - Each row: { account_number, debit?, credit?, description?, cost_center?, project? }
      (row description is written to Fortnox TransactionInformation, the "Transaktionsinfo" column)
  - financial_year (number): Fortnox financial year ID; optional, Fortnox derives it from the date
  - cost_center (string): Default cost center for all rows
  - project (string): Default project for all rows

Returns:
  The created voucher with assigned voucher number.

Example:
  Create a cash payment voucher:
  {
    "voucher_series": "A",
    "description": "Office supplies payment",
    "transaction_date": "2025-01-24",
    "rows": [
      { "account_number": 6110, "debit": 500, "description": "Office supplies" },
      { "account_number": 1910, "credit": 500, "description": "Cash" }
    ]
  }`,
      inputSchema: CreateVoucherSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (params: CreateVoucherInput) => {
      try {
        // Validate that debits equal credits
        let totalDebit = 0;
        let totalCredit = 0;
        for (const row of params.rows) {
          totalDebit += row.debit || 0;
          totalCredit += row.credit || 0;
        }

        if (Math.abs(totalDebit - totalCredit) > 0.01) {
          return buildErrorResponse(
            new Error(
              `Voucher is not balanced. Total debit (${totalDebit}) must equal total credit (${totalCredit}).`
            )
          );
        }

        const voucherData: Record<string, unknown> = {
          VoucherSeries: params.voucher_series,
          Description: params.description,
          TransactionDate: params.transaction_date,
          VoucherRows: params.rows.map((row) => {
            const voucherRow: Record<string, unknown> = {
              Account: row.account_number
            };
            if (row.debit !== undefined && row.debit > 0) voucherRow.Debit = row.debit;
            if (row.credit !== undefined && row.credit > 0) voucherRow.Credit = row.credit;
            // Fortnox overwrites a row's Description with the account name; the row text
            // shown as "Transaktionsinfo" is TransactionInformation.
            if (row.description) voucherRow.TransactionInformation = row.description;
            if (row.cost_center || params.cost_center) {
              voucherRow.CostCenter = row.cost_center || params.cost_center;
            }
            if (row.project || params.project) {
              voucherRow.Project = row.project || params.project;
            }
            return voucherRow;
          })
        };

        const response = await fortnoxRequest<VoucherResponse>(
          "/3/vouchers",
          "POST",
          { Voucher: voucherData },
          params.financial_year ? { financialyear: params.financial_year } : undefined
        );
        const voucher = response.Voucher;

        const output = {
          success: true,
          message: `Voucher ${voucher.VoucherSeries}${voucher.VoucherNumber} created successfully`,
          voucher_series: voucher.VoucherSeries,
          voucher_number: voucher.VoucherNumber,
          voucher_year: voucher.Year,
          description: voucher.Description,
          transaction_date: voucher.TransactionDate
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          textContent = `# Voucher Created\n\n` +
            `**Voucher**: ${voucher.VoucherSeries}${voucher.VoucherNumber}\n` +
            `**Description**: ${voucher.Description}\n` +
            `**Date**: ${formatDisplayDate(voucher.TransactionDate)}\n` +
            `**Total**: ${formatMoney(totalDebit)}\n\n` +
            `Voucher has been successfully created and booked.`;
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // List voucher series
  server.registerTool(
    "fortnox_list_voucher_series",
    {
      title: "List Fortnox Voucher Series",
      description: `List available voucher series in Fortnox.

Voucher series are used to categorize vouchers (e.g., 'A' for manual entries, 'B' for bank, etc.).

Args:
  - response_format ('markdown' | 'json'): Output format

Returns:
  List of voucher series with code, description, and whether manual entries are allowed.`,
      inputSchema: ListVoucherSeriesSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: ListVoucherSeriesInput) => {
      try {
        const response = await fortnoxRequest<VoucherSeriesListResponse>("/3/voucherseries");
        const series = response.VoucherSeriesCollection || [];

        const output = {
          count: series.length,
          series: series.map((s) => ({
            code: s.Code,
            description: s.Description,
            manual: s.Manual ?? false
          }))
        };

        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines = [
            "# Voucher Series",
            "",
            "| Code | Description | Manual |",
            "|------|-------------|--------|"
          ];

          for (const s of series) {
            lines.push(`| ${s.Code} | ${s.Description} | ${s.Manual ? "Yes" : "No"} |`);
          }

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Account Activity Tool - Filter vouchers by account number
  server.registerTool(
    "fortnox_account_activity",
    {
      title: "Account Activity Report",
      description: `Show all voucher transactions affecting specific account(s).

IMPORTANT: The financial_year parameter uses Fortnox sequential IDs (1, 2, 3...), NOT calendar years.
Use fortnox_list_financial_years first to find the correct ID for your target year.

Common use cases:
- Rent expenses: account_number=5010 (or 5010-5099 range)
- Salary costs: account_range={ from: 7000, to: 7999 }
- Bank transactions: account_number=1930
- Revenue analysis: account_range={ from: 3000, to: 3999 }

Note: This tool fetches voucher details and filters client-side since the Fortnox API
doesn't support native account filtering. Use date ranges to limit the scan.

Args:
  - account_number (number): Single account number to filter by (1000-9999)
  - account_numbers (array): Multiple account numbers to filter by (max 20)
  - account_range (object): Account range { from: 3000, to: 3999 }
  - financial_year (number): Fortnox financial year ID (use fortnox_list_financial_years to find)
  - period ('today' | ... | 'last_year'): Convenience date period filter
  - from_date (string): Filter vouchers from this date (YYYY-MM-DD)
  - to_date (string): Filter vouchers to this date (YYYY-MM-DD)
  - voucher_series (string): Filter by voucher series (e.g., 'A')
  - include_summary (boolean): Include totals per account (default: true)
  - max_vouchers (number): Max vouchers to scan, 10-500 (default: 500)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Transactions matching the account criteria with optional summary. In the summary, totals are
  rounded to two decimals and net_change is debit minus credit: positive when the debit side grew
  (e.g. more money on 1930, a larger cost), negative when a liability or revenue account grew.

Examples:
  - First call fortnox_list_financial_years to find that ID 4 = 2025
  - Bank transactions this month: account_number=1930, financial_year=4, period="this_month"
  - Salary costs: account_range={ from: 7000, to: 7999 }, financial_year=4
  - Rent expenses: account_number=5010, financial_year=4`,
      inputSchema: AccountActivitySchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: AccountActivityInput) => {
      try {
        if (params.account_number === undefined && params.account_numbers === undefined && params.account_range === undefined) {
          throw new Error("Must specify at least one of: account_number, account_numbers, or account_range");
        }

        // Build account filter set
        const accountFilter = new Set<number>();
        if (params.account_number !== undefined) {
          accountFilter.add(params.account_number);
        }
        if (params.account_numbers) {
          params.account_numbers.forEach(n => accountFilter.add(n));
        }
        let accountRangeFrom: number | undefined;
        let accountRangeTo: number | undefined;
        if (params.account_range) {
          accountRangeFrom = params.account_range.from;
          accountRangeTo = params.account_range.to;
        }

        // Build query params
        const queryParams: Record<string, string | number | boolean | undefined> = {
          financialyear: params.financial_year
        };

        // Handle period convenience filter
        let dateRangeDescription: string | undefined;
        if (params.period) {
          const dateRange = periodToDateRange(params.period);
          queryParams.fromdate = dateRange.from_date;
          queryParams.todate = dateRange.to_date;
          dateRangeDescription = getPeriodDescription(params.period);
        } else {
          if (params.from_date) queryParams.fromdate = params.from_date;
          if (params.to_date) queryParams.todate = params.to_date;
          if (params.from_date || params.to_date) {
            dateRangeDescription = `${params.from_date || "start"} to ${params.to_date || "end"}`;
          }
        }

        // Determine endpoint based on series filter
        let endpoint = "/3/vouchers";
        if (params.voucher_series) {
          endpoint = `/3/vouchers/sublist/${encodeURIComponent(params.voucher_series)}`;
        }

        // Fetch voucher list
        const result = await fetchAllPages<FortnoxVoucherListItem, VoucherListResponse>(
          endpoint,
          queryParams,
          (r) => r.Vouchers || [],
          (r) => r.MetaInformation?.["@TotalResources"] || 0,
          { maxResults: params.max_vouchers, maxPages: Math.ceil(params.max_vouchers / 100) }
        );

        const voucherList = result.items;
        const totalVouchers = result.total;

        // Helper to check if account matches filter
        const accountMatches = (account: number): boolean => {
          if (accountFilter.has(account)) return true;
          if (accountRangeFrom !== undefined && accountRangeTo !== undefined) {
            return account >= accountRangeFrom && account <= accountRangeTo;
          }
          return false;
        };

        // Batch fetch voucher details with rate limiting
        const matchingTransactions: Array<{
          voucher_series: string;
          voucher_number: number;
          transaction_date: string;
          voucher_description: string;
          account: number;
          description: string | null;
          transaction_information: string | null;
          debit: number;
          credit: number;
        }> = [];

        // Debit and credit per account, in whole öre.
        const accountSummary = new Map<number, { debit: number; credit: number; count: number }>();

        const fetched = await fetchVoucherDetails(voucherList, params.financial_year);
        if (fetched.failed.length > 0) return buildErrorResponse(new Error(incompleteMessage(fetched.failed)));

        {
          const details = fetched.vouchers;

          // Process results
          for (const voucher of details) {
            if (!voucher || !voucher.VoucherRows) continue;

            for (const row of voucher.VoucherRows) {
              if (row.Removed) continue;
              if (accountMatches(row.Account)) {
                matchingTransactions.push({
                  voucher_series: voucher.VoucherSeries,
                  voucher_number: voucher.VoucherNumber,
                  transaction_date: voucher.TransactionDate,
                  voucher_description: voucher.Description,
                  account: row.Account,
                  description: row.Description || null,
                  transaction_information: row.TransactionInformation || null,
                  debit: row.Debit || 0,
                  credit: row.Credit || 0
                });

                // Update summary
                if (params.include_summary) {
                  const existing = accountSummary.get(row.Account) || { debit: 0, credit: 0, count: 0 };
                  existing.debit += toOre(row.Debit);
                  existing.credit += toOre(row.Credit);
                  existing.count += 1;
                  accountSummary.set(row.Account, existing);
                }
              }
            }
          }

        }

        // Sort transactions by date descending
        matchingTransactions.sort((a, b) =>
          b.transaction_date.localeCompare(a.transaction_date) ||
          a.voucher_series.localeCompare(b.voucher_series) ||
          b.voucher_number - a.voucher_number
        );

        // Build output
        const summaryArray = params.include_summary
          ? Array.from(accountSummary.entries())
              .map(([account, data]) => ({
                account,
                total_debit: fromOre(data.debit),
                total_credit: fromOre(data.credit),
                // Debit minus credit, as in a balance report: positive when the debit side grew
                // (more money on a bank account, a larger cost), negative for a growing liability.
                net_change: fromOre(data.debit - data.credit),
                transaction_count: data.count
              }))
              .sort((a, b) => a.account - b.account)
          : undefined;

        const output: Record<string, unknown> = {
          filter: {
            accounts: Array.from(accountFilter),
            account_range: params.account_range || null,
            financial_year: params.financial_year,
            date_range: dateRangeDescription || null,
            voucher_series: params.voucher_series || null
          },
          vouchers_scanned: voucherList.length,
          total_vouchers_available: totalVouchers,
          truncated: result.truncated,
          truncation_reason: result.truncationReason,
          matching_transactions: matchingTransactions.length,
          summary: summaryArray,
          transactions: matchingTransactions
        };

        // Format output
        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const accountDesc = params.account_number
            ? `Account ${params.account_number}`
            : params.account_range
              ? `Accounts ${params.account_range.from}-${params.account_range.to}`
              : `Accounts ${Array.from(accountFilter).join(", ")}`;

          const lines: string[] = [
            `# Account Activity: ${accountDesc}`,
            ""
          ];

          if (dateRangeDescription) {
            lines.push(`**Period**: ${dateRangeDescription}`);
          }
          lines.push(`**Financial Year**: ${params.financial_year}`);
          lines.push(`**Vouchers Scanned**: ${voucherList.length} | **Matching Transactions**: ${matchingTransactions.length}`);

          if (result.truncated) {
            lines.push("");
            lines.push(`⚠️ **Note**: ${result.truncationReason}`);
          }

          if (summaryArray && summaryArray.length > 0) {
            lines.push("");
            lines.push("## Summary");
            lines.push("");
            lines.push("| Account | Total Debit | Total Credit | Net (Debit − Credit) | Transactions |");
            lines.push("|---------|-------------|--------------|------------|--------------|");

            for (const s of summaryArray) {
              lines.push(
                `| ${s.account} | ${formatMoney(s.total_debit)} | ${formatMoney(s.total_credit)} | ${formatMoney(s.net_change)} | ${s.transaction_count} |`
              );
            }
          }

          if (matchingTransactions.length > 0) {
            lines.push("");
            lines.push("## Transactions");
            lines.push("");
            lines.push("| Date | Voucher | Account | Description | Debit | Credit |");
            lines.push("|------|---------|---------|-------------|-------|--------|");

            const displayLimit = 100;
            const displayTransactions = matchingTransactions.slice(0, displayLimit);

            for (const t of displayTransactions) {
              lines.push(
                `| ${formatDisplayDate(t.transaction_date)} | ${t.voucher_series}${t.voucher_number} | ${t.account} | ${t.description || t.voucher_description} | ${formatMoney(t.debit)} | ${formatMoney(t.credit)} |`
              );
            }

            if (matchingTransactions.length > displayLimit) {
              lines.push(`| ... | ... | ... | *${matchingTransactions.length - displayLimit} more transactions* | ... | ... |`);
            }
          } else {
            lines.push("");
            lines.push("*No transactions found matching the account criteria.*");
          }

          textContent = lines.join("\n");
        }

        return buildToolResponse(textContent, output);
      } catch (error) {
        return buildErrorResponse(error);
      }
    }
  );

  // Search Vouchers Tool - Text search in voucher descriptions
  server.registerTool(
    "fortnox_search_vouchers",
    {
      title: "Search Vouchers",
      description: `Search vouchers by description text.

IMPORTANT: The financial_year parameter uses Fortnox sequential IDs (1, 2, 3...), NOT calendar years.
Use fortnox_list_financial_years first to find the correct ID for your target year.

Performs client-side text search across voucher descriptions.

Args:
  - search_text (string): Text to search for in voucher descriptions (min 2 chars)
  - financial_year (number): Fortnox financial year ID (use fortnox_list_financial_years to find)
  - period ('today' | ... | 'last_year'): Convenience date period filter
  - from_date (string): Filter vouchers from this date (YYYY-MM-DD)
  - to_date (string): Filter vouchers to this date (YYYY-MM-DD)
  - voucher_series (string): Filter by voucher series (e.g., 'A')
  - case_sensitive (boolean): Case-sensitive search (default: false)
  - include_rows (boolean): Include voucher row details (default: false)
  - max_vouchers (number): Max vouchers to scan, 10-500 (default: 500)
  - response_format ('markdown' | 'json'): Output format

Returns:
  Vouchers with descriptions matching the search text.

Examples:
  - First call fortnox_list_financial_years to find that ID 4 = 2025
  - Find salary vouchers: search_text="salary", financial_year=4, period="this_year"
  - Find rent payments: search_text="rent", financial_year=4, voucher_series="B"`,
      inputSchema: SearchVouchersSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (params: SearchVouchersInput) => {
      try {
        // Build query params
        const queryParams: Record<string, string | number | boolean | undefined> = {
          financialyear: params.financial_year
        };

        // Handle period convenience filter
        let dateRangeDescription: string | undefined;
        if (params.period) {
          const dateRange = periodToDateRange(params.period);
          queryParams.fromdate = dateRange.from_date;
          queryParams.todate = dateRange.to_date;
          dateRangeDescription = getPeriodDescription(params.period);
        } else {
          if (params.from_date) queryParams.fromdate = params.from_date;
          if (params.to_date) queryParams.todate = params.to_date;
          if (params.from_date || params.to_date) {
            dateRangeDescription = `${params.from_date || "start"} to ${params.to_date || "end"}`;
          }
        }

        // Determine endpoint based on series filter
        let endpoint = "/3/vouchers";
        if (params.voucher_series) {
          endpoint = `/3/vouchers/sublist/${encodeURIComponent(params.voucher_series)}`;
        }

        // Fetch voucher list
        const result = await fetchAllPages<FortnoxVoucherListItem, VoucherListResponse>(
          endpoint,
          queryParams,
          (r) => r.Vouchers || [],
          (r) => r.MetaInformation?.["@TotalResources"] || 0,
          { maxResults: params.max_vouchers, maxPages: Math.ceil(params.max_vouchers / 100) }
        );

        const voucherList = result.items;
        const totalVouchers = result.total;

        // Prepare search
        const searchText = params.case_sensitive
          ? params.search_text
          : params.search_text.toLowerCase();

        const textMatches = (text: string | undefined): boolean => {
          if (!text) return false;
          const compareText = params.case_sensitive ? text : text.toLowerCase();
          return compareText.includes(searchText);
        };

        // First pass: filter by description in list
        const candidateVouchers = voucherList.filter(v => textMatches(v.Description));

        // If include_rows is true, we need to fetch details and also check row descriptions
        interface MatchingVoucher {
          voucher_series: string;
          voucher_number: number;
          transaction_date: string;
          description: string;
          matched_in: "description" | "row";
          rows?: Array<{
            account: number;
            description: string | null;
            debit: number;
            credit: number;
          }>;
        }

        const matchingVouchers: MatchingVoucher[] = [];

        if (params.include_rows) {
          // Fetch details for all vouchers (to check row descriptions too)
          const fetched = await fetchVoucherDetails(voucherList, params.financial_year);
          if (fetched.failed.length > 0) return buildErrorResponse(new Error(incompleteMessage(fetched.failed)));
          {
            const details = fetched.vouchers;

            for (const voucher of details) {
              if (!voucher) continue;

              const descriptionMatch = textMatches(voucher.Description);
              const rowMatch = voucher.VoucherRows?.some(row =>
                !row.Removed && (textMatches(row.Description) || textMatches(row.TransactionInformation)));

              if (descriptionMatch || rowMatch) {
                matchingVouchers.push({
                  voucher_series: voucher.VoucherSeries,
                  voucher_number: voucher.VoucherNumber,
                  transaction_date: voucher.TransactionDate,
                  description: voucher.Description,
                  matched_in: descriptionMatch ? "description" : "row",
                  rows: voucher.VoucherRows?.map(row => ({
                    account: row.Account,
                    description: row.Description || null,
                    debit: row.Debit || 0,
                    credit: row.Credit || 0
                  }))
                });
              }
            }

          }
        } else {
          // Just use the list descriptions
          for (const v of candidateVouchers) {
            matchingVouchers.push({
              voucher_series: v.VoucherSeries,
              voucher_number: v.VoucherNumber,
              transaction_date: v.TransactionDate,
              description: v.Description,
              matched_in: "description"
            });
          }
        }

        // Sort by date descending
        matchingVouchers.sort((a, b) =>
          b.transaction_date.localeCompare(a.transaction_date) ||
          a.voucher_series.localeCompare(b.voucher_series) ||
          b.voucher_number - a.voucher_number
        );

        // Build output
        const output: Record<string, unknown> = {
          search_text: params.search_text,
          case_sensitive: params.case_sensitive,
          financial_year: params.financial_year,
          date_range: dateRangeDescription || null,
          voucher_series: params.voucher_series || null,
          vouchers_scanned: voucherList.length,
          total_vouchers_available: totalVouchers,
          truncated: result.truncated,
          truncation_reason: result.truncationReason,
          matching_count: matchingVouchers.length,
          vouchers: matchingVouchers
        };

        // Format output
        let textContent: string;
        if (params.response_format === ResponseFormat.JSON) {
          textContent = JSON.stringify(output, null, 2);
        } else {
          const lines: string[] = [
            `# Voucher Search: "${params.search_text}"`,
            ""
          ];

          if (dateRangeDescription) {
            lines.push(`**Period**: ${dateRangeDescription}`);
          }
          lines.push(`**Financial Year**: ${params.financial_year}`);
          lines.push(`**Vouchers Scanned**: ${voucherList.length} | **Matches**: ${matchingVouchers.length}`);

          if (result.truncated) {
            lines.push("");
            lines.push(`⚠️ **Note**: ${result.truncationReason}`);
          }

          if (matchingVouchers.length > 0) {
            lines.push("");
            lines.push("## Results");
            lines.push("");

            const displayLimit = 50;
            const displayVouchers = matchingVouchers.slice(0, displayLimit);

            for (const v of displayVouchers) {
              lines.push(`### ${v.voucher_series}${v.voucher_number} (${formatDisplayDate(v.transaction_date)})`);
              lines.push(`**Description**: ${v.description}`);

              if (v.rows && v.rows.length > 0) {
                lines.push("");
                lines.push("| Account | Description | Debit | Credit |");
                lines.push("|---------|-------------|-------|--------|");
                for (const row of v.rows) {
                  const rowDesc = row.description || "-";
                  const highlight = textMatches(row.description || "") ? " **" : "";
                  lines.push(`| ${row.account} | ${highlight}${rowDesc}${highlight} | ${formatMoney(row.debit)} | ${formatMoney(row.credit)} |`);
                }
              }
              lines.push("");
            }

            if (matchingVouchers.length > displayLimit) {
              lines.push(`*... and ${matchingVouchers.length - displayLimit} more matches*`);
            }
          } else {
            lines.push("");
            lines.push(`*No vouchers found matching "${params.search_text}"*`);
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
