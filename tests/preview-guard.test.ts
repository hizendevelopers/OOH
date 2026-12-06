import { describe, expect, it } from "vitest";
import {
  assertPreviewTarget,
  CONFIRM_FLAG,
  parsePreviewArgs,
  PreviewRefusal,
  previewRefusals,
  redact,
} from "./preview/guard";

const ok = ["--base-url", "https://ibvs-preview.example.app", "--allow-host", "ibvs-preview.example.app", CONFIRM_FLAG];

describe("preview guard", () => {
  it("accepts an allow-listed https origin with the confirmation flag", () => {
    expect(assertPreviewTarget(parsePreviewArgs(ok)).host).toBe("ibvs-preview.example.app");
    expect(assertPreviewTarget(parsePreviewArgs(ok.map((a) => (a.startsWith("https") ? a + "/" : a)))).origin).toBe(
      "https://ibvs-preview.example.app",
    );
  });
  it("refuses without the confirmation flag", () => {
    expect(previewRefusals(parsePreviewArgs(ok.filter((a) => a !== CONFIRM_FLAG)))).toContain(`${CONFIRM_FLAG} was not given`);
  });
  it("refuses a bare flag value form of the confirmation (--flag=yes)", () => {
    expect(parsePreviewArgs([...ok.filter((a) => a !== CONFIRM_FLAG), `${CONFIRM_FLAG}=yes`]).confirmed).toBe(false);
  });
  it("refuses a host that is not allow-listed", () => {
    const args = parsePreviewArgs(["--base-url", "https://ibvs-prod.example.com", "--allow-host", "ibvs-preview.example.app", CONFIRM_FLAG]);
    expect(() => assertPreviewTarget(args)).toThrow(PreviewRefusal);
    expect(previewRefusals(args)).toContain("target host is not on the --allow-host list");
  });
  it("refuses with no allow-list, no base URL, or wildcards", () => {
    expect(previewRefusals(parsePreviewArgs(["--base-url", "https://a.example.app", CONFIRM_FLAG]))).toContain(
      "--allow-host is required (explicit allow-list)",
    );
    expect(previewRefusals(parsePreviewArgs(["--allow-host", "a.example.app", CONFIRM_FLAG]))).toContain("--base-url is required");
    const wild = parsePreviewArgs(["--base-url", "https://a.vercel.app", "--allow-host", "*.vercel.app", CONFIRM_FLAG]);
    expect(previewRefusals(wild)).toContain("wildcards are not allowed in --allow-host");
    expect(() => assertPreviewTarget(wild)).toThrow(PreviewRefusal);
  });
  it("matches hosts exactly, not by suffix", () => {
    const args = parsePreviewArgs(["--base-url", "https://evil-ibvs-preview.example.app", "--allow-host", "ibvs-preview.example.app", CONFIRM_FLAG]);
    expect(() => assertPreviewTarget(args)).toThrow(PreviewRefusal);
  });
  it("refuses http, IPs, localhost, credentials, paths and queries", () => {
    for (const url of [
      "http://ibvs-preview.example.app",
      "https://10.0.0.5",
      "https://localhost",
      "https://user:pw@ibvs-preview.example.app",
      "https://ibvs-preview.example.app/api",
      "https://ibvs-preview.example.app/?x=1",
      "not a url",
    ]) {
      const host = url.includes("10.0.0.5") ? "10.0.0.5" : url.includes("localhost") ? "localhost" : "ibvs-preview.example.app";
      expect(previewRefusals(parsePreviewArgs(["--base-url", url, "--allow-host", host, CONFIRM_FLAG])), url).not.toEqual([]);
    }
  });
  it("vetoes a declared production host even when allow-listed", () => {
    const args = parsePreviewArgs(ok);
    expect(previewRefusals(args, { IBVS_PRODUCTION_HOSTS: "x.example.com, IBVS-PREVIEW.example.app" })).toContain(
      "target host is a declared production host",
    );
    expect(previewRefusals(parsePreviewArgs([...ok, "--deny-host=ibvs-preview.example.app"]))).toContain(
      "target host is a declared production host",
    );
  });
  it("supports --flag=value and comma separated allow-lists", () => {
    const args = parsePreviewArgs(["--base-url=https://b.example.app", "--allow-host=a.example.app,b.example.app", CONFIRM_FLAG]);
    expect(previewRefusals(args)).toEqual([]);
  });
  it("redacts credential-like environment values from messages", () => {
    const env = { IBVS_PREVIEW_ADMIN_PASSWORD: "correct-horse-battery", HOME: "x/home" };
    expect(redact("failed with correct-horse-battery in header", env)).toBe("failed with [redacted] in header");
    expect(redact("x/home stays", env)).toBe("x/home stays");
  });
});
