import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StepUpDialog } from "../apps/web/src/components/step-up-dialog";

// Server-rendered markup only (no DOM in this test environment): language, direction and accessibility hooks.
const render = (locale: "en" | "ar") =>
  renderToStaticMarkup(createElement(StepUpDialog, { locale, onVerified: () => {}, onCancel: () => {} }));

it("renders an accessible English prompt for an authenticator code", () => {
  const html = render("en");
  expect(html).toContain('dir="ltr"');
  expect(html).toContain('lang="en"');
  expect(html).toContain('aria-modal="true"');
  expect(html).toMatch(/aria-labelledby="([^"]+)"[\s\S]*<h2 id="\1"/);
  expect(html).toMatch(/autocomplete="one-time-code"/i);
  expect(html).toMatch(/inputmode="numeric"/i);
  expect(html).toContain("Authenticator code");
  expect(html).toContain("Use a backup code instead");
  expect(html).toContain('aria-label="Close"');
});

it("renders the Arabic prompt right to left, with the code field kept left to right", () => {
  const html = render("ar");
  expect(html).toContain('dir="rtl"');
  expect(html).toContain('lang="ar"');
  expect(html).toContain("تأكيد هويتك");
  expect(html).toContain("رمز تطبيق المصادقة");
  expect(html).toContain('aria-label="إغلاق"');
  // Digits are typed left to right even in an Arabic page.
  expect(html).toMatch(/<input[^>]*dir="ltr"/);
  expect(html).not.toContain("Authenticator code");
});
