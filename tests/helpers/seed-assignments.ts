import type { Database } from "../../apps/web/src/server/db";

// Bulk seed for list/pagination tests and the assignment-list benchmark. One SQL statement per table,
// so thousands of visits are created in seconds on local PGlite. All rows are created in one statement,
// so every assignment in a call shares the same created_at: due dates repeat too, which exercises ties.
export const SEED_CITIES = ["Baghdad", "Basra", "Erbil", "Mosul", "Najaf", "Karbala", "Kirkuk", "Sulaymaniyah", "Duhok", "Ramadi", "Hilla", "Nasiriyah", "Amarah", "Kut", "Samawah", "Diwaniyah", "Baqubah", "Tikrit"];
// Status mix per 20 rows: 12 assigned, 2 resurvey_requested, 2 pending_review, 3 approved, 1 rejected.
const STATUS = `CASE WHEN i%20<12 THEN 'assigned' WHEN i%20<14 THEN 'resurvey_requested' WHEN i%20<16 THEN 'pending_review' WHEN i%20<19 THEN 'approved' ELSE 'rejected' END`;

export async function seedOrganization(db: Database, org: string, adminId: string, workerIds: string[]) {
  await db.query("INSERT INTO organizations(id,name) VALUES($1::text,$1::text) ON CONFLICT DO NOTHING", [org]);
  for (const [id, role] of [[adminId, "admin"], ...workerIds.map((w) => [w, "worker"])]) {
    await db.query('INSERT INTO "user"(id,name,email) VALUES($1::text,$2,$3::text)', [id, "Name " + id, id + "@seed.invalid"]);
    await db.query("INSERT INTO organization_members(organization_id,user_id,role) VALUES($1::text,$2,$3::text)", [org, id, role]);
    if (role === "worker") await db.query("INSERT INTO worker_profiles(user_id,organization_id,active) VALUES($1::text,$2,true)", [id, org]);
  }
}

export async function seedAssignments(
  db: Database,
  options: { org: string; adminId: string; workerIds: string[]; count: number; prefix: string; withReviews?: boolean },
) {
  const { org, adminId, workerIds, count, prefix } = options;
  const cities = `(ARRAY[${SEED_CITIES.map((c) => `'${c}'`).join(",")}])[1+(i%${SEED_CITIES.length})]`;
  const workers = `($5::text[])[1+(i%array_length($5::text[],1))]`;
  // Deterministic, valid version-4 UUIDs (the services validate ids as UUIDs).
  const id = (kind: string) => `overlay(overlay(md5('${prefix}-${kind}-'||i) placing '4' from 13) placing '8' from 17)::uuid::text`;
  const series = `FROM generate_series(1,$2::int) i`;
  const params = [org, count, adminId, prefix, workerIds];
  // Every placeholder is referenced in every statement so the parameter list can be shared.
  const touch = `AND $1::text IS NOT NULL AND $3::text IS NOT NULL AND $4::text IS NOT NULL AND $5::text[] IS NOT NULL`;
  await db.query(`INSERT INTO billboard_structures(id,organization_id,code,city,zone) SELECT ${id("s")},$1::text,upper($4::text)||'-S-'||lpad(i::text,6,'0'),${cities},'Zone '||(i%7) ${series} WHERE true ${touch}`, params);
  await db.query(
    `INSERT INTO billboard_faces(id,organization_id,structure_id,code,orientation,description,is_test) SELECT ${id("f")},$1::text,${id("s")},upper($4::text)||'-F-'||lpad(i::text,6,'0'),'N','Billboard on main road number '||i||' near the market',(i%10=0) ${series} WHERE true ${touch}`,
    params,
  );
  await db.query(
    `INSERT INTO source_coordinates(id,face_id,latitude,longitude,uncertainty_m,source_name,imported_by) SELECT ${id("c")},${id("f")},33+(i%100)/100.0,44+(i%100)/100.0,10,'seed.csv',$3::text ${series} WHERE true ${touch}`,
    params,
  );
  await db.query(
    `INSERT INTO face_dimensions(id,organization_id,face_id,width_m,height_m,status,recorded_by) SELECT ${id("d")},$1::text,${id("f")},12,4,'unverified',$3::text ${series} WHERE i%2=0 ${touch}`,
    params,
  );
  await db.query(
    `INSERT INTO face_name_translations(face_id,organization_id,source_text,name_ar,model) SELECT ${id("f")},$1::text,'Billboard on main road number '||i||' near the market','لوحة على الطريق الرئيسي رقم '||i,'seed' ${series} WHERE i%2=1 ${touch}`,
    params,
  );
  await db.query(
    `INSERT INTO assignments(id,organization_id,face_id,worker_id,assigned_by,due_date,status) SELECT ${id("a")},$1::text,${id("f")},${workers},$3::text,DATE '2026-12-01'+(i%45),${STATUS} ${series} WHERE true ${touch}`,
    params,
  );
  await db.query(
    `INSERT INTO face_addresses(id,organization_id,face_id,assignment_id,address,recorded_by) SELECT ${id("w")},$1::text,${id("f")},${id("a")},'Street '||i||', district '||(i%9),${workers} ${series} WHERE i%10=3 ${touch}`,
    params,
  );
  if (options.withReviews) {
    // Submitted visits carry an inspection, a review case and (for decided ones) a decision with a reason.
    const submitted = `i%20>=14 AND i%20<>18`;
    await db.query(
      `INSERT INTO inspections(id,organization_id,assignment_id,face_id,worker_id,operation_id,payload_hash,metadata,status,received_at) SELECT ${id("i")},$1::text,${id("a")},${id("f")},${workers},${id("o")},repeat('a',64),'{}'::jsonb,'server_received',now() ${series} WHERE ${submitted} ${touch}`,
      params,
    );
    await db.query(
      `INSERT INTO review_cases(inspection_id,organization_id,state) SELECT ${id("i")},$1::text,CASE WHEN i%20<16 THEN 'pending' WHEN i%20<19 THEN 'approved' ELSE 'rejected' END ${series} WHERE ${submitted} ${touch}`,
      params,
    );
    await db.query(
      `INSERT INTO review_decisions(id,inspection_id,organization_id,actor_id,operation_id,payload_hash,version,epoch,action,reason,assessment_hash,result) SELECT ${id("r")},${id("i")},$1::text,$3::text,${id("ro")},repeat('b',64),1,1,CASE WHEN i%20<19 THEN 'approve' ELSE 'reject' END,'Checked against reference photos',repeat('c',64),'{}'::jsonb ${series} WHERE ${submitted} AND i%20>=16 ${touch}`,
      params,
    );
  }
}
