// Opens the camera stream, retrying the device refusals that clear on their own. Kept free of React so the retry
// rules can be tested without a browser.
//
// The device can refuse a start for a moment while another tab, app or an earlier stream still holds it
// (NotReadableError "Could not start video source", or AbortError). That clears within a second, so a worker
// should not have to tap again. Permission refusals and missing cameras are never retried.
export const CAMERA_RETRIES = 2;

export async function openStream(
  getUserMedia: () => Promise<MediaStream>,
  stillWanted: () => boolean,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<MediaStream> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getUserMedia();
    } catch (e) {
      const name = (e as { name?: string }).name;
      if (
        attempt >= CAMERA_RETRIES ||
        (name !== "NotReadableError" && name !== "AbortError")
      )
        throw e;
      await sleep(400 * (attempt + 1));
      if (!stillWanted()) throw e;
    }
  }
}
