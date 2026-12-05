// Types for heic-decode (ISC; it wraps libheif-js, LGPL-3.0), which ships no declarations of its own.
// Used only by evidence-media.ts to draw a display copy of HEIC evidence; see that file.
declare module "heic-decode" {
  type DecodedImage = { width: number; height: number; data: Uint8ClampedArray };
  function decode(input: { buffer: ArrayBufferLike | Uint8Array }): Promise<DecodedImage>;
  export default decode;
}
