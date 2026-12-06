// The angle photograph is required to submit (hasRequiredPhotos), so no guidance text may call it optional.
import { describe, expect, it } from "vitest";
import { fieldStrings } from "../apps/web/src/field/strings";

describe("field copy matches the submission rule", () => {
  it("angle guidance and the missing-photo message say an angle photo is required, in English and Arabic", () => {
    expect(fieldStrings.en.angleGuide).not.toMatch(/^Optional/i);
    expect(fieldStrings.en.angleGuide).toMatch(/Required/);
    expect(fieldStrings.en.missing).toMatch(/angle/i);
    expect(fieldStrings.ar.angleGuide).not.toMatch(/^اختياري/);
    expect(fieldStrings.ar.angleGuide).toMatch(/^مطلوب/);
    expect(fieldStrings.ar.missing).toContain("زاوية");
  });
});
