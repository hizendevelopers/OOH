import { z } from "zod";
import type { Actor } from "@ibvs/domain";
import { getDb } from "./db";
import { requireAdmin } from "./service";

// Current active assignment of specific faces, by id, for checking the outcome of a bulk assignment whose answer
// was lost. Unlike the inventory list it has no row cap, so a face is missing from the answer only when it is
// not in the administrator's organization. Read-only.
export const FACE_STATUS_MAX_IDS = 200;
export const faceStatusInput = z.array(z.string().uuid()).min(1).max(FACE_STATUS_MAX_IDS);

// "a,b,c" from the query string. Anything malformed is refused by the schema.
export const parseFaceIds = (raw: string | null) => faceStatusInput.parse((raw ?? "").split(",").filter(Boolean));

export async function faceStatus(actor: Actor, faceIds: string[]) {
  requireAdmin(actor);
  const ids = faceStatusInput.parse(faceIds);
  return (await getDb()).query<{ id: string; status: string | null; worker_id: string | null }>(
    `SELECT f.id, a.status, a.worker_id
     FROM billboard_faces f
     LEFT JOIN assignments a ON a.face_id = f.id AND a.organization_id = f.organization_id
       AND a.status IN ('assigned','server_received','pending_review','resurvey_requested','ambiguous')
     WHERE f.organization_id = $1 AND f.id = ANY($2::text[])`,
    [actor.organizationId, ids],
  );
}
