# Historical low-resolution evidence report (owner runbook)

Purpose: find inspections already in the database whose stored photographs have a shorter side below
320 px (`MIN_PHOTO_SHORT_EDGE`, `packages/domain/src/inspection.ts`) and decide which need a resurvey.
Before the BUG-01 fix (verifier `gallery-exif-v1`), a gallery photo under 320 px could be accepted at upload.
Review-time analysis (`image-analysis.ts`, `risk-analysis.ts`) refuses such a photo: it records
`integrity_failure` (`missing_or_invalid_private_JPEG`) with `blocksApproval`, so a supervisor cannot approve
the visit. HEIC/HEIF originals are skipped by that analysis, so a small HEIC does not block approval.

The OWNER runs this. Nothing here changes data. Do not paste connection strings or credentials into chat,
tickets or logs.

## What is and is not stored

| Source | Dimensions in the database? |
| --- | --- |
| Camera photos (`media_evidence.width/height`) | Yes, always (camera upload enforces 320 px). |
| Gallery photos (any verifier version) | No. The gallery path never writes `width`/`height`. |
| `media_analysis.facts` | Yes, but only for photos that passed review analysis (so >= 320 px). |
| `media_verification.reason_codes` | Only gallery-exif-v2 rejections: `resolution_too_low:WxH`. |

So for a gallery photo saved under `gallery-exif-v1` the size is NOT in the database. The SQL step reports
those as `finding = unknown_not_stored` with NULL dimensions, never a guess. Step 2 measures the original
bytes to settle them.

## Step 1. SQL report (read only)

Run against the database you intend to inspect, from a shell you control:

```
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/report-low-resolution-evidence.sql
```

The file is `BEGIN READ ONLY; SELECT ...; ROLLBACK;`, so the server itself rejects any write. It reads no
photo bytes, GPS or worker names. Two result sets:

1. One row per current received photo that is below the minimum or unmeasured: `inspection_id`,
   `assignment_id`, `face_code`, `photo_kind`, `photo_source`, `original_format`, `verifier_version`,
   `width_px`, `height_px`, `short_edge_px`, `dimension_source`, `finding` (`below_minimum` or
   `unknown_not_stored`), `inspection_status`, `review_state`, `assignment_status`,
   `analysis_integrity_failure`, `approval_blocked`, `recommended_action`.
2. Totals, to check the detail against the whole table.

Reading the columns:

- `approval_blocked = true`: a known under-minimum JPEG, or a stored assessment already shows the blocking
  `integrity_failure` for that photo. `false`: a known under-minimum HEIC/HEIF (not blocked by analysis, but the
  policy minimum is not met). NULL: unknown.
- `recommended_action` starting `URGENT`: the visit was approved while holding an under-minimum photo.
  A supervisor should review it and request a resurvey. `request_resurvey`: pending visit that cannot pass
  review. `measure_original_bytes...`: run step 2. `none...`: already returned, or not submitted yet.

## Step 2. Measure the stored originals (read only)

Needed for every row with `finding = unknown_not_stored`. The script reads each stored original, measures it
with sharp (orientation applied), and compares the shorter side with 320. It refuses to run unless you pass the
flag, uses one read-only database session (read-only by default and `BEGIN READ ONLY`, SELECT only, ROLLBACK),
only reads from the evidence store, and prints no credentials, keys, URLs, GPS or image bytes.

In your own shell, set the same variables the app uses (`DATABASE_URL` and the evidence store settings:
`IBVS_EVIDENCE_STORE` plus `IBVS_EVIDENCE_S3_*` or `IBVS_EVIDENCE_DIR`). A read-only database role and
read-only storage credentials are preferable. Do not use the `db:`, `user:` or `org:` npm scripts or
`scripts/with-app-env.mjs` for this.

```
npx tsx scripts/report-low-resolution-evidence.ts --confirm-read-only --format=csv > low-resolution-report.csv
```

Without `--confirm-read-only` it exits with code 2 and does nothing. Add `--format=json` for JSON (default).
Rows where the original is missing, unreadable or corrupt have `measurement = unreadable_or_missing` and NULL
sizes; investigate those separately (review analysis also blocks approval for them). The output file lists
inspection ids and photo kinds: handle it as internal operational data.

## After the report

1. Handle `URGENT` rows first: supervisor reviews the approved visit and requests a resurvey with the normal
   resurvey action in the review screen. Evidence is never edited or deleted; a resurvey creates a new visit.
2. Pending rows with `approval_blocked = true` will fail review: request a resurvey.
3. Keep the output with the ticket. Re-run both steps after the resurveys to confirm nothing remains.

## Testing

`tests/historical-evidence-report.test.ts` seeds synthetic data in a local PGlite database (including
`gallery-exif-v1` photos under 320 px) and proves both steps find them, report NULL where unknown, and leave
every table and evidence file unchanged. It is a proof of the method, not a statement about production data.
