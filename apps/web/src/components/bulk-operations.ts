// The workspace's bulk and single-step administrator changes, described for the resumable runner in
// bulk-runner.ts: how to send a batch, and how to read the server state back when an outcome is unknown.
// Each send is one server transaction (assign, move-city, rename-city, reassign all are).

import { postForOutcome, type Reconciliation, type SendOutcome } from "./bulk-runner";

type Fetch = typeof fetch;

// Active assignment statuses, as the server's inventory query reports them.
const ACTIVE = new Set(["assigned", "server_received", "pending_review", "resurvey_requested", "ambiguous"]);

type InventoryFace = { id: string; city: string; status: string | null; worker_id: string | null };
type AssignmentRow = { assignment_id: string; worker_id: string; status: string };

async function getJson<T>(url: string, fetchImpl: Fetch): Promise<T> {
  const response = await fetchImpl(url, { cache: "no-store", credentials: "same-origin" });
  if (!response.ok) throw new Error(`Could not check progress (${response.status})`);
  return (await response.json()) as T;
}

export type AssignParams = { workerId: string; dueDate: string };
export type AssignResult = { assigned: number };

// Assigning sites (faces) to a worker. Batches of 200, as the workspace sends today.
export const ASSIGN_BATCH_SIZE = 200;
export function assignOperation(fetchImpl: Fetch = fetch) {
  return {
    kind: "assign",
    batchSize: ASSIGN_BATCH_SIZE,
    send: (faceIds: string[], params: AssignParams): Promise<SendOutcome<AssignResult>> =>
      postForOutcome<AssignResult>("/api/assignments", { faceIds, workerId: params.workerId, dueDate: params.dueDate }, fetchImpl),
    // A face that now has an active assignment for this worker is done. One with an active assignment for
    // someone else, or that no longer exists, cannot be assigned and is reported. The rest are still pending.
    reconcile: async (faceIds: string[], params: AssignParams): Promise<Reconciliation> => {
      const faces = new Map((await getJson<InventoryFace[]>("/api/inventory", fetchImpl)).map((f) => [f.id, f]));
      const result: Reconciliation = { applied: [], pending: [], conflicts: [] };
      for (const id of faceIds) {
        const face = faces.get(id);
        if (!face) result.conflicts.push({ item: id, reason: "not_found" });
        else if (!face.status || !ACTIVE.has(face.status)) result.pending.push(id);
        else if (face.worker_id === params.workerId) result.applied.push(id);
        else result.conflicts.push({ item: id, reason: "assigned_to_other_worker" });
      }
      return result;
    },
  };
}

export type MoveCityParams = { workerId: string };
export type MoveCityResult = { moved: number; kept: { assignmentId: string; reason: string }[] };

// Moving a city's open visits to one worker. The server judges each visit itself and reports a visit already
// with that worker as kept ("already_there") instead of failing, so resending a batch is safe and nothing is
// moved twice. Reconciling therefore just sends again.
export const MOVE_CITY_BATCH_SIZE = 200;
export function moveCityOperation(fetchImpl: Fetch = fetch) {
  return {
    kind: "move-city",
    batchSize: MOVE_CITY_BATCH_SIZE,
    send: (assignmentIds: string[], params: MoveCityParams): Promise<SendOutcome<MoveCityResult>> =>
      postForOutcome<MoveCityResult>("/api/assignments/move-city", { assignmentIds, workerId: params.workerId }, fetchImpl),
    reconcile: async (assignmentIds: string[]): Promise<Reconciliation> => ({ applied: [], pending: [...assignmentIds], conflicts: [] }),
  };
}

// Totals for the move-city summary. A visit reported "already_there" on a resend was moved by an earlier send.
export function moveCityTotals(results: MoveCityResult[]) {
  let moved = 0;
  let kept = 0;
  for (const r of results) {
    const already = r.kept.filter((k) => k.reason === "already_there").length;
    moved += r.moved + already;
    kept += r.kept.length - already;
  }
  return { moved, kept };
}

export type RenameCityParams = { from: string; to: string; reason: string };
export type RenameCityResult = { from: string; to: string; structures: number; sites: number };

// Renaming a city: one request, one item (the old name).
export function renameCityOperation(fetchImpl: Fetch = fetch) {
  return {
    kind: "rename-city",
    batchSize: 1,
    send: (_items: string[], params: RenameCityParams): Promise<SendOutcome<RenameCityResult>> =>
      postForOutcome<RenameCityResult>("/api/locations/rename-city", params, fetchImpl),
    // Done when no site carries the old name and some carry the new one.
    reconcile: async (items: string[], params: RenameCityParams): Promise<Reconciliation> => {
      const faces = await getJson<InventoryFace[]>("/api/inventory", fetchImpl);
      const item = items[0];
      if (faces.some((f) => f.city === params.from)) return { applied: [], pending: [item], conflicts: [] };
      if (faces.some((f) => f.city === params.to)) return { applied: [item], pending: [], conflicts: [] };
      return { applied: [], pending: [], conflicts: [{ item, reason: "city_not_found" }] };
    },
  };
}

export type ReassignParams = { workerId: string };
export type ReassignResult = { assignmentId: string; workerId: string; version: number };

// Moving one visit to another worker: one request, one item (the assignment id).
export function reassignOperation(fetchImpl: Fetch = fetch) {
  return {
    kind: "reassign",
    batchSize: 1,
    send: (items: string[], params: ReassignParams): Promise<SendOutcome<ReassignResult>> =>
      postForOutcome<ReassignResult>("/api/assignments/reassign", { assignmentId: items[0], workerId: params.workerId }, fetchImpl),
    reconcile: async (items: string[], params: ReassignParams): Promise<Reconciliation> => {
      const item = items[0];
      let task: AssignmentRow;
      try {
        task = await getJson<AssignmentRow>(`/api/assignments/${encodeURIComponent(item)}`, fetchImpl);
      } catch (error) {
        if (error instanceof Error && /\(404\)/.test(error.message))
          return { applied: [], pending: [], conflicts: [{ item, reason: "not_found" }] };
        throw error;
      }
      if (task.worker_id === params.workerId) return { applied: [item], pending: [], conflicts: [] };
      if (!["assigned", "resurvey_requested"].includes(task.status))
        return { applied: [], pending: [], conflicts: [{ item, reason: "submitted" }] };
      return { applied: [], pending: [item], conflicts: [] };
    },
  };
}
