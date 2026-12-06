import { z } from "zod";
import { currentActor, signInRequired } from "@/server/access";
import { MfaError, mfaErrorBody, purposeForMethod, requireAccess } from "@/server/mfa-gate";
import { createWorker } from "@/server/worker-management";
import { getDb } from "@/server/db";
import { ConfigurationError } from "@/server/env";
import {
  ApiError,
  inventory,
  assignments,
  workers,
  previewImport,
  importCsv,
  assignmentInput,
  assign,
  reassignmentInput,
  reassign,
  cityMoveInput,
  moveCity,
  overview,
  auditLog,
  requireAdmin,
} from "@/server/service";
import { csvCell } from "@ibvs/domain";
import { assignImportedLocations, correctImportedCity, importLocations, isoCalendarDate, pendingFieldCaptures, promoteFieldCapture, renameCity } from "@/server/location-import";
export const dynamic = "force-dynamic";
// Imports, exports and site-name translation each take longer than the platform's short default.
export const maxDuration = 60;
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
async function handle(request: Request) {
  const requestId = crypto.randomUUID();
  const route = new URL(request.url).pathname.replace("/api/", "");
  try {
    if (route === "health") {
      // Public: minimal answer only. Migration and database details need administrator access.
      try {
        const { publicHealth, migrationStatus } = await import("@/server/migration-status");
        const result = publicHealth(await migrationStatus(await getDb()));
        return json(result.body, result.httpStatus);
      } catch {
        return json({ status: "unavailable" }, 503);
      }
    }
    const actor = await currentActor();
    // Second-factor gate for every protected route. Enrollment status is the only thing returned on /me.
    requireAccess(actor, route === "me" ? "setup" : purposeForMethod(request.method));
    if (route === "workers" && request.method === "POST") {
      if (!signInRequired())
        throw new ApiError(403, "Enable sign-in before creating worker accounts");
      requireAdmin(actor);
    }
    if (request.method === "GET") {
      if (route === "admin/health") {
        requireAdmin(actor);
        const { migrationStatus } = await import("@/server/migration-status");
        const { evidenceHealth } = await import("@/server/evidence-store");
        const db = await getDb();
        return json({
          ...(await migrationStatus(db)),
          database: process.env.DATABASE_URL ? "postgresql" : "local",
          // Where photos are stored and whether that store will accept them.
          evidence: await evidenceHealth(db),
        });
      }
      if (route === "me") return json({ id: actor.id, organizationId: actor.organizationId, role: actor.role, name: actor.name, email: actor.email, mfa: { enrolled: actor.secondFactor && "enrolled" in actor.secondFactor ? actor.secondFactor.enrolled : null } });
      if (route === "locations/captures") return json(await pendingFieldCaptures(actor));
      if (route === "site-names") {
        const { translationStatus } = await import("@/server/site-names");
        return json(await translationStatus(actor));
      }
      if (route === "overview") return json(await overview(actor));
      if (route === "inventory") return json(await inventory(actor));
      // Assignment status of up to 200 faces by id, for reconciling a bulk assignment (administrator only).
      if (route === "faces/status") {
        const { faceStatus, parseFaceIds } = await import("@/server/face-status");
        return json(await faceStatus(actor, parseFaceIds(new URL(request.url).searchParams.get("ids"))));
      }
      if (route === "workers") return json(await workers(actor));
      if (route === "audit") return json(await auditLog(actor));
      if (route === "assignments") {
        // paged=true: administrator list, one page at a time ({ items, nextCursor, limit, total }).
        // Without it the plain array stays, for the field app and offline sync.
        const params = new URL(request.url).searchParams;
        if (params.get("paged") === "true") {
          const { assignmentPage } = await import("@/server/assignment-list");
          return json(await assignmentPage(actor, params));
        }
        return json(await assignments(actor));
      }
      if (route === "assignments/summary") {
        const { assignmentSummary } = await import("@/server/assignment-list");
        return json(await assignmentSummary(actor));
      }
      if (route === "assignments/open-ids") {
        const { openAssignmentIds } = await import("@/server/assignment-list");
        return json(await openAssignmentIds(actor, new URL(request.url).searchParams.get("city")));
      }
      if (route.startsWith("assignments/")) {
        const [task] = await assignments(actor, route.split("/")[1]);
        if (!task) throw new ApiError(404, "Assignment not found");
        return json(task);
      }
      if (route === "export") {
        requireAdmin(actor);
        const tasks = await assignments(actor);
        const rows = [
          ["face_code", "city", "worker", "due_date", "status"],
          ...tasks.map((t) => [
            t.code,
            t.city,
            t.worker_name,
            t.due_date,
            t.status,
          ]),
        ];
        return new Response(
          "\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n"),
          {
            headers: {
              "Content-Type": "text/csv; charset=utf-8",
              "Content-Disposition":
                'attachment; filename="ibvs-assignments.csv"',
              "Cache-Control": "no-store",
            },
          },
        );
      }
    }
    if (request.method === "POST") {
      if (
        request.headers.get("origin") !==
        (process.env.BETTER_AUTH_URL || "http://localhost:3000")
      )
        throw new ApiError(403, "Same-origin request required");
      if (!request.headers.get("content-type")?.startsWith("application/json"))
        throw new ApiError(415, "JSON required");
      if (Number(request.headers.get("content-length") || 0) > 1048576)
        throw new ApiError(413, "Request too large");
      const reader = request.body?.getReader();
      let length = 0;
      const chunks: Uint8Array[] = [];
      if (reader)
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > 1048576) {
            await reader.cancel();
            throw new ApiError(413, "Request too large");
          }
          chunks.push(value);
        }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        throw new ApiError(400, "Malformed JSON");
      }
      if (route === "inventory/preview" || route === "inventory/import") {
        const input = z
          .object({
            csv: z.string().min(1).max(1000000),
            sourceName: z
              .string()
              .trim()
              .min(1)
              .max(120)
              .default("inventory.csv"),
          })
          .parse(body);
        return json(
          route.endsWith("preview")
            ? await previewImport(actor, input.csv)
            : await importCsv(actor, input.csv, input.sourceName),
        );
      }
      // Location import: dry run unless apply is true. Administrator only (checked in the service).
      if (route === "locations/import") {
        const input = z.object({ csv: z.string().min(1).max(1000000), apply: z.boolean().default(false) }).parse(body);
        return json(await importLocations(actor, input.csv, { apply: input.apply }));
      }
      if (route === "locations/import/assign") {
        const input = z
          .object({ workerId: z.string().min(1).max(100), expectedEmail: z.string().trim().email().max(254), dueDate: isoCalendarDate, apply: z.boolean().default(false) })
          .parse(body);
        return json(await assignImportedLocations(actor, input));
      }
      // Supervisor verification of a field-captured position. Never automatic.
      if (route === "locations/gps/verify")
        return json(await promoteFieldCapture(actor, z.object({ captureId: z.string().min(1).max(100), reason: z.string() }).parse(body)));
      if (route === "locations/city")
        return json(await correctImportedCity(actor, z.object({ faceId: z.string().uuid(), city: z.string(), reason: z.string() }).parse(body)));
      if (route === "assignments")
        return json(await assign(actor, assignmentInput.parse(body)), 201);
      if (route === "locations/rename-city")
        return json(
          await renameCity(
            actor,
            z.object({ from: z.string(), to: z.string(), reason: z.string() }).parse(body),
          ),
        );
      if (route === "assignments/reassign")
        return json(await reassign(actor, reassignmentInput.parse(body)));
      if (route === "assignments/move-city")
        return json(await moveCity(actor, cityMoveInput.parse(body)));
      // Arabic site names: translates one batch of untranslated names. Administrator only (checked in the service).
      if (route === "site-names") {
        const { translateSiteNames } = await import("@/server/site-names");
        // An optional city is translated before the rest, so a chosen city finishes first.
        const input = z.object({ city: z.string().max(120).optional() }).parse(body);
        return json(await translateSiteNames(actor, input.city));
      }
      if (route === "workers")
        return json(await createWorker(actor, body), 201);
    }
    throw new ApiError(404, "Endpoint not found");
  } catch (error) {
    if (error instanceof ConfigurationError) {
      console.error(
        JSON.stringify({
          requestId,
          category: "configuration_error",
          settings: error.fields,
        }),
      );
      // Public health exposes no setting names. Operators see them in server logs.
      if (route === "health") {
        console.error(JSON.stringify({ category: "configuration_error", requestId, settings: error.fields }));
        return json({ status: "unavailable" }, 503);
      }
      return json(
        {
          error: "Server configuration is incomplete.",
          code: "CONFIGURATION_ERROR",
          requestId,
        },
        503,
      );
    }
    // action tells the client it can re-verify with POST /api/security/step-up instead of signing out.
    if (error instanceof MfaError) return json(mfaErrorBody(error, requestId), error.status);
    if (error instanceof ApiError)
      return json({ error: error.message, requestId }, error.status);
    if (error instanceof z.ZodError)
      return json(
        { error: "Invalid request", issues: error.issues, requestId },
        422,
      );
    // Operators need the cause to fix it. Only the error class, database error code and a short message are logged, never values.
    const failure = error as { name?: unknown; code?: unknown; message?: unknown };
    console.error(
      JSON.stringify({
        requestId,
        category: "request_failed",
        route,
        errorName: typeof failure?.name === "string" ? failure.name : "unknown",
        errorCode: typeof failure?.code === "string" && /^[A-Z0-9]{2,10}$/.test(failure.code) ? failure.code : undefined,
        message: typeof failure?.message === "string" ? failure.message.slice(0, 300) : undefined,
      }),
    );
    return json(
      {
        error:
          "Service unavailable. Check server configuration and migrations.",
        ...(route === "health"
          ? {
              code:
                typeof (error as { code?: unknown })?.code === "string" &&
                /^[A-Z0-9_]{2,40}$/.test((error as { code: string }).code)
                  ? (error as { code: string }).code
                  : "SERVICE_UNAVAILABLE",
            }
          : {}),
        requestId,
      },
      503,
    );
  }
}
export const GET = handle;
export const POST = handle;
