// Browser-side helpers for gallery files. They never decide approval: the server verifies the original.
// Android and iOS pickers report types differently (HEIC is often missing or generic), so the type is
// taken from the file extension when the browser does not give a specific image type.
import exifr from "exifr";
import { MIN_PHOTO_SHORT_EDGE } from "../../../../packages/domain/src/inspection";

const EXTENSIONS: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  heic: "image/heic",
  heif: "image/heif",
};
const SPECIFIC = ["image/jpeg", "image/heic", "image/heif"];

export function normalizedGalleryType(name: string, type: string) {
  const reported = type.toLowerCase();
  if (SPECIFIC.includes(reported)) return reported;
  const extension = name.toLowerCase().split(".").pop() ?? "";
  return EXTENSIONS[extension] ?? reported;
}

export function withGalleryType(file: File): Blob {
  const type = normalizedGalleryType(file.name, file.type);
  return type === file.type ? file : new File([file], file.name, { type });
}

export type GalleryWarning = "no_location" | "no_date" | "unreadable" | "too_small";

// Pixel size from a JPEG's frame header (SOFn), without decoding. null when it is not a JPEG or the
// header cannot be found (HEIC/HEIF is left to the server). Orientation does not matter: the rule
// measures the shorter side, which a rotation never changes.
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      const height = (bytes[i + 5] << 8) | bytes[i + 6];
      const width = (bytes[i + 7] << 8) | bytes[i + 8];
      return width && height ? { width, height } : null;
    }
    i += 2 + length;
  }
  return null;
}

// Advisory only, so the worker can re-pick before leaving the site. Works offline. The server
// performs the authoritative check after upload.
export async function advisoryGalleryCheck(blob: Blob): Promise<GalleryWarning[]> {
  try {
    // Bytes, not the Blob, so the same code works in every browser and in tests.
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const tags = (await exifr.parse(bytes, {
      reviveValues: false,
      tiff: true,
      exif: true,
      gps: true,
      pick: ["DateTimeOriginal", "GPSLatitude", "GPSLongitude"],
    })) as Record<string, unknown> | undefined;
    const warnings: GalleryWarning[] = [];
    const size = jpegSize(bytes);
    if (size && Math.min(size.width, size.height) < MIN_PHOTO_SHORT_EDGE) warnings.push("too_small");
    if (!tags) return [...warnings, "no_date", "no_location"];
    if (!tags.GPSLatitude || !tags.GPSLongitude) warnings.push("no_location");
    if (!tags.DateTimeOriginal) warnings.push("no_date");
    return warnings;
  } catch {
    return ["unreadable"];
  }
}

export function platformOf(userAgent: string): "ios" | "android" | "other" {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "ios";
  if (/Android/i.test(userAgent)) return "android";
  return "other";
}
