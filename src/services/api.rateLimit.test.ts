import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { resetRateLimiter, waitForRateLimit } from "./api.js";
import { RATE_LIMIT_REQUESTS, RATE_LIMIT_WINDOW_MS } from "../constants.js";

describe("waitForRateLimit", () => {
  beforeEach(() => { resetRateLimiter(); });
  afterEach(() => { vi.useRealTimers(); });

  it("never lets more than the limit through in any window, even with many callers waiting at once", async () => {
    vi.useFakeTimers({ now: 0 });
    const sent: number[] = [];
    // Three windows' worth of concurrent callers, as when a tool reads vouchers in parallel.
    const callers = Array.from({ length: RATE_LIMIT_REQUESTS * 3 }, () =>
      waitForRateLimit().then(() => { sent.push(Date.now()); }));
    await vi.advanceTimersByTimeAsync(RATE_LIMIT_WINDOW_MS * 4);
    await Promise.all(callers);
    expect(sent).toHaveLength(RATE_LIMIT_REQUESTS * 3);
    for (const t of sent) {
      const inWindow = sent.filter((u) => u >= t && u < t + RATE_LIMIT_WINDOW_MS).length;
      expect(inWindow).toBeLessThanOrEqual(RATE_LIMIT_REQUESTS);
    }
  });
});
