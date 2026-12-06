# Production dependency licence audit

- Basis: `package-lock.json` at commit `24df259` (root plus workspaces `apps/web`, `packages/domain`), walking
  `dependencies` and `optionalDependencies` only (devDependencies excluded), then checked against the
  installed packages after `npm ci` (Windows x64). 166 packages are reachable, counting every
  platform-specific optional package.
- The `license` field comes from the lockfile. Where a package ships a LICENSE or README, that was read too.
- Not legal advice. Counsel must confirm anything marked "confirm".

## Licence mix

| Licence (lockfile) | Packages |
| --- | ---: |
| MIT | 86 |
| Apache-2.0 | 43 |
| ISC | 7 |
| BSD-3-Clause, 0BSD | 2 |
| MPL-2.0 | 12 |
| LGPL-3.0-or-later (`@img/sharp-libvips-*`) | 10 |
| Apache-2.0 AND LGPL-3.0-or-later (`@img/sharp-win32-*`) | 3 |
| Apache-2.0 AND LGPL-3.0-or-later AND MIT (`@img/sharp-wasm32`) | 1 |
| LGPL-3.0 (`libheif-js`) | 1 |
| CC-BY-4.0 (`caniuse-lite`) | 1 |
| GPL, AGPL, SSPL, unknown, no licence field | 0 |

No GPL, AGPL, or unlicensed package is in the production tree. Every package has a `license` field.

## Copyleft and unusual licences

| Package | Version | Licence | Where it runs | Notes |
| --- | --- | --- | --- | --- |
| `libheif-js` | 1.23.5 | LGPL-3.0 | Server, only for HEIC preview | WASM of libheif 1.23.5 plus libde265 1.0.15, base64-embedded in `libheif-wasm/libheif-bundle.js`. Both libraries are LGPL-3.0. Ships `LICENSE` (the LGPL-3.0 additional-permissions text), and `libheif/LICENSE` with libheif's COPYING (LGPL-3.0, GPL-3.0, MIT for sample apps). No libde265 licence file is shipped. |
| `libheif` (inside the WASM) | 1.23.5 | LGPL-3.0; sample apps MIT | as above | Release `v1.23.5`, commit `413e2a8`. |
| `libde265` (inside the WASM) | 1.0.15 | LGPL-3.0; sample apps MIT | as above | Version taken from libheif's `build-emscripten.sh` default and the string `1.0.15` found in `libheif.wasm`. libde265 `COPYING` says LGPL v3. |
| Other codecs in the WASM | none | n/a | | A scan of `libheif.wasm` found no x265, aom, dav1d, openjpeg, kvazaar or VVC decoder symbols. The names `openh264` and `vvdec` appear only as libheif plugin-name strings. |
| `heic-decode` | 2.1.0 | ISC | Server | Not copyleft. No LICENSE file in the package; licence is in `package.json` only. |
| `sharp` | 0.35.5 | Apache-2.0 | Server | Ships LICENSE (Apache-2.0). |
| `@img/sharp-libvips-linux-x64` (Vercel/Docker) and 9 other platform packages | 1.3.4 | LGPL-3.0-or-later | Server | libvips 8.18.7 bundle. Only the platform's own package is installed. Not installed on this Windows host, so its README was not read directly. The Windows and WASM packages (read directly) carry the list below; the Linux list is expected to match but is unverified. |
| `@img/sharp-win32-x64` / `-arm64` / `-ia32` | 0.35.5 | Apache-2.0 AND LGPL-3.0-or-later | Dev machines | README table read directly. |
| `@img/sharp-wasm32` | 0.35.5 | Apache-2.0 AND LGPL-3.0-or-later AND MIT | Fallback only | Also lists emscripten 6.0.10, resvg MIT. |
| `lightningcss` (+11 platform packages) | 1.32.0 | MPL-2.0 | Build time (via `@tailwindcss/node`) | File-level copyleft. Unmodified. Obligation on distribution: keep notices and make the MPL source for those files available (it is public upstream). |
| `caniuse-lite` | 1.0.30001816 | CC-BY-4.0 | Build time (browserslist, next) | Data. Needs attribution if redistributed. |

## Libraries bundled in `@img/sharp-*` (from each package's README, version in `versions.json`)

| Licence as used | Libraries |
| --- | --- |
| LGPL-3.0 (stated "via the 'any later version' clause of the LGPLv2 or LGPLv2.1") | libvips 8.18.7, glib 2.90.0, pango 1.58.2, librsvg 2.63.2, fribidi 1.0.17, libexif 0.6.26, proxy-libintl 0.5, libheif 1.23.5 |
| MPL-1.1 | cairo 1.18.6 (Windows and other non-WASM builds) |
| BSD 2-Clause plus AOMedia Patent License 1.0 | aom 3.15.1 |
| zlib / IJG / BSD-3 | mozjpeg |
| MIT | cgif, expat, harfbuzz, lcms, libffi, libnsgif, libultrahdr, libxml2, pixman, resvg (WASM), emscripten (WASM) |
| BSD-like | fontconfig, freetype, highway, libarchive, libimagequant, libpng, libtiff, libwebp, zlib-ng |

HEVC decoders (libde265) and encoders (x265) are not in the sharp bundles. That is why sharp alone cannot
decode HEVC, and why `libheif-js` is used.

## Is LGPL-2.1 or LGPL-2.0 text required?

No, on the evidence found. All libraries that are LGPL-2.x upstream are "or later" and are shipped under
LGPL-3.0 by the sharp-libvips project, and the repository already holds `LICENSES/LGPL-3.0.txt` and
`LICENSES/GPL-3.0.txt`. cairo is the one `LGPL-2.1-only` component; it is used under MPL-1.1, so the text
that would be missing is MPL-1.1, not LGPL-2.1. Neither LGPL-2.1 nor LGPL-2.0 text exists in `node_modules`,
and none was added.

Caveat for a distributed Docker image: the Debian `node:24-bookworm-slim` base brings its own LGPL-2.1
components (for example glibc), and Debian ships those texts under `/usr/share/common-licenses/` in the
image. That is Debian's package licensing, not this repository's.

## Follow-ups

1. Add the MPL-1.1 text (and a note on where cairo source is) before any distribution of a build that
   contains the Windows or macOS sharp bundles. Counsel to confirm whether the Linux x64 bundle needs it.
2. After the first Linux build, run `node -e "console.log(require('sharp').versions)"` and compare it with
   the versions in `THIRD-PARTY-NOTICES.md`.
3. Re-run this audit when `package-lock.json` changes (`heic-decode`, `libheif-js`, `sharp`).
