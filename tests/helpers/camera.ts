import { expect, type Page } from "@playwright/test";

// Opens the field camera on the Photos step and waits until the (Chromium fake) camera delivers a frame.
// While it waits it records what the page did with the camera (getUserMedia calls and results, track stops,
// play() outcome, srcObject assignments, video events, visibility), so a timeout reports WHY the camera never
// became ready instead of only "readyState 0".
type Event = { t: number; e: string; v?: unknown };
const RECORDER = () => {
  const w = window as unknown as { __cameraLog?: Event[] };
  if (w.__cameraLog) return;
  const log: Event[] = (w.__cameraLog = []);
  const t0 = performance.now();
  const add = (e: string, v?: unknown) => log.push({ t: Math.round(performance.now() - t0), e, v });
  add("recording", { hidden: document.hidden, focus: document.hasFocus() });
  document.addEventListener("visibilitychange", () => add("visibilitychange", document.hidden));
  for (const ev of ["loadstart", "loadedmetadata", "loadeddata", "canplay", "playing", "pause", "emptied", "abort", "error", "stalled", "suspend"])
    document.addEventListener(
      ev,
      (e) => {
        const v = e.target as HTMLVideoElement;
        if (v?.tagName === "VIDEO") add("video:" + ev, { readyState: v.readyState, paused: v.paused });
      },
      true,
    );
  const md = navigator.mediaDevices;
  const original = md.getUserMedia.bind(md);
  let calls = 0;
  md.getUserMedia = async (constraints) => {
    const id = ++calls;
    add("getUserMedia:call#" + id, { hidden: document.hidden });
    try {
      const stream = await original(constraints);
      add("getUserMedia:ok#" + id, stream.getTracks().map((t) => t.readyState + "/muted=" + t.muted));
      stream.getTracks().forEach((track) => {
        const stop = track.stop.bind(track);
        track.stop = () => {
          add("track.stop#" + id);
          stop();
        };
      });
      return stream;
    } catch (error) {
      add("getUserMedia:error#" + id, String(error));
      throw error;
    }
  };
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    add("play:call");
    const promise = play.call(this);
    promise.then(
      () => add("play:ok"),
      (error) => add("play:rejected", String(error)),
    );
    return promise;
  };
};

export async function openFakeCamera(page: Page) {
  await page.evaluate(RECORDER);
  await page.getByRole("button", { name: "Open camera", exact: true }).click();
  try {
    await expect
      .poll(async () => page.locator("video").evaluate((v) => (v as HTMLVideoElement).readyState))
      .toBeGreaterThanOrEqual(2);
  } catch (error) {
    const report = await page
      .evaluate(() => ({
        log: (window as unknown as { __cameraLog?: unknown }).__cameraLog,
        hidden: document.hidden,
        buttons: [...document.querySelectorAll(".field-camera-actions button")].map((b) => b.textContent),
        notice: document.querySelector(".field-live .notice")?.textContent ?? null,
      }))
      .catch((e) => ({ unreadable: String(e) }));
    throw new Error(`The camera never became ready: ${JSON.stringify(report)}\n${String(error)}`);
  }
}
