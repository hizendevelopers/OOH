"use client";
// Evidence photographs for reviewers. The picture shown is the display preview
// (?variant=preview: a JPEG drawn on the server from HEIC/HEIF originals, the original itself for JPEG),
// so it draws in every supported browser. The evidence is always the original, which stays one click
// away. If the preview cannot be drawn, a download link to the original is shown instead of a broken image.
import { useState } from "react";
import { Download } from "lucide-react";

export const evidenceUrl = (inspectionId: string, kind: string) =>
  `/api/inspections/${inspectionId}/media/${kind}`;
export const evidencePreviewUrl = (inspectionId: string, kind: string, retry?: number) =>
  `${evidenceUrl(inspectionId, kind)}?variant=preview${retry ? `&retry=${retry}` : ""}`;
export const evidenceDownloadUrl = (inspectionId: string, kind: string) =>
  `${evidenceUrl(inspectionId, kind)}?download=1`;

// Link to the original file, unchanged (HEIC stays HEIC).
export function EvidenceOriginalLink({
  inspectionId,
  kind,
  ar,
  className = "secondary",
}: {
  inspectionId: string;
  kind: string;
  ar: boolean;
  className?: string;
}) {
  return (
    <a className={className} href={evidenceDownloadUrl(inspectionId, kind)} download>
      <Download size={15} aria-hidden /> {ar ? "تنزيل الصورة الأصلية" : "Download original"}
    </a>
  );
}

export function EvidenceImage({
  inspectionId,
  kind,
  alt,
  ar,
  retry,
  className,
  loading,
  downloadLink = true,
}: {
  inspectionId: string;
  kind: string;
  alt: string;
  ar: boolean;
  retry?: number;
  className?: string;
  loading?: "lazy" | "eager";
  // Off where the image already sits inside a link (a link inside a link is invalid HTML).
  downloadLink?: boolean;
}) {
  const src = evidencePreviewUrl(inspectionId, kind, retry);
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === src)
    return (
      <span className={["evidence-fallback", className].filter(Boolean).join(" ")} role="note" dir={ar ? "rtl" : "ltr"}>
        <span>
          {ar
            ? "تعذر عرض هذه الصورة في المتصفح. الصورة الأصلية محفوظة دون تغيير."
            : "This photo cannot be shown in the browser. The original is kept unchanged."}
        </span>
        {downloadLink && <EvidenceOriginalLink inspectionId={inspectionId} kind={kind} ar={ar} />}
      </span>
    );
  return (
    // Private, same-origin evidence; next/image would try to optimise it.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} className={className} loading={loading} onError={() => setFailed(src)} />
  );
}
