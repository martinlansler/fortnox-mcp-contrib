import { describe, it, expect } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import { FortnoxApiError, handleApiError, parseRetryAfter } from "./api.js";

function axiosError(status: number, headers: Record<string, string> = {}, data: unknown = {}) {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_RESPONSE", config, null, {
    status, statusText: "", data, headers, config
  });
}

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates as milliseconds", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter("0.5")).toBe(500);
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:03 GMT", now)).toBe(3000);
    expect(parseRetryAfter("Wed, 31 Dec 2025 23:59:00 GMT", now)).toBe(0);
  });
  it("returns undefined for a missing or unreadable header", () => {
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter("")).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
  });
});

describe("handleApiError", () => {
  it("keeps the message and adds the status and Retry-After", () => {
    const e = handleApiError(axiosError(429, { "retry-after": "3" }), "/3/supplierinvoicepayments/1");
    expect(e).toBeInstanceOf(FortnoxApiError);
    expect(e.message).toMatch(/^\[\/3\/supplierinvoicepayments\/1\] Rate limit exceeded/);
    expect(e).toMatchObject({ status: 429, retryAfterMs: 3000 });
  });
  it("carries the status of server and client errors, without Retry-After when there is none", () => {
    expect(handleApiError(axiosError(503))).toMatchObject({ status: 503, retryAfterMs: undefined });
    expect(handleApiError(axiosError(404)).message).toMatch(/Resource not found/);
    expect(handleApiError(axiosError(404))).toMatchObject({ status: 404 });
  });
  it("leaves errors without a response as plain errors", () => {
    const e = handleApiError(new Error("timeout of 30000ms exceeded"));
    expect(e).not.toBeInstanceOf(FortnoxApiError);
    expect(e.message).toMatch(/timed out/);
  });
});
