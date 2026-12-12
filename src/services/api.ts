import axios, { AxiosError, AxiosRequestConfig } from "axios";
import { getTokenProvider } from "../auth/index.js";
import { getCurrentUserId } from "../auth/context.js";
import {
  FORTNOX_API_BASE_URL,
  RATE_LIMIT_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
  MAX_FETCH_ALL_RESULTS,
  MAX_FETCH_ALL_PAGES,
  FETCH_ALL_PAGE_SIZE,
  FETCH_ALL_DELAY_MS
} from "../constants.js";

// Rate limiting state
let requestTimestamps: number[] = [];

/** Callers take their turn here one at a time; see waitForRateLimit. */
let rateLimitQueue: Promise<void> = Promise.resolve();

/**
 * Rate limiter for the Fortnox API (25 requests per 5 seconds). Callers are served one at a time,
 * and each checks the window again after waiting. Otherwise concurrent callers that waited for
 * the same free slot would wake together and all send, going past the limit (Fortnox then
 * answers 429).
 */
export function waitForRateLimit(): Promise<void> {
  const turn = rateLimitQueue.then(takeRateLimitSlot);
  rateLimitQueue = turn.catch(() => undefined);
  return turn;
}

/** Empty the rate limiter's window and queue. For tests. */
export function resetRateLimiter(): void {
  requestTimestamps = [];
  rateLimitQueue = Promise.resolve();
}

async function takeRateLimitSlot(): Promise<void> {
  for (;;) {
    const now = Date.now();
    // Remove timestamps outside the window
    requestTimestamps = requestTimestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    if (requestTimestamps.length < RATE_LIMIT_REQUESTS) {
      requestTimestamps.push(now);
      return;
    }
    // At the limit: wait for the oldest request to leave the window, then check again.
    const waitTime = RATE_LIMIT_WINDOW_MS - (now - requestTimestamps[0]) + 50; // +50ms buffer
    await new Promise((resolve) => setTimeout(resolve, Math.max(waitTime, 1)));
  }
}

/**
 * Make an authenticated request to the Fortnox API
 * Automatically uses the current user context in remote mode
 */
export async function fortnoxRequest<T>(
  endpoint: string,
  method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
  data?: unknown,
  params?: Record<string, string | number | boolean | undefined>
): Promise<T> {
  await waitForRateLimit();

  // Get access token using the token provider
  // In local mode, userId is undefined and ignored
  // In remote mode, userId comes from the request context
  const tokenProvider = getTokenProvider();
  const userId = getCurrentUserId();
  const accessToken = await tokenProvider.getAccessToken(userId);

  // Clean undefined params
  const cleanParams: Record<string, string | number | boolean> = {};
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        cleanParams[key] = value;
      }
    }
  }

  const config: AxiosRequestConfig = {
    method,
    url: `${FORTNOX_API_BASE_URL}${endpoint}`,
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "Accept": "application/json"
    },
    timeout: 30000,
    params: Object.keys(cleanParams).length > 0 ? cleanParams : undefined,
    data
  };

  try {
    const response = await axios(config);
    return response.data;
  } catch (error) {
    throw handleApiError(error, endpoint);
  }
}

/**
 * Upload a file to Fortnox with multipart/form-data (used by /3/inbox and
 * /3/archive, which do not accept JSON). Shares the rate limiter and token
 * handling with fortnoxRequest.
 */
export async function fortnoxUpload<T>(
  endpoint: string,
  content: Buffer,
  fileName: string,
  contentType: string,
  params?: Record<string, string | number | boolean | undefined>
): Promise<T> {
  await waitForRateLimit();

  const tokenProvider = getTokenProvider();
  const accessToken = await tokenProvider.getAccessToken(getCurrentUserId());

  const cleanParams: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined) cleanParams[key] = value;
  }

  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(content)], { type: contentType }), fileName);

  try {
    const response = await axios({
      method: "POST",
      url: `${FORTNOX_API_BASE_URL}${endpoint}`,
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json"
      },
      timeout: 60000,
      params: Object.keys(cleanParams).length > 0 ? cleanParams : undefined,
      data: form
    });
    return response.data;
  } catch (error) {
    throw handleApiError(error, endpoint);
  }
}

/**
 * An error from a Fortnox API response. The message is the same descriptive text as for any
 * other error; status and retryAfterMs let a caller tell a transient failure (429, 5xx) from a
 * permanent one. fortnoxRequest does not retry by itself.
 */
export class FortnoxApiError extends Error {
  constructor(
    message: string,
    /** HTTP status of the response */
    readonly status?: number,
    /** Delay asked for by the response's Retry-After header, in ms, when it has one */
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "FortnoxApiError";
  }
}

/**
 * Parse a Retry-After header (a delay in seconds, or an HTTP date) into milliseconds.
 * Returns undefined when the header is missing or unreadable.
 */
export function parseRetryAfter(value: unknown, now: number = Date.now()): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const date = Date.parse(text);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * Handle API errors with descriptive messages
 */
export function handleApiError(error: unknown, context?: string): Error {
  const prefix = context ? `[${context}] ` : "";

  if (error instanceof AxiosError) {
    const status = error.response?.status;
    const data = error.response?.data;

    // Extract Fortnox-specific error message
    const fortnoxError = data?.ErrorInformation?.message ||
      data?.ErrorInformation?.Message ||
      data?.message ||
      data?.error;

    const headers = error.response?.headers as Record<string, unknown> | undefined;
    const retryAfterMs = parseRetryAfter(headers?.["retry-after"]);
    const apiError = (message: string) => new FortnoxApiError(message, status, retryAfterMs);

    switch (status) {
      case 400:
        return apiError(
          `${prefix}Bad request: ${fortnoxError || "Invalid parameters"}. ` +
          `Check that all required fields are provided and values are valid.`
        );
      case 401:
        return apiError(
          `${prefix}Authentication failed. The access token may be expired or invalid. ` +
          `Try refreshing authentication.`
        );
      case 403:
        return apiError(
          `${prefix}Permission denied. Your API credentials don't have access to this resource. ` +
          `Check your Fortnox app scopes.`
        );
      case 404:
        return apiError(
          `${prefix}Resource not found. The requested item does not exist or has been deleted.`
        );
      case 429:
        return apiError(
          `${prefix}Rate limit exceeded. Fortnox allows 25 requests per 5 seconds. ` +
          `Please wait before retrying.`
        );
      case 500:
      case 502:
      case 503:
        return apiError(
          `${prefix}Fortnox server error (${status}). The service may be temporarily unavailable. ` +
          `Please try again later.`
        );
      default:
        return apiError(
          `${prefix}API error ${status}: ${fortnoxError || JSON.stringify(data)}`
        );
    }
  }

  if (error instanceof Error) {
    if (error.message.includes("ECONNABORTED") || error.message.includes("timeout")) {
      return new Error(
        `${prefix}Request timed out. The Fortnox API is not responding. Please try again.`
      );
    }
    if (error.message.includes("ENOTFOUND") || error.message.includes("ECONNREFUSED")) {
      return new Error(
        `${prefix}Cannot connect to Fortnox API. Check your internet connection.`
      );
    }
    return new Error(`${prefix}${error.message}`);
  }

  return new Error(`${prefix}Unexpected error: ${String(error)}`);
}

/**
 * Format a date for Fortnox API (YYYY-MM-DD)
 */
export function formatDate(date: Date): string {
  return date.toISOString().split("T")[0];
}

/**
 * Parse a Fortnox date string to Date object
 */
export function parseDate(dateStr: string): Date {
  return new Date(dateStr);
}

/**
 * Configuration for fetchAllPages
 */
export interface FetchAllConfig {
  /** Maximum total results to fetch (default: MAX_FETCH_ALL_RESULTS) */
  maxResults?: number;
  /** Maximum pages to fetch (default: MAX_FETCH_ALL_PAGES) */
  maxPages?: number;
  /** Page size for each request (default: FETCH_ALL_PAGE_SIZE) */
  pageSize?: number;
  /** Delay between page requests in ms (default: FETCH_ALL_DELAY_MS) */
  delayBetweenPages?: number;
}

/**
 * Result from fetchAllPages
 */
export interface FetchAllResult<T> {
  /** All items fetched */
  items: T[];
  /** Total count from API (may be higher than items.length if truncated) */
  total: number;
  /** Number of pages fetched */
  pagesFetched: number;
  /** Whether results were truncated due to limits */
  truncated: boolean;
  /** Reason for truncation if truncated is true */
  truncationReason?: string;
}

/**
 * Delay execution for specified milliseconds
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Fetch all pages of a paginated Fortnox API endpoint
 *
 * This function automatically paginates through all results from a Fortnox endpoint.
 * It includes safety limits to prevent runaway queries and respects rate limits.
 *
 * @param endpoint - API endpoint (e.g., "/3/invoices")
 * @param params - Query parameters to pass to each request
 * @param extractItems - Function to extract items array from response
 * @param extractTotal - Function to extract total count from response
 * @param config - Optional configuration for limits and delays
 * @returns All items fetched with metadata about the fetch operation
 *
 * @example
 * const result = await fetchAllPages<Invoice, InvoiceListResponse>(
 *   "/3/invoices",
 *   { filter: "unpaid" },
 *   (r) => r.Invoices || [],
 *   (r) => r.MetaInformation?.["@TotalResources"] || 0
 * );
 */
export async function fetchAllPages<T, R>(
  endpoint: string,
  params: Record<string, string | number | boolean | undefined>,
  extractItems: (response: R) => T[],
  extractTotal: (response: R) => number,
  config?: FetchAllConfig
): Promise<FetchAllResult<T>> {
  const maxResults = config?.maxResults ?? MAX_FETCH_ALL_RESULTS;
  const maxPages = config?.maxPages ?? MAX_FETCH_ALL_PAGES;
  const pageSize = config?.pageSize ?? FETCH_ALL_PAGE_SIZE;
  const delayMs = config?.delayBetweenPages ?? FETCH_ALL_DELAY_MS;

  const allItems: T[] = [];
  let page = 1;
  let total = 0;
  let hasMore = true;
  let truncated = false;
  let truncationReason: string | undefined;

  while (hasMore) {
    // Check page limit
    if (page > maxPages) {
      truncated = true;
      truncationReason = `Reached maximum page limit (${maxPages} pages). Use filters to narrow results.`;
      break;
    }

    // Check result limit
    if (allItems.length >= maxResults) {
      truncated = true;
      truncationReason = `Reached maximum result limit (${maxResults} items). Use filters to narrow results.`;
      break;
    }

    // Make request
    const response = await fortnoxRequest<R>(endpoint, "GET", undefined, {
      ...params,
      limit: pageSize,
      page
    });

    const items = extractItems(response);
    total = extractTotal(response);

    if (items.length === 0) {
      hasMore = false;
    } else {
      allItems.push(...items);

      // Check if we've fetched all available items
      if (allItems.length >= total) {
        hasMore = false;
      } else {
        page++;
        // Delay to respect rate limits (except on last page)
        if (hasMore) {
          await delay(delayMs);
        }
      }
    }
  }

  return {
    items: allItems,
    total,
    pagesFetched: page,
    truncated,
    truncationReason
  };
}
