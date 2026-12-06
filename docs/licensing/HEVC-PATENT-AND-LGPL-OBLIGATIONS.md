# HEIC preview: LGPL obligations and HEVC patent considerations

Engineering notes for the owner and for counsel. **This is not legal advice and is not legal clearance.**
Qualified legal counsel must confirm every conclusion here before it is relied on. Date: 2026-12-06. Full
background and measurements: `remediation-report/HEIC-LICENCE-AND-RUNTIME-ASSESSMENT.md`.

The HEIC preview implementation and its fallback (download the original) are unchanged by this document.

## 1. LGPL obligations by deployment

Components: `libheif-js` 1.23.5 (libheif 1.23.5 plus libde265 1.0.15, LGPL-3.0) and the sharp-libvips bundle
(LGPL-3.0). Both are used unmodified.

| Scenario | Is the library "conveyed"? | What IBVS must provide |
| --- | --- | --- |
| (a) Vercel, server-side, network use | No, in the engineering reading. LGPL-3.0 and GPL-3.0 §0 say interaction over a network with no transfer of a copy is not conveying. LGPL has no AGPL-style network clause. Users receive JPEG previews and original files, not library code. | Nothing is triggered. Keep `THIRD-PARTY-NOTICES.md` and `LICENSES/` current as good practice. Keep the libraries unmodified. Vercel, as host, is the party that runs the function. Counsel to confirm. |
| Public GitHub repository | No. It names and pins packages by version and integrity hash and does not contain their code. | Nothing for the libraries. |
| (b) Docker image / compose / on-prem handed to a customer or any third party | Yes | (1) Prominent notice that the libraries are used and are LGPL (4a): `THIRD-PARTY-NOTICES.md` in the image. (2) The LGPL-3.0 and GPL-3.0 texts with the work (4b): `LICENSES/` must be copied into the image or delivery. (3) Corresponding source or a written offer for each LGPL component at the exact version (GPL-3.0 §6, via LGPL): see section 2. (4) Ability to replace the library (4d). (5) Installation Information only for a "User Product" (consumer device); an on-prem server for a business is not obviously one. Counsel to confirm. |
| Client-side decoding (an alternative, not implemented) | Yes, the WASM would be sent to each browser | Same list as (b), served from the web app. |

Notes on the Docker setup in this repository:

- The `Dockerfile` runs `npm ci` and `npm run build` and does not prune devDependencies, so the image holds
  every package in `package-lock.json`, including dev tools and test browsers. Anything distributed carries
  that tree. Consider `npm ci --omit=dev` for a distribution image, with a separate review.
- `LICENSES/` and `THIRD-PARTY-NOTICES.md` are copied into the image by `COPY . .`, since `.dockerignore`
  does not exclude them (checked). Keep it that way.
- `compose.yaml` pulls `postgis/postgis:17-3.5` from a registry at deploy time. The customer pulls it, so
  IBVS does not convey it. If it were ever bundled, PostGIS (GPL-2.0-or-later) and PostgreSQL licences apply.

### Does the WASM embedding affect relinking?

Short answer: it does not defeat it today, provided the package stays external. Reasons:

- The LGPL-3.0 §4(d) alternative (d1) is a "suitable shared library mechanism": the application uses, at run
  time, a copy of the library already present on the user's system, and keeps working with a modified
  version of it.
- `libheif-js` is a separate npm package. The base64 WASM is embedded inside the package's own file
  (`libheif-wasm/libheif-bundle.js`), not inside IBVS code. IBVS loads it with `require`/`import` through
  `heic-decode`. A recipient can replace `node_modules/libheif-js` (or that file) with a modified build,
  and IBVS needs no relink step.
- `apps/web/next.config.ts` lists `heic-decode` and `libheif-js` in `serverExternalPackages`, so Next does
  not bundle the package into IBVS chunks. **Keep it there.** If the package were bundled into an
  application chunk, replacing it would need a rebuild of IBVS, and then the "Minimal Corresponding
  Source plus relinkable form" alternative (4d0) would apply instead.
- The base64 embedding does make the library harder to swap in place than a separate `.wasm` file would
  be, since it is one large JS file. This is a usability point, not a legal bar, because the whole file
  can be replaced. The unused `libheif.wasm` variant ships in the same package.
- On Vercel, third parties cannot modify the deployment. The relink requirement matters only on
  conveyance. Counsel to confirm the 4d analysis for the Docker/on-prem case.

## 2. Is the corresponding source publicly available at the pinned version?

Checked read-only on 2026-12-06 through the npm registry and the GitHub API.

| Item | Result |
| --- | --- |
| `libheif-js@1.23.5` on npm | `gitHead` d8ec4bc3bc5bf8055975577bccbbc7e1d7313c2d. Provenance attestation present (SLSA v1, published by GitHub Actions). |
| GitHub tag `1.23.5` in `catdad-experiments/libheif-js` | Exists, same commit d8ec4bc. (The `v1.23.5` form does not exist. The repository's Releases page is empty. Tags are used.) |
| WASM binary | Fetched by `scripts/install.js` (`const version = 'v1.23.5'`) from the `libheif-emscripten` release `v1.23.5`, published 2026-09-28, release text "libheif @ 413e2a8, tagged as v1.23.5". Assets: `libheif.js`, `libheif.tar.gz`, `LICENSE`. |
| libheif | Tag `v1.23.5` in `strukturag/libheif` = 413e2a87e6a70b3eccc3a3adc5801179dd2d9e00. Public. |
| libde265 | libheif's `build-emscripten.sh` at `v1.23.5` downloads libde265 1.0.15 (`LIBDE265_VERSION` default) from the official release tarball. Tag `v1.0.15` = 17bb8d9fcea62db8cdeb0fc7ef8d15dbd19a22e4. The string `1.0.15` is present in `libheif.wasm`. Whether the release build overrode the default is not verifiable from public files. |
| sharp-libvips | Tag `v1.3.4` in `lovell/sharp-libvips` = 158bf3bfb1e11de50032645873d52e5920c26986. Public. |
| Emscripten version | `libheif-emscripten` workflow sets Emscripten 3.1.61. |

Gaps and risks:

1. The build is reproducible only in principle: the binary comes from a GitHub release artifact, and
   release assets can be removed. If IBVS ever conveys it, mirror libheif, libde265 1.0.15, and
   `libheif-emscripten` source at these commits, with the exact build instructions, in an IBVS-controlled
   store, or make a written offer valid for at least three years (the period commonly used, confirm).
2. The libde265 version is inferred. Confirm it with the maintainer or by rebuilding if conveying.
3. The `libheif-js` package ships no libde265 licence or copyright file. The notice in this repository
   covers it, but a distributed image should also carry libde265's `COPYING`.
4. The libheif-emscripten repository README says it is built "without modification" of libheif's scripts.
   No patches to libheif or libde265 were found.

## 3. Obligations summary for IBVS

Always (cheap, recommended): keep `THIRD-PARTY-NOTICES.md` and `LICENSES/`; keep the packages unmodified; keep
them in `serverExternalPackages`; keep `package-lock.json` hashes pinned.

Before distributing any image or build: ship notices and licence texts, mirror or offer source, document
how to replace `libheif-js` and the `@img/sharp-libvips-*` package, add the MPL-1.1 text for cairo, review
the Docker base image's own licences, and have counsel review.

## 4. HEVC patent considerations

The LGPL and ISC licences give copyright permissions only. They do not license patents. Neither libheif's
nor libde265's README grants HEVC patent rights.

What is publicly stated (checked 2026-12-06; terms are subject to change):

- Access Advance (HEVC Advance) licenses decoders and encoders "in Devices, Software, and Commercial
  Content Distribution". Its program overview (July 2026) defines "Cloud-Based Services" to include
  processing content at the End User's request with HEVC decoders where the output is returned to the End
  User. Server-side HEIC-to-JPEG previews for reviewers can plausibly fit that wording. Whether an
  internal business tool counts, and how royalties would be counted, is not clear from public text.
- The Via LA HEVC/VVC program was acquired by Access Advance on 2025-12-15 and is now run by Video Codec
  Licensing LLC. Its public royalty page covers products sold to end users and does not mention software,
  cloud, or still images.
- Patent rights are territorial. Relevant places: where decoding runs (the Vercel region), where the users
  are, and where the company is established. Coverage in each was not surveyed.
- Pool licensors are not all licensors. Independent HEVC patent holders may exist.
- Neither pool page addresses HEIF still images specifically.
- The sharp prebuilt bundle includes no HEVC decoder. The HEVC path was an explicit choice (libde265).
- Commercial deployment: for a paid service, a larger user base, or a sale of the software to customers,
  treat the HEVC question as a procurement and counsel item before launch.

**Counsel must decide**: whether a licence is needed for server-side HEVC decoding in the company's
position, whether the exposure differs for the hosted case versus a distributed image, and whether to
accept the risk in writing.

## 5. Alternatives and effort

| Option | Effect | Rough effort | Notes |
| --- | --- | --- | --- |
| Disable HEVC decoding, keep JPEG-only previews, keep "Download original" | No server-side HEVC. AV1-HEIF and JPEG previews continue. Original is unchanged. | Small: a configuration flag around the HEVC branch in `apps/web/src/server/evidence-media.ts` plus UI text and one test. Roughly half a day to one day. Not done here. | Weakest reviewer experience for iPhone HEIC. Fits the existing fallback. |
| Ask iPhone users to set Settings > Camera > Formats > Most Compatible | New photos are JPEG; no HEVC in the pipeline | No code. Policy, training or MDM. | Does not convert existing files. In-app capture already produces JPEG. |
| Decode in the reviewer's browser | Server never decodes HEVC; the LGPL WASM is conveyed to browsers, so notices and source availability apply | A few days: Web Worker, CSP `wasm-unsafe-eval`, tests, UX. | The patent position moves to end devices. Whether that lowers exposure needs counsel. |
| Safari-only native display | Apple's decoder | None for code; reviewer platform policy | Only Safari shows HEIC inline. |
| Licensed commercial HEVC decoder | Company buys a patent-cleared decoder | Procurement plus integration, days to weeks. Cost not researched. | libde265 LGPL terms no longer apply if replaced. |
| Own ffmpeg or libde265 build (for example libvips with libde265) | No change in patent position. | Days; also leaves the sharp prebuilt binaries. | Does not remove the patent question. |
| Obtain an Access Advance licence | Patent coverage if applicable | Counsel and commercial negotiation | Terms and applicability to be confirmed with Access Advance. |
| External conversion service | Not allowed: evidence must not leave the system | n/a | Rejected. |

## 6. Decisions still open (owner and counsel)

1. HEVC patent position for server-side decoding (counsel; highest priority).
2. Whether the Docker image or any build will ever be given to a third party (owner). If yes, counsel reviews
   the compliance package before first delivery.
3. Whether to add the MPL-1.1 text and a libde265 `COPYING` now (owner; low cost).
4. Whether to mirror upstream source for the pinned versions (owner).
5. Repository licence statement, or private repository (owner). The repo has no LICENSE of its own.
