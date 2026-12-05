-- Administrator visit list (IBVS-006): pages are read in the list's own order, so the first page and every
-- following page come straight from this index instead of sorting all of an organization's visits.
CREATE INDEX IF NOT EXISTS assignments_org_list ON assignments(organization_id, due_date, created_at DESC, id);
