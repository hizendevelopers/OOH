// Resumable bulk operations for the administrator workspace (IBVS-007).
//
// A long operation (assigning a whole city, moving a city's visits) is split into batches sent one at a time.
// Progress is saved in browser storage before and after every batch, so the run survives the step-up prompt,
// a page reload, and a sign-in in the same tab. It resumes from the first unfinished batch.
//
// Each batch is one server transaction (all or nothing), so the runner always knows what a response means:
//   2xx                       the batch was applied.
//   403 mfa_step_up_required  nothing was applied: pause, ask for an authenticator code, resend the same batch.
//   any other 4xx             nothing was applied: a definite refusal (a 409 is reconciled first, see below).
//   network error, 5xx, 408   unknown: the batch may or may not have been applied.
// A batch is never resent blindly after an unknown outcome. It is saved as "sending" before it goes out, and is
// reconciled first: the caller's reconcile() reads the current server state and says which items are already
// applied, which are still pending, and which can no longer be applied (conflicts). Only pending items are sent.
// Nothing is skipped silently: conflicts and refusals are listed in the final summary.

export type SendOutcome<R> =
  | { kind: "ok"; result: R }
  | { kind: "step_up" }
  | { kind: "rejected"; status: number; message: string }
  | { kind: "unknown"; message: string };

export type Conflict = { item: string; reason: string };
export type Reconciliation = { applied: string[]; pending: string[]; conflicts: Conflict[] };

export type BatchStatus = "pending" | "sending" | "done" | "failed";

export type BulkState<P = unknown, R = unknown> = {
  version: 1;
  id: string;
  kind: string;
  // Never resumed for a different signed-in user.
  userId: string;
  createdAt: number;
  updatedAt: number;
  params: P;
  // The items of each batch as first planned, and the items of each batch still to send.
  batches: string[][];
  pendingItems: string[][];
  status: BatchStatus[];
  results: (R | null)[];
  // Items found already applied while reconciling (for example after a lost response).
  alreadyApplied: string[][];
  conflicts: Conflict[][];
  failures: ({ status?: number; message: string } | null)[];
  // Batches that were reconciled after an unknown outcome, so their result may describe a resend of work an
  // earlier, unanswered send already did. Optional: operations saved before this field existed read as false.
  reconciled?: boolean[];
};

export type BulkStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

export type BulkProgress = {
  phase: "sending" | "reconciling" | "waiting_for_step_up";
  batchIndex: number;
  batchCount: number;
  // Items applied by this operation so far, including ones found already applied.
  completedItems: number;
  totalItems: number;
};

export type BulkSummary<R = unknown> = {
  id: string;
  kind: string;
  // completed: every batch finished (there may still be conflicts to show).
  // paused: the administrator cancelled the authenticator prompt. Resumable.
  // stopped: the server refused a batch. Resumable after the cause is fixed.
  // interrupted: an outcome is still unknown (connection lost). Resumable: it is reconciled first.
  status: "completed" | "paused" | "stopped" | "interrupted";
  totalItems: number;
  appliedItems: number;
  alreadyAppliedItems: number;
  conflicts: Conflict[];
  failure: { batchIndex: number; status?: number; message: string } | null;
  results: R[];
  // For each entry of results: true if that batch was reconciled after an unknown outcome and then resent.
  resultsReconciled: boolean[];
  // Batches not finished, for the summary text.
  remainingBatches: number;
};

export type BulkRunnerOptions<P, R> = {
  storage: BulkStorage;
  send: (items: string[], params: P) => Promise<SendOutcome<R>>;
  // Reads the server state for these items. May throw (for example offline): the batch then stays unknown.
  reconcile: (items: string[], params: P) => Promise<Reconciliation>;
  // Shows the authenticator prompt. Resolves true once the server accepted a code, false if cancelled.
  onStepUpRequired: () => Promise<boolean>;
  onProgress?: (progress: BulkProgress) => void;
  signal?: AbortSignal;
  // How many times in a row one batch may ask for a step-up before the run pauses. Default 3.
  maxStepUpsPerBatch?: number;
  // How many times one batch may be reconciled and resent after unknown outcomes or conflicts. Default 3.
  maxReconcilesPerBatch?: number;
};

export const BULK_STORAGE_PREFIX = "ibvs-bulk-op:";
// A saved operation older than a session's lifetime is not offered for resuming.
export const BULK_MAX_AGE_MS = 12 * 60 * 60 * 1000;

const keyFor = (id: string) => BULK_STORAGE_PREFIX + id;

function newId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function chunk(items: readonly string[], size: number): string[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error("Batch size must be a positive whole number");
  const out: string[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

// Plans and saves a new operation. Nothing is sent until runBulkOperation is called.
export function createBulkOperation<P>(
  storage: BulkStorage,
  input: { kind: string; userId: string; params: P; items: readonly string[]; batchSize: number; id?: string },
): BulkState<P> {
  if (!input.items.length) throw new Error("Nothing to send");
  if (new Set(input.items).size !== input.items.length) throw new Error("Duplicate items in a bulk operation");
  const batches = chunk(input.items, input.batchSize);
  const now = Date.now();
  const state: BulkState<P> = {
    version: 1,
    id: input.id ?? newId(),
    kind: input.kind,
    userId: input.userId,
    createdAt: now,
    updatedAt: now,
    params: input.params,
    batches,
    pendingItems: batches.map((batch) => [...batch]),
    status: batches.map(() => "pending"),
    results: batches.map(() => null),
    alreadyApplied: batches.map(() => []),
    conflicts: batches.map(() => []),
    failures: batches.map(() => null),
    reconciled: batches.map(() => false),
  };
  save(storage, state);
  return state;
}

function save(storage: BulkStorage, state: BulkState<unknown, unknown>) {
  state.updatedAt = Date.now();
  // If storage is full or unavailable the run still works; only resuming after a reload is lost.
  try {
    storage.setItem(keyFor(state.id), JSON.stringify(state));
  } catch {
    /* ignored on purpose */
  }
}

function isState(value: unknown): value is BulkState {
  const s = value as BulkState;
  if (!s || s.version !== 1 || typeof s.id !== "string" || typeof s.kind !== "string" || typeof s.userId !== "string")
    return false;
  const n = Array.isArray(s.batches) ? s.batches.length : -1;
  return (
    n > 0 &&
    [s.pendingItems, s.status, s.results, s.alreadyApplied, s.conflicts, s.failures].every((list) => Array.isArray(list) && list.length === n) &&
    (s.reconciled === undefined || (Array.isArray(s.reconciled) && s.reconciled.length === n))
  );
}

export function loadBulkOperation<P = unknown, R = unknown>(storage: BulkStorage, id: string): BulkState<P, R> | null {
  try {
    const raw = storage.getItem(keyFor(id));
    const value: unknown = raw ? JSON.parse(raw) : null;
    return isState(value) ? (value as BulkState<P, R>) : null;
  } catch {
    return null;
  }
}

export function discardBulkOperation(storage: BulkStorage, id: string) {
  try {
    storage.removeItem(keyFor(id));
  } catch {
    /* ignored on purpose */
  }
}

// Unfinished operations of this user, newest first. Stale or unreadable entries are removed.
export function listUnfinishedOperations(storage: BulkStorage, userId: string, kind?: string, now = Date.now()): BulkState[] {
  const found: BulkState[] = [];
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(BULK_STORAGE_PREFIX)) keys.push(key);
  }
  for (const key of keys) {
    const state = loadBulkOperation(storage, key.slice(BULK_STORAGE_PREFIX.length));
    if (!state || now - state.createdAt > BULK_MAX_AGE_MS) {
      discardBulkOperation(storage, key.slice(BULK_STORAGE_PREFIX.length));
      continue;
    }
    if (state.userId !== userId || (kind && state.kind !== kind)) continue;
    if (state.status.every((s) => s === "done")) continue;
    found.push(state);
  }
  return found.sort((a, b) => b.createdAt - a.createdAt);
}

export function summarize<R>(state: BulkState<unknown, R>, status: BulkSummary<R>["status"]): BulkSummary<R> {
  const failedAt = state.failures.findIndex((f) => f !== null);
  const totalItems = state.batches.reduce((n, b) => n + b.length, 0);
  const alreadyAppliedItems = state.alreadyApplied.reduce((n, b) => n + b.length, 0);
  const sentItems = state.status.reduce((n, s, i) => (s === "done" ? n + state.pendingItems[i].length : n), 0);
  return {
    id: state.id,
    kind: state.kind,
    status,
    totalItems,
    appliedItems: sentItems,
    alreadyAppliedItems,
    conflicts: state.conflicts.flat(),
    failure: failedAt >= 0 ? { batchIndex: failedAt, ...state.failures[failedAt]! } : null,
    results: state.results.filter((r, i): r is R => state.status[i] === "done" && r !== null),
    resultsReconciled: state.results.flatMap((r, i) => (state.status[i] === "done" && r !== null ? [state.reconciled?.[i] === true] : [])),
    remainingBatches: state.status.filter((s) => s !== "done").length,
  };
}

// One run at a time per operation in this page (double clicks, re-renders).
const running = new Set<string>();

export function isBulkOperationRunning(id: string) {
  return running.has(id);
}

// Runs (or resumes) a saved operation until it completes, pauses or stops. Resolves with a summary; it does not
// throw for server refusals or lost connections. The saved state is removed only when every batch is done.
export async function runBulkOperation<P, R>(state: BulkState<P, R>, options: BulkRunnerOptions<P, R>): Promise<BulkSummary<R>> {
  if (running.has(state.id)) throw new Error("This operation is already running");
  running.add(state.id);
  try {
    const summary = await drive(state, options);
    if (summary.status === "completed") discardBulkOperation(options.storage, state.id);
    return summary;
  } finally {
    running.delete(state.id);
  }
}

async function drive<P, R>(state: BulkState<P, R>, options: BulkRunnerOptions<P, R>): Promise<BulkSummary<R>> {
  const { storage, send, reconcile, onStepUpRequired, onProgress, signal } = options;
  const maxStepUps = options.maxStepUpsPerBatch ?? 3;
  const maxReconciles = options.maxReconcilesPerBatch ?? 3;
  const totalItems = state.batches.reduce((n, b) => n + b.length, 0);
  const completed = () =>
    state.status.reduce((n, s, i) => (s === "done" ? n + state.pendingItems[i].length : n), 0) +
    state.alreadyApplied.reduce((n, b) => n + b.length, 0);
  const progress = (phase: BulkProgress["phase"], batchIndex: number) =>
    onProgress?.({ phase, batchIndex, batchCount: state.batches.length, completedItems: completed(), totalItems });

  for (let i = 0; i < state.batches.length; i++) {
    if (state.status[i] === "done") continue;
    // A batch refused in an earlier run is tried again now that the administrator chose to resume.
    if (state.status[i] === "failed") {
      state.status[i] = "pending";
      state.failures[i] = null;
      save(storage, state);
    }
    let stepUps = 0;
    let reconciles = 0;
    let reconciledAfterConflict = false;
    for (;;) {
      if (signal?.aborted) return summarize(state, state.status[i] === "sending" ? "interrupted" : "paused");
      if (state.status[i] === "sending") {
        // The previous send of this batch has no known outcome. Find out before sending anything.
        if (reconciles >= maxReconciles) return summarize(state, "interrupted");
        reconciles++;
        progress("reconciling", i);
        let found: Reconciliation;
        try {
          found = await reconcile(state.pendingItems[i], state.params);
        } catch {
          return summarize(state, "interrupted");
        }
        if (!applyReconciliation(state, i, found)) return summarize(state, "interrupted");
        state.reconciled = state.reconciled ?? state.batches.map(() => false);
        state.reconciled[i] = true;
        state.status[i] = state.pendingItems[i].length ? "pending" : "done";
        save(storage, state);
        if (state.status[i] === "done") break;
      }
      // Saved as "sending" before it leaves, so a reload while it is in flight reconciles instead of resending.
      state.status[i] = "sending";
      save(storage, state);
      progress("sending", i);
      let outcome: SendOutcome<R>;
      try {
        outcome = await send(state.pendingItems[i], state.params);
      } catch (error) {
        outcome = { kind: "unknown", message: error instanceof Error ? error.message : "Request failed" };
      }
      if (outcome.kind === "ok") {
        state.status[i] = "done";
        state.results[i] = outcome.result ?? null;
        save(storage, state);
        break;
      }
      if (outcome.kind === "unknown") continue; // status stays "sending": reconciled at the top of the loop.
      // The server answered with a refusal, so this send applied nothing.
      state.status[i] = "pending";
      save(storage, state);
      if (outcome.kind === "step_up") {
        if (stepUps >= maxStepUps) return summarize(state, "paused");
        stepUps++;
        progress("waiting_for_step_up", i);
        let verified = false;
        try {
          verified = await onStepUpRequired();
        } catch {
          verified = false;
        }
        if (!verified) return summarize(state, "paused");
        continue;
      }
      // A conflict usually means some items are already applied (by a send whose answer was lost, or by someone
      // else). Reconcile once, then send only what is still pending.
      if (outcome.status === 409 && !reconciledAfterConflict && reconciles < maxReconciles) {
        reconciledAfterConflict = true;
        reconciles++;
        progress("reconciling", i);
        let found: Reconciliation;
        try {
          found = await reconcile(state.pendingItems[i], state.params);
        } catch {
          return fail(state, storage, i, outcome);
        }
        if (!applyReconciliation(state, i, found)) return fail(state, storage, i, outcome);
        if (!state.pendingItems[i].length) {
          state.status[i] = "done";
          save(storage, state);
          break;
        }
        save(storage, state);
        continue;
      }
      return fail(state, storage, i, outcome);
    }
  }
  return summarize(state, "completed");
}

function fail<P, R>(state: BulkState<P, R>, storage: BulkStorage, i: number, outcome: { status: number; message: string }) {
  state.status[i] = "failed";
  state.failures[i] = { status: outcome.status, message: outcome.message };
  save(storage, state);
  return summarize(state, "stopped");
}

// Accepts a reconciliation only if it accounts for exactly the items asked about, each once. Anything else is
// treated as unknown, so a faulty reconcile can never cause an item to be dropped or sent twice.
function applyReconciliation(state: BulkState<unknown, unknown>, i: number, found: Reconciliation) {
  const asked = state.pendingItems[i];
  const answered = [...found.applied, ...found.pending, ...found.conflicts.map((c) => c.item)];
  if (answered.length !== asked.length || new Set(answered).size !== answered.length) return false;
  const askedSet = new Set(asked);
  if (!answered.every((item) => askedSet.has(item))) return false;
  state.alreadyApplied[i] = [...state.alreadyApplied[i], ...found.applied];
  state.conflicts[i] = [...state.conflicts[i], ...found.conflicts];
  // Keep the planned order for what is left.
  const pending = new Set(found.pending);
  state.pendingItems[i] = asked.filter((item) => pending.has(item));
  return true;
}

// Turns a fetch response into a send outcome. Use only with endpoints that apply a request in one transaction,
// so any non-2xx answer from the application means nothing was applied.
export async function outcomeFromResponse<R>(response: Response): Promise<SendOutcome<R>> {
  const data = (await response.json().catch(() => null)) as (Record<string, unknown> & R) | null;
  if (response.ok) return { kind: "ok", result: data as R };
  const message = typeof data?.error === "string" ? data.error : `Request failed (${response.status})`;
  if (response.status === 403 && data?.action === "mfa_step_up_required") return { kind: "step_up" };
  // A gateway or server error may come after the work was committed.
  if (response.status >= 500 || response.status === 408) return { kind: "unknown", message };
  return { kind: "rejected", status: response.status, message };
}

// POSTs JSON to a same-origin API route and classifies the answer. A thrown fetch is an unknown outcome.
export async function postForOutcome<R>(url: string, body: unknown, fetchImpl: typeof fetch = fetch): Promise<SendOutcome<R>> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      credentials: "same-origin",
    });
  } catch (error) {
    return { kind: "unknown", message: error instanceof Error ? error.message : "Network error" };
  }
  return outcomeFromResponse<R>(response);
}
