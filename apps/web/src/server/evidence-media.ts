// Serving evidence photographs to the people allowed to see them.
//
// The original is always served exactly as it was received, with the content type of its real format
// (read from its bytes). Phones often send HEIC/HEIF, which Chrome, Edge and Firefox cannot draw, so a
// reviewer may also ask for a preview: a JPEG drawn from the original on this server, on demand, for
// display only. A preview is never stored, never replaces the original and never feeds verification,
// hashing or duplicate checks; it carries no metadata (EXIF/GPS stay in the original only).
// Both go through evidenceAccess, so access is the same: the actor's organization, and for a worker
// only their own visits.
import { createHash } from "node:crypto";
import sharp from "sharp";
import type { Actor } from "@ibvs/domain";
import type { PhotoKind } from "../../../../packages/domain/src/inspection";
import { evidenceAccess } from "./inspections";
import { detectFormat, type ImageFormat } from "./gallery-verification";
import { ApiError } from "./service";
import { errorFacts } from "./error-facts";

export type EvidenceVariant = "original" | "preview";

export const evidenceContentType: Record<ImageFormat, string> = {
  jpeg: "image/jpeg",
  heic: "image/heic",
  heif: "image/heif",
};
const extension: Record<ImageFormat, string> = { jpeg: "jpg", heic: "heic", heif: "heif" };

// Longest side of a preview. Large enough to inspect a billboard, small enough to send quickly.
export const PREVIEW_MAX_SIDE = 2048;

type Decoded = { width: number; height: number; data: Uint8ClampedArray };
// heic-decode's `all`: every top-level image of the file with the size its container declares, read
// without decoding any pixels; decode() then decodes that one image. dispose() frees them all.
type HeicImage = { width: number; height: number; decode: () => Promise<Decoded> };
type HeicImages = HeicImage[] & { dispose?: () => void };
type HeicDecoder = { all: (input: { buffer: Uint8Array }) => Promise<HeicImages> };

// HEVC-coded HEIC (every iPhone photo) cannot be decoded by the prebuilt sharp/libvips, which carries
// libheif with only the AV1 codec. heic-decode (libheif compiled to WebAssembly, with libde265) decodes it
// in-process; nothing leaves the server. It is loaded only when a preview needs it.
const realHeicDecoder = async (): Promise<HeicDecoder> => {
  const mod = (await import("heic-decode")) as unknown as { default?: HeicDecoder } & HeicDecoder;
  const decode = (mod.default ?? mod) as HeicDecoder;
  return { all: (input) => decode.all(input) };
};
let loadHeicDecoder: () => Promise<HeicDecoder> = realHeicDecoder;

// Tests replace the decoder (or pass null to restore the real one).
export function setHeicDecoderForTests(loader: (() => Promise<HeicDecoder>) | null) {
  loadHeicDecoder = loader ?? realHeicDecoder;
  previews.clear();
  inFlight.clear();
  cachedBytes = 0;
}

// A few recent previews, keyed by the hash of the original they were drawn from, so opening the zoom
// view or retrying does not decode again. Memory only: no derived copy of evidence is written anywhere.
const CACHE_ENTRIES = 32;
const CACHE_BYTES = 48 * 1024 * 1024;
const previews = new Map<string, Buffer>();
const inFlight = new Map<string, Promise<Buffer>>();
let cachedBytes = 0;
function remember(key: string, jpeg: Buffer) {
  previews.set(key, jpeg);
  cachedBytes += jpeg.length;
  while (previews.size > CACHE_ENTRIES || cachedBytes > CACHE_BYTES) {
    const [oldest, value] = previews.entries().next().value as [string, Buffer];
    previews.delete(oldest);
    cachedBytes -= value.length;
  }
}

// Limits on preview work, so a reviewer (or a hostile original) cannot exhaust the server.
// Pixels: the same cap as camera captures (inspections.ts). A 24 MP image is about 96 MB of RGBA.
export const PREVIEW_MAX_PIXELS = 24_000_000;
export const PREVIEW_RETRY_AFTER_SECONDS = 5;
const defaultLimits = {
  // Requests allowed to wait while one decode runs; any more get 503 PREVIEW_BUSY.
  maxWaiting: 4,
  // How long a request may wait for its turn before it gets 503 PREVIEW_BUSY.
  queueWaitMs: 15_000,
  // How long one preview may take before the request gets 415 PREVIEW_UNAVAILABLE. sharp's own work is
  // also cut off (sharp.timeout). The WebAssembly decode is synchronous and cannot be interrupted part
  // way; it is bounded instead by the pixel cap, checked before it starts.
  decodeTimeoutMs: 20_000,
};
const limits = { ...defaultLimits };

// Tests shorten the limits (or pass null to restore the defaults).
export function setPreviewLimitsForTests(next: Partial<typeof defaultLimits> | null) {
  Object.assign(limits, next ?? defaultLimits);
}

// Refused without decoding (unknown size, too many pixels, not an evidence format).
class PreviewRefused extends Error {}
const busy = () =>
  new ApiError(503, "Preview service busy; retry shortly or download the original", {
    code: "PREVIEW_BUSY",
    retryAfterSeconds: PREVIEW_RETRY_AFTER_SECONDS,
  });

// One decode at a time per server process: decoding needs the whole image in memory, and the
// WebAssembly decoder works synchronously. A bounded number of requests may wait their turn.
let running = false;
const waiting: { resolve: () => void; timer: ReturnType<typeof setTimeout> }[] = [];
function acquire(): Promise<void> {
  if (!running) {
    running = true;
    return Promise.resolve();
  }
  if (waiting.length >= limits.maxWaiting) return Promise.reject(busy());
  return new Promise((resolve, reject) => {
    const entry = {
      resolve,
      timer: setTimeout(() => {
        waiting.splice(waiting.indexOf(entry), 1);
        reject(busy());
      }, limits.queueWaitMs),
    };
    waiting.push(entry);
  });
}
function release() {
  const next = waiting.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve(); // The slot passes straight to the next request.
  } else running = false;
}
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  await acquire();
  let job: Promise<T>;
  try {
    job = work();
  } catch (e) {
    release();
    throw e;
  }
  // The slot is freed when the work really ends, even if this request stopped waiting for it.
  job.then(release, release);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      job,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Preview timed out")), limits.decodeTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const toJpeg = (image: ReturnType<typeof sharp>) =>
  image
    .resize(PREVIEW_MAX_SIDE, PREVIEW_MAX_SIDE, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85, mozjpeg: true })
    .timeout({ seconds: Math.max(1, Math.ceil(limits.decodeTimeoutMs / 1000)) })
    .toBuffer();

async function drawPreview(original: Buffer): Promise<Buffer> {
  // The declared size first, from the container (for HEIF, the ispe property), before any pixels are
  // allocated. A file whose size cannot be read is not decoded at all.
  let declared: { width?: number; height?: number };
  try {
    declared = await sharp(original, { limitInputPixels: PREVIEW_MAX_PIXELS }).metadata();
  } catch {
    throw new PreviewRefused("Image size could not be read");
  }
  const { width = 0, height = 0 } = declared;
  if (!width || !height) throw new PreviewRefused("Image size could not be read");
  if (width * height > PREVIEW_MAX_PIXELS) throw new PreviewRefused(`Image too large: ${width}x${height}`);

  // sharp first: it handles AV1-coded HEIF. libheif applies the file's rotation itself, and sharp
  // writes no metadata unless asked, so the preview has no EXIF/GPS.
  try {
    return await toJpeg(sharp(original, { failOn: "error", limitInputPixels: PREVIEW_MAX_PIXELS }).rotate());
  } catch {
    // HEVC (no decoder in the prebuilt sharp): fall through to the WebAssembly decoder.
  }
  // The WebAssembly decode is synchronous and cannot be interrupted, so every top-level image the
  // decoder could pick is checked first, not only the primary one sharp reported: a file with a small
  // primary and a huge other image is refused before anything is decoded. Only a checked image is
  // decoded: the one matching the primary's size, else the first (heic-decode's own choice).
  const decoder = await loadHeicDecoder();
  let images: HeicImages;
  try {
    images = await decoder.all({ buffer: new Uint8Array(original) });
  } catch {
    throw new PreviewRefused("Image sizes could not be read");
  }
  let decoded: Decoded;
  try {
    if (!images.length) throw new PreviewRefused("No image in the file");
    for (const image of images) {
      if (!(image.width > 0 && image.height > 0)) throw new PreviewRefused("Image size could not be read");
      if (image.width * image.height > PREVIEW_MAX_PIXELS)
        throw new PreviewRefused(`Image too large: ${image.width}x${image.height}`);
    }
    const chosen = images.find((image) => image.width === width && image.height === height) ?? images[0];
    decoded = await chosen.decode();
    if (decoded.width !== chosen.width || decoded.height !== chosen.height)
      throw new Error("Decoder returned a different image size");
  } finally {
    images.dispose?.();
  }
  if (
    !decoded.width ||
    !decoded.height ||
    decoded.width * decoded.height > PREVIEW_MAX_PIXELS ||
    decoded.data.length !== decoded.width * decoded.height * 4
  )
    throw new Error("Decoder returned no usable image");
  const { data } = decoded;
  return toJpeg(
    sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
      raw: { width: decoded.width, height: decoded.height, channels: 4 },
      limitInputPixels: PREVIEW_MAX_PIXELS,
    }),
  );
}

export type EvidenceFile = {
  bytes: Buffer;
  headers: Record<string, string>;
};

// Size of each piece of a streamed evidence response.
export const EVIDENCE_STREAM_CHUNK = 256 * 1024;

// The HTTP response for an evidence file, streamed in pieces. Vercel limits a function's buffered
// response body to 4.5 MB "except for streamed responses" (vercel.com/docs/functions/limitations,
// "Request body size"); gallery originals may be up to 6 MB. The bytes are sent exactly as given, with
// an explicit Content-Length and the file's own headers. Access has already been checked by the
// function that produced the file.
export function evidenceResponse(file: EvidenceFile): Response {
  const { bytes } = file;
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + EVIDENCE_STREAM_CHUNK, bytes.length);
      // A copy, so the stream never hands out a view of a shared Buffer pool.
      controller.enqueue(Uint8Array.prototype.slice.call(bytes, offset, end));
      offset = end;
    },
  });
  return new Response(body, {
    headers: { ...file.headers, "Content-Length": String(bytes.length) },
  });
}

const common = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};

// The original, unchanged, with the content type of its real format.
export async function evidenceOriginal(
  actor: Actor,
  id: string,
  kind: PhotoKind,
  options: { download?: boolean } = {},
): Promise<EvidenceFile> {
  const bytes = await evidenceAccess(actor, id, kind);
  const format = detectFormat(bytes);
  // An unrecognised file is never offered for inline display.
  const disposition = options.download || !format ? "attachment" : "inline";
  return {
    bytes,
    headers: {
      ...common,
      "Content-Type": format ? evidenceContentType[format] : "application/octet-stream",
      "Content-Disposition": `${disposition}; filename="${kind}.${format ? extension[format] : "bin"}"`,
      "X-Evidence-Variant": "original",
      "X-Evidence-Format": format ?? "unknown",
    },
  };
}

// Something every supported browser can draw. A JPEG original is already that, so it is sent as is.
// HEIC/HEIF gets a JPEG drawn from it; if that fails the caller gets 415 and should offer the original.
export async function evidencePreview(actor: Actor, id: string, kind: PhotoKind): Promise<EvidenceFile> {
  const bytes = await evidenceAccess(actor, id, kind);
  const format = detectFormat(bytes);
  if (format === "jpeg")
    return {
      bytes,
      headers: {
        ...common,
        "Content-Type": "image/jpeg",
        "Content-Disposition": `inline; filename="${kind}.jpg"`,
        "X-Evidence-Variant": "original",
        "X-Evidence-Format": "jpeg",
      },
    };
  const unavailable = (reason: unknown) => {
    console.error(
      JSON.stringify({ category: "evidence_preview_failed", kind, format: format ?? "unknown", ...errorFacts(reason) }),
    );
    return new ApiError(415, "Preview unavailable; download the original", {
      code: "PREVIEW_UNAVAILABLE",
      format: format ?? "unknown",
    });
  };
  // Previews are drawn only from the formats the server accepts as evidence; nothing else is decoded.
  if (format !== "heic" && format !== "heif")
    throw unavailable(new PreviewRefused("Not a JPEG, HEIC or HEIF original"));
  const key = createHash("sha256").update(bytes).digest("hex");
  let jpeg = previews.get(key);
  if (!jpeg) {
    // Requests for the same original (already allowed by evidenceAccess above) share one decode.
    let pending = inFlight.get(key);
    if (!pending) {
      pending = inTurn(() => drawPreview(bytes));
      inFlight.set(key, pending);
      const forget = () => inFlight.delete(key);
      pending.then(forget, forget);
    }
    try {
      jpeg = await pending;
    } catch (e) {
      if (e instanceof ApiError) throw e; // 503 busy: nothing is wrong with the original; retry later.
      throw unavailable(e);
    }
    remember(key, jpeg);
  }
  return {
    bytes: jpeg,
    headers: {
      ...common,
      "Content-Type": "image/jpeg",
      "Content-Disposition": `inline; filename="${kind}-preview.jpg"`,
      // Derived for display only; the evidence is the original.
      "X-Evidence-Variant": "preview",
      "X-Evidence-Format": format ?? "unknown",
      "X-Evidence-Original-Sha256": key,
    },
  };
}
