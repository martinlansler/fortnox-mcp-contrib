import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../services/api.js", () => ({
  fortnoxRequest: vi.fn(),
  fetchAllPages: vi.fn(),
  fortnoxUpload: vi.fn()
}));

import { mkdtemp, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fortnoxRequest, fortnoxUpload } from "../services/api.js";
import {
  resolveLocalPath, checkLinkTarget, findLocalFile, checkUploadName, checkGivenName, registerFileTools, uploadSearchDirs
} from "./files.js";

describe("resolveLocalPath", () => {
  it("maps Windows paths to WSL", () => {
    expect(resolveLocalPath("C:\\Users\\alice\\Downloads\\invoice 1.pdf", "/home/alice", "linux"))
      .toBe("/mnt/c/Users/alice/Downloads/invoice 1.pdf");
    expect(resolveLocalPath("\"D:/Receipts/a.pdf\"", "/home/alice", "linux")).toBe("/mnt/d/Receipts/a.pdf");
  });
  it("expands ~ and file:// URLs, and leaves POSIX paths alone", () => {
    expect(resolveLocalPath("~/docs/a.pdf", "/home/alice", "linux")).toBe("/home/alice/docs/a.pdf");
    expect(resolveLocalPath("file:///C:/Users/a/a%20b.pdf", "/home/alice", "linux")).toBe("/mnt/c/Users/a/a b.pdf");
    expect(resolveLocalPath("/mnt/c/x.pdf", "/home/alice", "linux")).toBe("/mnt/c/x.pdf");
  });
  it("keeps Windows paths on Windows", () => {
    expect(resolveLocalPath("C:\\x.pdf", "C:\\Users\\a", "win32")).toBe("C:\\x.pdf");
  });
});

describe("checkLinkTarget", () => {
  it("accepts an invoice or a complete voucher", () => {
    expect(checkLinkTarget({ given_number: "9" })).toBe("invoice");
    expect(checkLinkTarget({ voucher_series: "A", voucher_number: 2, voucher_year: 1 })).toBe("voucher");
  });
  it("rejects both, neither or an incomplete voucher", () => {
    expect(() => checkLinkTarget({ given_number: "9", voucher_series: "A" })).toThrow(/not both/);
    expect(() => checkLinkTarget({})).toThrow(/needs/);
    expect(() => checkLinkTarget({ voucher_series: "A", voucher_number: 2 })).toThrow(/needs/);
  });
});

describe("findLocalFile", () => {
  it("finds a bare name in the upload folders, newest first, and keeps full paths", async () => {
    const a = await mkdtemp(join(tmpdir(), "fx-a-"));
    const b = await mkdtemp(join(tmpdir(), "fx-b-"));
    await writeFile(join(a, "f.pdf"), "old");
    await writeFile(join(b, "f.pdf"), "new");
    await utimes(join(a, "f.pdf"), 1000, 1000);
    expect(await findLocalFile("f.pdf", [a, b])).toBe(join(b, "f.pdf"));
    expect(await findLocalFile(join(a, "f.pdf"), [b])).toBe(join(a, "f.pdf"));
    await expect(findLocalFile("missing.pdf", [a])).rejects.toThrow(/Found no file/);
  });
  it("finds 'x (1).pdf' when it is given as 'x 1.pdf' or 'x_1.pdf'", async () => {
    const d = await mkdtemp(join(tmpdir(), "fx-l-"));
    await writeFile(join(d, "receipt-2026-01 (1).pdf"), "x");
    expect(await findLocalFile("receipt-2026-01 1.pdf", [d])).toBe(join(d, "receipt-2026-01 (1).pdf"));
    expect(await findLocalFile("receipt-2026-01_1.pdf", [d])).toBe(join(d, "receipt-2026-01 (1).pdf"));
  });
});

describe("uploadSearchDirs", () => {
  it("searches Downloads and Desktop in the home folder, or only FORTNOX_UPLOAD_DIRS", async () => {
    const dirs = await uploadSearchDirs({}, "/home/alice");
    expect(dirs.slice(0, 2)).toEqual(["/home/alice/Downloads", "/home/alice/Desktop"]);
    expect(await uploadSearchDirs({ FORTNOX_UPLOAD_DIRS: "~/inbox; /tmp/x" }, "/home/alice")).toEqual(["/home/alice/inbox", "/tmp/x"]);
  });
});

describe("checkUploadName", () => {
  it("accepts PDFs and images and refuses anything else", () => {
    expect(checkUploadName("invoice.PDF")).toBe("application/pdf");
    expect(() => checkUploadName("/proc/self/environ")).toThrow(/Only PDF and image/);
    expect(() => checkUploadName("/home/alice/.ssh/id_rsa")).toThrow(/Only PDF and image/);
  });
});

describe("registerFileTools", () => {
  const tools = (allowLocalFiles: boolean) => {
    const server = new McpServer({ name: "test", version: "0" });
    registerFileTools(server, { allowLocalFiles });
    return (server as unknown as { _registeredTools: Record<string, { inputSchema: { shape: Record<string, unknown> } }> })._registeredTools;
  };
  it("offers path-based upload only when local files are allowed", () => {
    const local = tools(true);
    expect(local.fortnox_upload_files).toBeDefined();
    expect("file_path" in local.fortnox_upload_to_inbox.inputSchema.shape).toBe(true);
    const remote = tools(false);
    expect(remote.fortnox_upload_files).toBeUndefined();
    expect("file_path" in remote.fortnox_upload_to_inbox.inputSchema.shape).toBe(false);
  });
});

describe("checkGivenName", () => {
  it("refuses a given extension that is not PDF/image", () => {
    expect(() => checkGivenName("notes.txt")).toThrow(/Only PDF and image/);
    expect(() => checkGivenName("C:\\Users\\alice\\Downloads\\report.docx")).toThrow(/Only PDF and image/);
    expect(() => checkGivenName("~/invoice.PDF")).not.toThrow();
  });
  it("leaves a name without an extension to the lookup", () => {
    expect(() => checkGivenName("invoice-1001")).not.toThrow();
    // A dot in a folder name is not the file's extension.
    expect(() => checkGivenName("/home/alice/my.docs/invoice-1001")).not.toThrow();
  });
});

describe("upload tools: file type before file lookup", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const upload = vi.mocked(fortnoxUpload);
  let dir: string;
  let savedDirs: string | undefined;

  const tool = (name: string): Handler => {
    const tools = new Map<string, Handler>();
    const server = { registerTool: (n: string, _def: unknown, handler: Handler) => tools.set(n, handler) };
    registerFileTools(server as never, { allowLocalFiles: true });
    return tools.get(name)!;
  };
  const text = async (name: string, args: Record<string, unknown>) => (await tool(name)(args)).content[0].text;

  beforeEach(async () => {
    upload.mockReset();
    upload.mockImplementation(async (_e, content, name) => ({ File: { Id: "file-1", Name: name, Size: content.length } }) as never);
    dir = await mkdtemp(join(tmpdir(), "fx-u-"));
    savedDirs = process.env.FORTNOX_UPLOAD_DIRS;
    process.env.FORTNOX_UPLOAD_DIRS = dir;
  });
  afterEach(() => {
    if (savedDirs === undefined) delete process.env.FORTNOX_UPLOAD_DIRS;
    else process.env.FORTNOX_UPLOAD_DIRS = savedDirs;
  });

  it("upload_to_inbox states the type rule for a missing non-PDF file", async () => {
    const out = await text("fortnox_upload_to_inbox", { file_path: "notes.txt" });
    expect(out).toMatch(/Only PDF and image/);
    expect(out).not.toMatch(/Found no file/);
    expect(upload).not.toHaveBeenCalled();
  });

  it("upload_to_inbox checks file_name before the lookup too", async () => {
    const out = await text("fortnox_upload_to_inbox", { file_path: "invoice-1001.pdf", file_name: "invoice-1001.txt" });
    expect(out).toMatch(/Only PDF and image/);
    expect(upload).not.toHaveBeenCalled();
  });

  it("upload_to_inbox still reports a missing PDF as not found", async () => {
    expect(await text("fortnox_upload_to_inbox", { file_path: "invoice-1001.pdf" })).toMatch(/Found no file/);
  });

  it("upload_to_inbox still checks the resolved path", async () => {
    await writeFile(join(dir, "invoice-1001"), "x");
    // No extension given: the lookup finds the file, then its path is refused.
    expect(await text("fortnox_upload_to_inbox", { file_path: "invoice-1001" })).toMatch(/Only PDF and image/);
    // A PDF file_name does not cover for a resolved file that is not a PDF.
    expect(await text("fortnox_upload_to_inbox", { file_path: "invoice-1001", file_name: "invoice-1001.pdf" }))
      .toMatch(/Only PDF and image/);
    expect(upload).not.toHaveBeenCalled();
  });

  it("upload_to_inbox uploads a loosely matched PDF", async () => {
    await writeFile(join(dir, "invoice-1001 (1).pdf"), "pdf");
    const out = JSON.parse(await text("fortnox_upload_to_inbox", { file_path: "invoice-1001 1.pdf" }));
    expect(out).toMatchObject({ success: true, file_id: "file-1", source_path: join(dir, "invoice-1001 (1).pdf") });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("upload_files states the type rule per listed file before the lookup", async () => {
    await writeFile(join(dir, "scan"), "x");
    const out = JSON.parse(await text("fortnox_upload_files", {
      files: [{ path: "notes.txt" }, { path: "missing.pdf" }, { path: "scan" }]
    }));
    expect(out.uploaded).toBe(0);
    expect(out.results[0].error).toMatch(/Only PDF and image/);
    expect(out.results[1].error).toMatch(/Found no file/);
    expect(out.results[2].error).toMatch(/Only PDF and image/);
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("unlink tools", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const request = vi.mocked(fortnoxRequest);
  const tool = (name: string): Handler => {
    const tools = new Map<string, Handler>();
    const server = { registerTool: (n: string, _def: unknown, handler: Handler) => tools.set(n, handler) };
    registerFileTools(server as never, { allowLocalFiles: false });
    return tools.get(name)!;
  };
  const deletes = () => request.mock.calls.filter((c) => c[1] === "DELETE").map((c) => c[0]);

  beforeEach(() => { request.mockReset(); });

  it("are registered as destructive", () => {
    const server = new McpServer({ name: "test", version: "0" });
    registerFileTools(server, { allowLocalFiles: false });
    const t = (server as unknown as { _registeredTools: Record<string, { annotations?: { destructiveHint?: boolean } }> })._registeredTools;
    expect(t.fortnox_unlink_file_from_supplier_invoice.annotations?.destructiveHint).toBe(true);
    expect(t.fortnox_unlink_file_from_voucher.annotations?.destructiveHint).toBe(true);
  });

  it("removes the supplier invoice connection when it belongs to that invoice", async () => {
    request.mockImplementation(async (_e: string, m?: string) => (m === "DELETE" ? {} :
      { SupplierInvoiceFileConnection: { FileId: "file-1", Name: "acme-inv-1001.pdf", SupplierInvoiceNumber: "7" } }) as never);
    const res = await tool("fortnox_unlink_file_from_supplier_invoice")({ file_id: "file-1", given_number: "7" });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)).toMatchObject({ unlinked: true, file_id: "file-1", given_number: "7", file_deleted: false });
    expect(deletes()).toEqual(["/3/supplierinvoicefileconnections/file-1"]);
  });

  it("refuses and removes nothing when the file is linked to another invoice", async () => {
    request.mockResolvedValue({ SupplierInvoiceFileConnection: { FileId: "file-1", SupplierInvoiceNumber: "8" } } as never);
    const res = await tool("fortnox_unlink_file_from_supplier_invoice")({ file_id: "file-1", given_number: "7" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/linked to supplier invoice 8, not 7\. Nothing was removed/);
    expect(deletes()).toEqual([]);
  });

  it("removes the voucher connection when series, number and year match", async () => {
    request.mockImplementation(async (_e: string, m?: string) => (m === "DELETE" ? {} :
      { VoucherFileConnection: { FileId: "file-2", VoucherSeries: "A", VoucherNumber: "12", VoucherYear: 3 } }) as never);
    const res = await tool("fortnox_unlink_file_from_voucher")({ file_id: "file-2", voucher_series: "A", voucher_number: 12, voucher_year: 3 });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text)).toMatchObject({ unlinked: true, voucher: "A12", voucher_year: 3 });
    expect(deletes()).toEqual(["/3/voucherfileconnections/file-2"]);
  });

  it("refuses a voucher connection in another series, number or year", async () => {
    for (const other of [{ VoucherSeries: "B" }, { VoucherNumber: "13" }, { VoucherYear: 2 }, { VoucherYear: undefined }, { VoucherYear: null }]) {
      request.mockReset();
      request.mockResolvedValue({ VoucherFileConnection: { FileId: "file-2", VoucherSeries: "A", VoucherNumber: "12", VoucherYear: 3, ...other } } as never);
      const res = await tool("fortnox_unlink_file_from_voucher")({ file_id: "file-2", voucher_series: "A", voucher_number: 12, voucher_year: 3 });
      expect(res.content[0].text).toMatch(/Nothing was removed/);
      expect(deletes()).toEqual([]);
    }
  });

  it("removes nothing when the connection can't be read", async () => {
    request.mockRejectedValue(new Error("Fortnox API error 404"));
    const res = await tool("fortnox_unlink_file_from_voucher")({ file_id: "file-9", voucher_series: "A", voucher_number: 1, voucher_year: 3 });
    expect(res.isError).toBe(true);
    expect(deletes()).toEqual([]);
  });
});
