import { readFileSync } from "node:fs";
import path from "node:path";
import { jpegWithExif } from "./exif-jpeg";

// Adds an EXIF item (date + GPS) to the synthetic HEVC HEIC fixture, the way phones store it: an "Exif" item in
// iinf, located by iloc, its bytes in a second mdat. The coded picture is unchanged (still 128x96, so below the
// 320 px rule a separate fix enforces). Test fixtures only. Supports the fixture's layout: ftyp, meta, mdat,
// iloc version 0 with 4-byte offsets and lengths, iinf version 0.
const box = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
function children(buf: Buffer, start: number, end: number) {
  const out: { type: string; start: number; size: number }[] = [];
  for (let o = start; o < end; ) {
    const size = buf.readUInt32BE(o);
    out.push({ type: buf.toString("latin1", o + 4, o + 8), start: o, size });
    o += size;
  }
  return out;
}

// The TIFF block jpegWithExif builds, taken from its APP1 segment.
async function tiffBlock(options: { lat: number; lon: number; dateTime: string }) {
  const jpeg = await jpegWithExif(options);
  const app1 = jpeg.indexOf(Buffer.from("Exif\0\0", "latin1"));
  const length = jpeg.readUInt16BE(app1 - 2);
  return jpeg.subarray(app1 + 6, app1 - 2 + length);
}

export async function heicWithExif(options: { lat: number; lon: number; dateTime: string }, fixture = "synthetic-hevc-128x96.heic") {
  const src = readFileSync(path.join(process.cwd(), "tests", "fixtures", fixture));
  const top = children(src, 0, src.length);
  const [ftyp, meta, mdat] = top;
  if (top.length !== 3 || ftyp.type !== "ftyp" || meta.type !== "meta" || mdat.type !== "mdat") throw new Error("Unexpected HEIC layout");
  const metaHeader = src.subarray(meta.start + 8, meta.start + 12); // version + flags
  const parts = children(src, meta.start + 12, meta.start + meta.size);
  const exifItemId = 2;
  const rebuilt = (delta: number, exifOffset: number, exifLength: number) =>
    parts.map((p) => {
      const body = src.subarray(p.start + 8, p.start + p.size);
      if (p.type === "iinf") {
        const count = body.readUInt16BE(4);
        const infe = box("infe", Buffer.concat([Buffer.from([2, 0, 0, 0]), Buffer.from([0, exifItemId, 0, 0]), Buffer.from("Exif\0", "latin1")]));
        const head = Buffer.from(body.subarray(0, 6));
        head.writeUInt16BE(count + 1, 4);
        return box("iinf", Buffer.concat([head, body.subarray(6), infe]));
      }
      if (p.type === "iloc") {
        if (body[0] !== 0 || body[4] !== 0x44 || body[5] !== 0) throw new Error("Unsupported iloc layout");
        const copy = Buffer.from(body);
        const count = copy.readUInt16BE(6);
        // Shift every existing extent by the growth of meta.
        let o = 8;
        for (let i = 0; i < count; i++) {
          const extents = copy.readUInt16BE(o + 4);
          o += 6;
          for (let e = 0; e < extents; e++) {
            copy.writeUInt32BE(copy.readUInt32BE(o) + delta, o);
            o += 8;
          }
        }
        copy.writeUInt16BE(count + 1, 6);
        const entry = Buffer.alloc(14);
        entry.writeUInt16BE(exifItemId, 0);
        entry.writeUInt16BE(0, 2);
        entry.writeUInt16BE(1, 4);
        entry.writeUInt32BE(exifOffset, 6);
        entry.writeUInt32BE(exifLength, 10);
        return box("iloc", Buffer.concat([copy, entry]));
      }
      return src.subarray(p.start, p.start + p.size);
    });
  // HEIF Exif item: 4-byte offset to the TIFF header, then the TIFF block.
  const tiff = await tiffBlock(options);
  const exifPayload = Buffer.concat([Buffer.alloc(4), tiff]);
  // First pass measures the new meta; the second fills in the real offsets.
  const firstMeta = box("meta", Buffer.concat([metaHeader, ...rebuilt(0, 0, exifPayload.length)]));
  const delta = firstMeta.length - meta.size;
  const exifOffset = ftyp.size + firstMeta.length + mdat.size + 8;
  const newMeta = box("meta", Buffer.concat([metaHeader, ...rebuilt(delta, exifOffset, exifPayload.length)]));
  if (newMeta.length !== firstMeta.length) throw new Error("meta size changed between passes");
  return Buffer.concat([src.subarray(0, ftyp.size), newMeta, src.subarray(mdat.start, mdat.start + mdat.size), box("mdat", exifPayload)]);
}
