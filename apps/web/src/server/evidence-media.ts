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
type HeicDecoder = (input: { buffer: Uint8Array }) => Promise<Decoded>;

// HEVC-coded HEIC (every iPhone photo) cannot be decoded by the prebuilt sharp/libvips, which carries
// libheif with only the AV1 codec. heic-decode (libheif compiled to WebAssembly, with libde265) decodes it
// in-process; nothing leaves the server. It is loaded only when a preview needs it.
const realHeicDecoder = async () => {
  const mod = (await import("heic-decode")) as unknown as { default?: HeicDecoder } & HeicDecoder;
  return (mod.default ?? mod) as HeicDecoder;
};
let loadHeicDecoder: () => Promise<HeicDecoder> = realHeicDecoder;

// Tests replace the decoder (or pass null to restore the real one).
export function setHeicDecoderForTests(loader: (() => Promise<HeicDecoder>) | null) {
  loadHeicDecoder = loader ?? realHeicDecoder;
  previews.clear();
  cachedBytes = 0;
}

// A few recent previews, keyed by the hash of the original they were drawn from, so opening the zoom
// view or retrying does not decode again. Memory only: no derived copy of evidence is written anywhere.
const CACHE_ENTRIES = 32;
const CACHE_BYTES = 48 * 1024 * 1024;
const previews = new Map<string, Buffer>();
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

// One decode at a time per server process: a 12-megapixel photo needs about 50 MB of pixels, and the
// WebAssembly decoder works synchronously.
let queue: Promise<unknown> = Promise.resolve();
function serially<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

const toJpeg = (image: ReturnType<typeof sharp>) =>
  image
    .resize(PREVIEW_MAX_SIDE, PREVIEW_MAX_SIDE, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer();

async function drawPreview(original: Buffer): Promise<Buffer> {
  // sharp first: it handles AV1-coded HEIF and anything else libvips can read. libheif applies the
  // file's rotation itself, and sharp writes no metadata unless asked, so the preview has no EXIF/GPS.
  try {
    return await toJpeg(sharp(original, { failOn: "error" }).rotate());
  } catch {
    // HEVC: fall through to the WebAssembly decoder.
  }
  const decode = await loadHeicDecoder();
  const { width, height, data } = await decode({ buffer: new Uint8Array(original) });
  if (!width || !height || data.length !== width * height * 4) throw new Error("Decoder returned no image");
  return toJpeg(
    sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
      raw: { width, height, channels: 4 },
    }),
  );
}

export type EvidenceFile = {
  bytes: Buffer;
  headers: Record<string, string>;
};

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
  const key = createHash("sha256").update(bytes).digest("hex");
  let jpeg = previews.get(key);
  if (!jpeg) {
    try {
      jpeg = await serially(() => drawPreview(bytes));
    } catch (e) {
      console.error(
        JSON.stringify({ category: "evidence_preview_failed", kind, format: format ?? "unknown", ...errorFacts(e) }),
      );
      throw new ApiError(415, "Preview unavailable; download the original", {
        code: "PREVIEW_UNAVAILABLE",
        format: format ?? "unknown",
      });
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
