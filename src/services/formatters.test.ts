import { describe, it, expect } from "vitest";
import { buildToolResponse } from "./formatters.js";

describe("buildToolResponse", () => {
  const output = { customers: [{ name: "Acme AB", balance: 1000 }] };

  it("adds structuredContent to a JSON answer", () => {
    const res = buildToolResponse(JSON.stringify(output, null, 2), output);
    expect(res.structuredContent).toEqual(output);
    expect(JSON.parse(res.content[0].text)).toEqual(output);
  });

  it("leaves structuredContent out of a markdown answer, so clients show the markdown", () => {
    const res = buildToolResponse("# Customers\n\n| Name | Balance |\n|---|---|\n| Acme AB | 1 000 |", output);
    expect(res).not.toHaveProperty("structuredContent");
    expect(res.content[0].text).toMatch(/^# Customers/);
  });
});
