-- Historical low-resolution evidence report. STRICTLY READ ONLY.
--
-- Finds stored photographs whose shorter side is below 320 px (MIN_PHOTO_SHORT_EDGE in
-- packages/domain/src/inspection.ts) or whose size cannot be established from the database.
-- Contains SELECT statements only, inside BEGIN READ ONLY ... ROLLBACK, so the server itself
-- refuses any write. It reads no photo bytes, no GPS, no worker names and no credentials.
--
-- Run it as the owner against the database you intend to inspect (see
-- docs/ops/historical-evidence-report.md), for example:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/report-low-resolution-evidence.sql
--
-- WHERE THE DIMENSIONS COME FROM (first one present wins; never guessed):
--   media_evidence.width/height   camera photos only (the gallery path never writes them).
--   media_analysis.facts          written by review-time analysis, which only ever succeeds for >= 320 px.
--   media_verification reason     "resolution_too_low:WxH", written by verifier gallery-exif-v2 (BUG-01 fix).
-- A gallery photo saved under verifier gallery-exif-v1 (before BUG-01) has NO stored dimensions. For it
-- width_px / height_px / short_edge_px are NULL and finding = 'unknown_not_stored'. The review-time
-- analysis rejects such a photo as integrity_failure (missing_or_invalid_private_JPEG), which blocks
-- approval; when a stored assessment (verification_runs) shows that, it is reported as
-- analysis_integrity_failure = true. To establish the real size, run the second step,
-- scripts/report-low-resolution-evidence.ts, which measures the stored original bytes with sharp.
--
-- approval_blocked:
--   true  = known under-minimum JPEG (review-time analysis throws, raising integrity_failure with
--           blocksApproval), or a stored assessment already recorded that integrity_failure for the photo.
--   false = known under-minimum HEIC/HEIF (review analysis skips HEIC, so it does not block; the
--           gallery verifier rejects it, and the policy minimum is still not met).
--   NULL  = unknown.

BEGIN READ ONLY;

-- 1) One row per current (not superseded), received photograph that is below the minimum or unmeasured.
WITH latest_run AS (
  SELECT DISTINCT ON (inspection_id) inspection_id, report
  FROM verification_runs
  ORDER BY inspection_id, created_at DESC, id DESC
),
photo AS (
  SELECT
    m.id AS media_id,
    m.inspection_id,
    m.kind,
    m.source,
    m.original_format,
    v.verifier_version,
    v.status AS gallery_verdict,
    COALESCE(m.width, (a.facts->>'width')::int, vr.wh[1]::int)  AS width_px,
    COALESCE(m.height, (a.facts->>'height')::int, vr.wh[2]::int) AS height_px,
    CASE
      WHEN m.width IS NOT NULL AND m.height IS NOT NULL THEN 'media_evidence'
      WHEN (a.facts->>'width') IS NOT NULL AND (a.facts->>'height') IS NOT NULL THEN 'media_analysis'
      WHEN vr.wh IS NOT NULL THEN 'media_verification_reason'
      ELSE NULL
    END AS dimension_source,
    EXISTS (
      SELECT 1
      FROM latest_run lr,
           jsonb_array_elements(
             CASE WHEN jsonb_typeof(lr.report->'signals') = 'array' THEN lr.report->'signals' ELSE '[]'::jsonb END
           ) s
      WHERE lr.inspection_id = m.inspection_id
        AND s->>'code' = 'integrity_failure'
        AND s->'evidence'->>'kind' = m.kind
        AND s->'evidence'->>'reason' = 'missing_or_invalid_private_JPEG'
    ) AS analysis_integrity_failure
  FROM media_evidence m
  LEFT JOIN media_verification v ON v.media_id = m.id
  LEFT JOIN media_analysis a ON a.media_id = m.id
  LEFT JOIN LATERAL (
    SELECT regexp_match(e->>'code', '^resolution_too_low:([0-9]+)x([0-9]+)$') AS wh
    FROM jsonb_array_elements(
           CASE WHEN v.reason_codes IS NOT NULL AND jsonb_typeof(v.reason_codes) = 'array'
                THEN v.reason_codes ELSE '[]'::jsonb END
         ) e
    WHERE e->>'code' LIKE 'resolution_too_low:%'
    LIMIT 1
  ) vr ON true
  WHERE m.receipt_id IS NOT NULL
    AND m.superseded_at IS NULL
),
classified AS (
  SELECT
    p.*,
    LEAST(p.width_px, p.height_px) AS short_edge_px,
    CASE
      WHEN p.width_px IS NULL OR p.height_px IS NULL THEN 'unknown_not_stored'
      WHEN LEAST(p.width_px, p.height_px) < 320 THEN 'below_minimum'
      ELSE 'meets_minimum'
    END AS finding
  FROM photo p
)
SELECT
  c.inspection_id,
  i.assignment_id,
  f.code AS face_code,
  c.kind AS photo_kind,
  c.source AS photo_source,
  c.original_format,
  c.verifier_version,
  c.gallery_verdict,
  c.width_px,
  c.height_px,
  c.short_edge_px,
  c.dimension_source,
  c.finding,
  i.status AS inspection_status,
  rc.state AS review_state,
  asg.status AS assignment_status,
  c.analysis_integrity_failure,
  CASE
    WHEN c.finding = 'below_minimum' AND c.original_format IN ('heic', 'heif') THEN false
    WHEN c.finding = 'below_minimum' THEN true
    WHEN c.finding = 'unknown_not_stored' AND c.analysis_integrity_failure THEN true
    ELSE NULL
  END AS approval_blocked,
  CASE
    WHEN i.status <> 'server_received'
      THEN 'none_yet: visit not submitted, the worker must replace the photo before submitting'
    WHEN c.finding = 'below_minimum' AND rc.state = 'approved'
      THEN 'URGENT: visit was approved with an under-minimum photo, supervisor to review and request a resurvey'
    WHEN c.finding = 'below_minimum' AND rc.state IN ('rejected', 'resurvey_requested')
      THEN 'none: already returned, confirm the resurvey photo meets 320 px'
    WHEN c.finding = 'below_minimum'
      THEN 'request_resurvey: photo is under 320 px and cannot pass review'
    WHEN c.finding = 'unknown_not_stored' AND c.analysis_integrity_failure AND rc.state = 'approved'
      THEN 'URGENT: measure the original bytes (second step), approved despite a recorded integrity_failure'
    WHEN c.finding = 'unknown_not_stored' AND c.analysis_integrity_failure
      THEN 'measure_original_bytes_then_request_resurvey_if_confirmed'
    WHEN c.finding = 'unknown_not_stored'
      THEN 'measure_original_bytes: size not stored and no analysis on record'
  END AS recommended_action
FROM classified c
JOIN inspections i ON i.id = c.inspection_id
JOIN billboard_faces f ON f.id = i.face_id
LEFT JOIN assignments asg ON asg.id = i.assignment_id
LEFT JOIN review_cases rc ON rc.inspection_id = c.inspection_id
WHERE c.finding <> 'meets_minimum'
ORDER BY
  (c.finding = 'below_minimum') DESC,
  (rc.state = 'approved') DESC NULLS LAST,
  i.created_at, c.inspection_id, c.kind;

-- 2) Totals, so the detail above can be checked against the whole table.
SELECT
  count(*) AS received_current_photos,
  count(*) FILTER (WHERE m.width IS NOT NULL AND m.height IS NOT NULL) AS dimensions_in_media_evidence,
  count(*) FILTER (WHERE m.width IS NULL OR m.height IS NULL) AS dimensions_not_in_media_evidence,
  count(*) FILTER (WHERE m.source = 'gallery') AS gallery_photos,
  count(*) FILTER (WHERE m.source = 'gallery' AND v.verifier_version = 'gallery-exif-v1') AS gallery_photos_verifier_v1,
  count(*) FILTER (WHERE m.width IS NOT NULL AND m.height IS NOT NULL AND LEAST(m.width, m.height) < 320) AS known_below_minimum_in_media_evidence
FROM media_evidence m
LEFT JOIN media_verification v ON v.media_id = m.id
WHERE m.receipt_id IS NOT NULL AND m.superseded_at IS NULL;

ROLLBACK;
