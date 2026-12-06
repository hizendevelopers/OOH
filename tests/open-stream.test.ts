import { describe, expect, it } from "vitest";
import { openStream } from "@/field/open-stream";

// Same logic the camera-recovery Playwright spec drives in a browser. It is also covered here because Playwright's
// WebKit build on Windows has no navigator.mediaDevices/MediaStream at all, so that spec cannot run on it.
const refusal = (name: string) => Object.assign(new Error("Could not start video source"), { name });
const stream = { id: "fake" } as unknown as MediaStream;
function device(failures: number, name: string) {
  const state = { calls: 0 };
  const getUserMedia = async () => {
    if (++state.calls <= failures) throw refusal(name);
    return stream;
  };
  return { state, getUserMedia };
}
const sleeps: number[] = [];
const sleep = async (ms: number) => void sleeps.push(ms);

describe("openStream", () => {
  it("retries a transient NotReadableError and then opens", async () => {
    sleeps.length = 0;
    const d = device(2, "NotReadableError");
    expect(await openStream(d.getUserMedia, () => true, sleep)).toBe(stream);
    expect(d.state.calls).toBe(3);
    expect(sleeps).toEqual([400, 800]);
  });
  it("retries AbortError too", async () => {
    const d = device(1, "AbortError");
    expect(await openStream(d.getUserMedia, () => true, sleep)).toBe(stream);
    expect(d.state.calls).toBe(2);
  });
  it("never retries a refused permission or a missing camera", async () => {
    for (const name of ["NotAllowedError", "NotFoundError", "OverconstrainedError"]) {
      const d = device(5, name);
      await expect(openStream(d.getUserMedia, () => true, sleep)).rejects.toMatchObject({ name });
      expect(d.state.calls).toBe(1);
    }
  });
  it("stops after a bounded number of tries and can be opened again", async () => {
    const d = device(3, "NotReadableError");
    await expect(openStream(d.getUserMedia, () => true, sleep)).rejects.toMatchObject({ name: "NotReadableError" });
    expect(d.state.calls).toBe(3);
    expect(await openStream(d.getUserMedia, () => true, sleep)).toBe(stream);
    expect(d.state.calls).toBe(4);
  });
  it("gives up when the request is no longer wanted after the wait", async () => {
    const d = device(5, "NotReadableError");
    await expect(openStream(d.getUserMedia, () => false, sleep)).rejects.toMatchObject({ name: "NotReadableError" });
    expect(d.state.calls).toBe(1);
  });
});
