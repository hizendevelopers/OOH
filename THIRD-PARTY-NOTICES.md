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

The LGPL-2.1 and LGPL-2.0 texts that several libvips dependencies use are **not yet in this repository**.
No copy exists in the installed `node_modules`, and none was downloaded for this file. They must be added
from <https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt> and
<https://www.gnu.org/licenses/old-licenses/lgpl-2.0.txt> before this notice is complete for those
libraries.

## Components

### HEIC decoding: libheif-js (with libheif and libde265)

| Component | Version | Licence | Upstream source |
| --- | --- | --- | --- |
| libheif-js (npm), an Emscripten/WebAssembly build of libheif | 1.23.5 | LGPL-3.0 | <https://github.com/catdad-experiments/libheif-js> |
| libheif, inside libheif-js | 1.23.5 | LGPL-3.0 (the library; libheif's examples and Go/C++ wrappers are MIT) | <https://github.com/strukturag/libheif> |
| libde265, the HEVC decoder compiled into libheif-js | the version pinned by libheif-js 1.23.5's build (not recorded in the npm package) | LGPL-3.0 | <https://github.com/strukturag/libde265> |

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
| libvips | 8.18.7 | LGPL-2.1-or-later | <https://github.com/libvips/libvips> |
| libheif (AV1 HEIF/AVIF in sharp; no HEVC decoder) | 1.23.5 | LGPL-3.0 | <https://github.com/strukturag/libheif> |
| GLib | 2.90.0 | LGPL-2.1-or-later | <https://gitlab.gnome.org/GNOME/glib> |
| Pango | 1.58.2 | LGPL-2.0-or-later | <https://gitlab.gnome.org/GNOME/pango> |
| librsvg | 2.63.2 | LGPL-2.1-or-later | <https://gitlab.gnome.org/GNOME/librsvg> |
| GNU FriBidi | 1.0.17 | LGPL-2.1-or-later | <https://github.com/fribidi/fribidi> |
| cairo | 1.18.6 | LGPL-2.1 or MPL-1.1 | <https://gitlab.freedesktop.org/cairo/cairo> |

The versions are those sharp reports for its libvips build (`require("sharp").versions`). They were read
from the locally installed `@img/sharp-win32-x64` 0.35.5. The Linux package of the same sharp release
bundles the same libvips release, but confirm it on the deployed platform with
`node -e "console.log(require('sharp').versions)"`. For the complete list of libraries in the bundle and
each one's licence, see the licence table in the sharp-libvips repository for release 1.3.4.

## What this file does not cover

This notice covers copyright licences only. It does not address patents. In particular, it makes no claim
about the patent status of HEVC (H.265) decoding, which libde265 performs. That question is separate and
is not resolved here.
