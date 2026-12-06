# Third-party notices

This file lists the components under the GNU Lesser General Public License (LGPL) that run on the server
when IBVS is deployed. Every other dependency is under a permissive licence (MIT, ISC, Apache-2.0, BSD),
and its licence ships with the package in `node_modules`.

All of these components are used **unmodified**, exactly as published on npm. They are **loaded
dynamically** at run time and are not compiled into IBVS code:

- libvips and its libraries are shared libraries loaded by sharp's native add-on.
- libheif-js is a separate WebAssembly module, loaded through `heic-decode` only when a HEIC preview is
  drawn (`apps/web/src/server/evidence-media.ts`). Both are listed in `serverExternalPackages`
  (`apps/web/next.config.ts`), so they are loaded from `node_modules` and not bundled.

Anyone who receives the deployed software may replace these libraries with modified versions of their own
(for example, a different `libheif-js` or `@img/sharp-libvips-*` package version). The corresponding
source code is available from the upstream projects listed below, at the versions given.

## Licence texts

- [`LICENSES/LGPL-3.0.txt`](LICENSES/LGPL-3.0.txt): GNU Lesser General Public License v3. Copied unchanged
  from `node_modules/libheif-js/LICENSE`.
- [`LICENSES/GPL-3.0.txt`](LICENSES/GPL-3.0.txt): GNU General Public License v3. The LGPL-3.0 is a set of
  additional permissions on top of the GPL-3.0. Extracted unchanged from
  `node_modules/libheif-js/libheif-wasm/LICENSE`.
- [`LICENSES/libheif-LICENSE.txt`](LICENSES/libheif-LICENSE.txt): libheif's own licence file as shipped by
  libheif-js. It holds LGPL-3.0, GPL-3.0 and MIT, and says which parts of libheif each applies to.

**LGPL-2.1 and LGPL-2.0 texts are deliberately not included.** Several libvips dependencies (GLib, Pango,
librsvg, FriBidi, libexif, libvips itself) are licensed upstream as "LGPL-2.1-or-later" or
"LGPL-2.0-or-later". The sharp-libvips packages state, in the README shipped with every
`@img/sharp-*` package, that these libraries are distributed under **LGPL-3.0** "via the 'any later
version' clause of the LGPLv2 or LGPLv2.1". The licence that governs what is shipped is therefore the
LGPL-3.0 (with the GPL-3.0 it incorporates), and both are in this directory. No component in the
production dependency tree was found that is licensed under LGPL-2.1-only or LGPL-2.0-only. If a future
dependency or a distributed Docker base image brings in such a component, add that text at that time. The
canonical texts are at <https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt> and
<https://www.gnu.org/licenses/old-licenses/lgpl-2.0.txt>. See
`docs/licensing/DEPENDENCY-LICENCE-AUDIT.md` for the evidence.

cairo is dual-licensed upstream (LGPL-2.1-only or MPL-1.1). sharp-libvips states that it uses cairo under the
**Mozilla Public License 1.1** (read from the Windows x64 package README; the Windows x64 package is the
only one with cairo installed here, and the Linux libvips packages were not installed to check). The MPL-1.1 text is not yet in this directory. Add it (<https://www.mozilla.org/en-US/MPL/1.1/>)
before any build that contains the `@img/sharp-libvips-*` or `@img/sharp-win32-*` binaries is conveyed.

## Components

### HEIC decoding: libheif-js (with libheif and libde265)

| Component | Version | Licence | Upstream source |
| --- | --- | --- | --- |
| libheif-js (npm), an Emscripten/WebAssembly build of libheif | 1.23.5 | LGPL-3.0 | <https://github.com/catdad-experiments/libheif-js> |
| libheif, inside libheif-js | 1.23.5 | LGPL-3.0 (the library; libheif's examples and Go/C++ wrappers are MIT) | <https://github.com/strukturag/libheif> |
| libde265, the HEVC decoder compiled into libheif-js | 1.0.15 (the default in libheif v1.23.5's `build-emscripten.sh`; the string `1.0.15` is present in the shipped `libheif.wasm`. Not recorded in the npm package itself) | LGPL-3.0 (sample applications MIT) | <https://github.com/strukturag/libde265> (tag `v1.0.15`, commit `17bb8d9`) |

Corresponding source for the HEIC path at the pinned versions: npm `libheif-js@1.23.5` is built from tag
`1.23.5` (commit `d8ec4bc`, equal to the package's `gitHead`) of `catdad-experiments/libheif-js`. Its
WebAssembly binary is downloaded from the `v1.23.5` release of
<https://github.com/catdad-experiments/libheif-emscripten>, which was built from libheif tag `v1.23.5`
(commit `413e2a8`) with Emscripten. Upstream libheif source is <https://github.com/strukturag/libheif>.

`heic-decode` 2.1.0 (ISC, <https://github.com/catdad-experiments/heic-decode>) is the thin wrapper IBVS
calls; it is not LGPL.

### Image processing: sharp's libvips build

sharp 0.35.5 itself is Apache-2.0. On the deployment platform (Linux x64) its native code comes from
`@img/sharp-linux-x64` 0.35.5 (Apache-2.0) and the libvips bundle **`@img/sharp-libvips-linux-x64`
1.3.4** (package licence LGPL-3.0-or-later; source and build scripts at
<https://github.com/lovell/sharp-libvips>). The bundle holds libvips and the libraries it depends on.
These are the LGPL-licensed ones:

| Component | Version | Licence | Upstream source |
| --- | --- | --- | --- |
| libvips | 8.18.7 | LGPL-2.1-or-later upstream; used as LGPL-3.0 | <https://github.com/libvips/libvips> |
| libheif (AV1 HEIF/AVIF in sharp; no HEVC decoder) | 1.23.5 | LGPL-3.0 | <https://github.com/strukturag/libheif> |
| GLib | 2.90.0 | LGPL-2.1-or-later upstream; used as LGPL-3.0 | <https://gitlab.gnome.org/GNOME/glib> |
| Pango | 1.58.2 | LGPL-2.0-or-later upstream; used as LGPL-3.0 | <https://gitlab.gnome.org/GNOME/pango> |
| librsvg | 2.63.2 | LGPL-2.1-or-later upstream; used as LGPL-3.0 | <https://gitlab.gnome.org/GNOME/librsvg> |
| GNU FriBidi | 1.0.17 | LGPL-2.1-or-later upstream; used as LGPL-3.0 | <https://github.com/fribidi/fribidi> |
| libexif | 0.6.26 | LGPL-2.1-or-later upstream; used as LGPL-3.0 | <https://github.com/libexif/libexif> |
| proxy-libintl | 0.5 | LGPL-3.0 (per sharp-libvips) | <https://github.com/frida/proxy-libintl> |
| cairo | 1.18.6 | LGPL-2.1 or MPL-1.1 upstream; used as MPL-1.1 (per sharp-libvips) | <https://gitlab.freedesktop.org/cairo/cairo> |

The "used as LGPL-3.0" column is taken from the sharp-libvips README (see above); the upstream
"or-later" terms are the authors' published licences and were not re-verified file by file here.
Components in the same bundle under permissive licences (aom, cgif, expat, fontconfig, freetype, harfbuzz,
highway, lcms, libarchive, libffi, libimagequant, libnsgif, libpng, libtiff, libultrahdr, libwebp, libxml2,
mozjpeg, pixman, zlib-ng, resvg) are listed in the README of each `@img/sharp-*` package. aom comes with
the AOMedia Patent License 1.0.

The versions are those sharp reports for its libvips build (`require("sharp").versions`). They were read
from the locally installed `@img/sharp-win32-x64` 0.35.5. The Linux package of the same sharp release
bundles the same libvips release, but confirm it on the deployed platform with
`node -e "console.log(require('sharp').versions)"`. For the complete list of libraries in the bundle and
each one's licence, see the licence table in the sharp-libvips repository for release 1.3.4.

## What this file does not cover

This notice covers copyright licences only. It does not address patents. In particular, it makes no claim
about the patent status of HEVC (H.265) decoding, which libde265 performs. That question is separate and
is not resolved here. See `docs/licensing/HEVC-PATENT-AND-LGPL-OBLIGATIONS.md`. Nothing in this repository is
legal advice or legal clearance.

## Other non-permissive licences in the production dependency tree

- `lightningcss` 1.32.0 and its platform packages: MPL-2.0 (build-time CSS tooling pulled in by
  `@tailwindcss/node`; unmodified). MPL-2.0 is file-level; source is at
  <https://github.com/parcel-bundler/lightningcss>.
- `caniuse-lite`: CC-BY-4.0 (browser-support data). Credit: <https://github.com/browserslist/caniuse-lite>.
