"use client";
import { useEffect, useState, useCallback, useRef } from "react";
import Link from "next/link";
import {
  Compass,
  LayoutDashboard,
  PanelsTopLeft,
  ClipboardList,
  ScrollText,
  ChevronRight,
  ArrowUpRight,
  Plus,
  Search,
  ArrowDownToLine,
  Sun,
  Moon,
  Languages,
  LogOut,
  Menu,
  X,
  MapPin,
  Check,
  Users,
  ShieldCheck,
  Clock,
  TriangleAlert,
  Upload,
  LoaderCircle,
  Navigation,
  ArrowLeft,
  Radio,
  Camera,
} from "lucide-react";
import type { Actor, Preview } from "@ibvs/domain";
import { matchesFilter, localeDirection } from "@ibvs/domain";
import type { Face, Assignment } from "@/server/service";
import type { AssignmentPage, AssignmentSummary } from "@/server/assignment-list";
import { LocationEditor } from "./location-editor";
import { LocationMap } from "./location-map";
import { WorkerManagement } from "./worker-management";
import { CityInventory } from "./city-inventory";
import { Submissions } from "./submissions";
import { LocationFlags, cityCounts, needsLocationAttention } from "./city-tabs";
import { cityLine, cityName as cityLabel } from "@ibvs/domain";
import { localizeError } from "@/lib/server-messages";
import { useStepUpPrompt } from "./step-up-dialog";
import {
  createBulkOperation,
  discardBulkOperation,
  listUnfinishedOperations,
  loadBulkOperation,
  runBulkOperation,
  type BulkProgress,
  type BulkState,
  type BulkSummary,
} from "./bulk-runner";
import {
  assignOperation,
  moveCityOperation,
  moveCityTotals,
  type AssignParams,
  type MoveCityParams,
  type MoveCityResult,
} from "./bulk-operations";
type Tab = "overview" | "inventory" | "assignments" | "submissions" | "workers" | "audit";
type Summary = {
  faces: number;
  structures: number;
  workers: number;
  assigned: number;
  pending: number;
  verified: number;
  rejected: number;
  cities: { city: string; faces: number; assigned: number; submitted: number; pinned: number }[];
};
type Event = {
  id: string;
  action: string;
  entity_id: string;
  actor_name: string;
  created_at: string;
  detail: object;
};
const words = {
  en: {
    overview: "Overview",
    inventory: "Sites",
    assignments: "Visits",
    audit: "Activity",
    import: "Import inventory",
    total: "Billboard faces",
    structures: "Physical structures",
    assigned: "Assigned visits",
    verified: "Verified baselines",
    pending: "Pending review",
    coverage: "Network coverage",
    coverageSub: "Submitted visits by city.",
    activity: "Recent activity",
    activitySub: "Latest imports, assignments and accounts.",
    all: "All cities",
    search: "Search face ID, city or zone…",
    empty: "No records yet",
    emptySub: "Add a location or import your coordinate inventory to begin.",
    newAssignment: "Assign visits",
    worker: "Worker",
    due: "Due date",
    face: "Face ID",
    city: "City / zone",
    coordinates: "Registered coordinates",
    status: "Status",
    orientation: "Face",
    unassigned: "Unassigned",
    signout: "Sign out",
    offline:
      "You are offline. This operations view requires a connection. Use downloaded tasks in the field workspace for offline capture.",
    detail: "Assignment details",
    uncertainty: "Coordinate uncertainty",
    navigation: "Navigate to location",
    close: "Close",
    preview: "Validate & preview",
    commit: "Import valid rows",
    importIntro:
      "Original coordinates and face IDs are immutable after import.",
    selectWorker: "Select a worker",
    assign: "Create assignments",
    cancel: "Cancel",
    loading: "Loading workspace…",
    error: "Could not load records. Check your connection.",
    retry: "Try again",
    noActivity: "Activity appears here after an import or assignment.",
    export: "Export CSV",
    selected: "selected",
    demo: "DEMO WORKSPACE · illustrative coordinates, no verified evidence",
    noTasks: "No assignments yet",
    back: "Back to assignments",
  },
  ar: {
    overview: "نظرة عامة",
    inventory: "المواقع",
    assignments: "الزيارات",
    audit: "النشاط",
    import: "استيراد المخزون",
    total: "واجهات اللوحات",
    structures: "الهياكل",
    assigned: "زيارات مكلّفة",
    verified: "مراجع موثّقة",
    pending: "بانتظار المراجعة",
    coverage: "تغطية الشبكة",
    coverageSub: "الزيارات المرسلة حسب المدينة.",
    activity: "النشاط الأخير",
    activitySub: "آخر عمليات الاستيراد والتكليف والحسابات.",
    all: "كل المدن",
    search: "ابحث بالرمز أو المدينة أو المنطقة…",
    empty: "لا توجد سجلات بعد",
    emptySub: "أضف موقعاً أو استورد مخزون الإحداثيات للبدء.",
    newAssignment: "تكليف بزيارات",
    worker: "الموظف",
    due: "تاريخ الاستحقاق",
    face: "رمز الواجهة",
    city: "المدينة / المنطقة",
    coordinates: "الإحداثيات المسجلة",
    status: "الحالة",
    orientation: "الاتجاه",
    unassigned: "غير مكلّفة",
    signout: "تسجيل الخروج",
    offline:
      "أنت غير متصل. مساحة العمليات تتطلب الاتصال. استخدم المهام المحمّلة في مساحة العمل الميداني للالتقاط دون اتصال.",
    detail: "تفاصيل المهمة",
    uncertainty: "عدم دقة الإحداثيات",
    navigation: "الاتجاه إلى الموقع",
    close: "إغلاق",
    preview: "تحقق ومعاينة",
    commit: "استيراد الصفوف الصالحة",
    importIntro:
      "لا يمكن تغيير رموز الواجهات والإحداثيات الأصلية بعد الاستيراد.",
    selectWorker: "اختر موظفاً",
    assign: "إنشاء المهام",
    cancel: "إلغاء",
    loading: "جارٍ تحميل مساحة العمل…",
    error: "تعذر تحميل السجلات. تحقق من الاتصال.",
    retry: "حاول مجدداً",
    noActivity: "يظهر النشاط بعد الاستيراد أو التكليف.",
    export: "تصدير CSV",
    selected: "محددة",
    demo: "مساحة تجريبية · إحداثيات توضيحية دون أدلة موثّقة",
    noTasks: "لا توجد مهام بعد",
    back: "العودة للمهام",
  },
};
// Visits fetched per request on the administrator's visit list (the server allows up to 500).
const TASK_PAGE_SIZE = 100;
// Set by the workspace while it is mounted. When a change is refused only because the administrator's
// 15-minute second-factor window has passed, the server applied nothing, so after a successful step-up
// (a fresh authenticator code, no sign-out) the same request is sent once more.
let stepUpHandler: (() => Promise<boolean>) | null = null;
async function api<T>(url: string, body?: unknown, retried = false): Promise<T> {
  const r = await fetch("/api/" + url, {
    cache: "no-store",
    ...(body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (r.status === 401) {
    location.assign("/sign-in");
    throw new Error("Session expired");
  }
  const data = await r.json();
  if (
    !r.ok &&
    r.status === 403 &&
    data.action === "mfa_step_up_required" &&
    body &&
    !retried &&
    stepUpHandler &&
    (await stepUpHandler())
  )
    return api<T>(url, body, true);
  if (!r.ok) throw new Error(data.error || "Request failed");
  return data as T;
}
function Badge({
  status,
  ar = false,
}: {
  status: string | null;
  ar?: boolean;
}) {
  const labels: Record<string, string> = {
    assigned: "مكلّفة",
    unassigned: "غير مكلّفة",
    pending_review: "بانتظار المراجعة",
    baseline_verified: "موثّقة",
    rejected: "مرفوضة",
    resurvey_requested: "إعادة زيارة",
    approved: "معاينة معتمدة",
    ambiguous: "هوية ملتبسة",
    superseded: "استُبدلت المهمة",
    server_received: "استلمها الخادم",
    needs_review: "للمراجعة",
    uploading: "جارٍ الرفع",
  };
  return (
    <span className={"badge " + (status || "unassigned")}>
      <span />
      {ar
        ? labels[status || "unassigned"] || status
        : (status || "unassigned").replaceAll("_", " ")}
    </span>
  );
}
// Arabic names for the audit-log operations; unknown operations keep their technical name.
const auditActions: Record<string, string> = {
  "advertiser.confirm": "تأكيد المعلن",
  "assignment.create": "إنشاء مهمة",
  "baseline.enrolled": "اعتماد مرجع",
  "baseline.withdrawn": "سحب مرجع",
  "face.address_recorded": "تسجيل عنوان",
  "face.dimensions.record": "تسجيل مقاس",
  "gallery.verified": "توثيق الصور",
  "inspection.gallery_photo_replaced": "استبدال صورة",
  "inspection.initiated": "بدء معاينة",
  "inspection.review_reopened": "إعادة فتح مراجعة",
  "inspection.reviewed": "مراجعة معاينة",
  "inspection.risk_assessed": "تقييم المخاطر",
  "inspection.server_received": "استلام معاينة",
  "inventory.import": "استيراد المخزون",
  "location.coordinates.correct": "تصحيح إحداثيات",
  "location.create": "إضافة موقع",
  "location.exception.authorized": "السماح باستثناء موقع",
  "locations.city_corrected": "تصحيح مدينة",
  "locations.gps_verified": "توثيق الموقع",
  "locations.import": "استيراد مواقع",
  "locations.import_assign": "استيراد مواقع وتكليفها",
  "site.registered": "تسجيل موقع جديد",
  "user.provisioned": "إنشاء حساب",
};
// CSV row problems from the import preview, in Arabic. Column names stay as written in the file.
function rowErrorAr(message: string) {
  if (message.startsWith("Duplicate face code: "))
    return "رمز واجهة مكرر: " + message.slice("Duplicate face code: ".length);
  if (message === "CSV must contain 1–1000 rows") return "يجب أن يحتوي ملف CSV على ١ إلى ١٠٠٠ صف.";
  if (message.startsWith("Malformed CSV"))
    return "ملف CSV غير سليم أو فيه صف كبير جداً؛ راجع الحقول بين علامات التنصيص وعناوين الأعمدة.";
  if (message === "Duplicate CSV headers") return "عناوين أعمدة مكررة في ملف CSV.";
  const fields = message
    .split("; ")
    .map((part) => part.split(":")[0].trim())
    .filter(Boolean);
  return fields.length ? "قيمة غير صالحة في: " + [...new Set(fields)].join("، ") : "صف غير صالح.";
}
export default function Workspace({
  actor,
  signInRequired = true,
}: {
  actor: Actor;
  signInRequired?: boolean;
}) {
  const [tab, setTab] = useState<Tab>(
      "overview",
    ),
    [locale, setLocale] = useState<"en" | "ar">("en"),
    [dark, setDark] = useState(false),
    [menu, setMenu] = useState(false),
    [offline, setOffline] = useState(false);
  const [faces, setFaces] = useState<Face[]>([]),
    [tasks, setTasks] = useState<Assignment[]>([]),
    // Visits are loaded a page at a time; the counts come from a separate summary.
    [taskCursor, setTaskCursor] = useState<string | null>(null),
    [taskTotal, setTaskTotal] = useState<number | null>(null),
    [taskSummary, setTaskSummary] = useState<AssignmentSummary | null>(null),
    [tasksBusy, setTasksBusy] = useState(false),
    [summary, setSummary] = useState<Summary | null>(null),
    [events, setEvents] = useState<Event[]>([]),
    [workers, setWorkers] = useState<
      { id: string; name: string; email: string }[]
    >([]);
  const [locationEditor, setLocationEditor] = useState<"new" | Face | null>(
    null,
  );
  const [locationKind, setLocationKind] = useState("all");
  // Set when the administrator assigns every unassigned site in one city.
  const [assignCity, setAssignCity] = useState<string | null>(null);
  const [assignProgress, setAssignProgress] = useState("");
  const [exceptionTask, setExceptionTask] = useState<Assignment | null>(null);
  // Set when the administrator moves an open visit to a different worker.
  const [moveTask, setMoveTask] = useState<Assignment | null>(null);
  const [moveWorker, setMoveWorker] = useState("");
  const [cityFix, setCityFix] = useState<Face | null>(null);
  // Set when the administrator renames a whole city, or hands all of its visits to one worker.
  const [renameCityFrom, setRenameCityFrom] = useState<string | null>(null);
  const [moveCityFrom, setMoveCityFrom] = useState<string | null>(null);
  const [cityName, setCityName] = useState("");
  const [cityReason, setCityReason] = useState("");
  const [exceptionReason, setExceptionReason] = useState("");
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [toast, setToast] = useState(""),
    [search, setSearch] = useState(""),
    [city, setCity] = useState(""),
    [inventoryView, setInventoryView] = useState<"cities" | "table">("cities"),
    [selected, setSelected] = useState<string[]>([]),
    [modal, setModal] = useState<"import" | "assign" | null>(null),
    [detail, setDetail] = useState<Assignment | null>(null);
  const [csv, setCsv] = useState(""),
    [fileName, setFileName] = useState("inventory.csv"),
    [preview, setPreview] = useState<Preview | null>(null),
    [busy, setBusy] = useState(false),
    [formError, setFormError] = useState("");
  const t = words[locale];
  const isAr = locale === "ar";
  // Re-verifies the administrator's second factor without signing out (IBVS-007).
  const { requestStepUp, stepUpDialog } = useStepUpPrompt(locale);
  useEffect(() => {
    stepUpHandler = requestStepUp;
    return () => {
      if (stepUpHandler === requestStepUp) stepUpHandler = null;
    };
  }, [requestStepUp]);
  // Long bulk changes left unfinished in this tab (paused for a code, connection lost, or page reloaded).
  const [unfinished, setUnfinished] = useState<BulkState[]>([]);
  const refreshUnfinished = useCallback(() => {
    setUnfinished(listUnfinishedOperations(sessionStorage, actor.id));
  }, [actor.id]);
  useEffect(() => {
    refreshUnfinished();
  }, [refreshUnfinished]);
  function bulkMessage(s: BulkSummary): string {
    const done = s.appliedItems + s.alreadyAppliedItems;
    const parts = [isAr ? `اكتمل ${done} من ${s.totalItems}` : `${done} of ${s.totalItems} done`];
    if (s.conflicts.length)
      parts.push(
        isAr
          ? `${s.conflicts.length} لم تُطبّق (مكلّفة لموظف آخر أو غير موجودة)`
          : `${s.conflicts.length} could not be applied (held by another worker or not found)`,
      );
    if (s.failure) parts.push(localizeError(s.failure.message, isAr));
    if (s.status === "paused") parts.push(isAr ? "متوقف مؤقتاً — يمكنك المتابعة" : "Paused — you can resume");
    if (s.status === "interrupted")
      parts.push(isAr ? "انقطع الاتصال — المتابعة تتحقق أولاً مما طُبّق" : "Connection lost — resuming checks what was applied first");
    return parts.join(" · ");
  }
  function runAssign(state: BulkState<AssignParams>, onProgress?: (p: BulkProgress) => void) {
    const op = assignOperation();
    return runBulkOperation(state, { storage: sessionStorage, send: op.send, reconcile: op.reconcile, onStepUpRequired: requestStepUp, onProgress });
  }
  function runMoveCity(state: BulkState<MoveCityParams, MoveCityResult>, onProgress?: (p: BulkProgress) => void) {
    const op = moveCityOperation();
    return runBulkOperation(state, { storage: sessionStorage, send: op.send, reconcile: op.reconcile, onStepUpRequired: requestStepUp, onProgress });
  }
  // Ends a run: a finished one shows its result; anything else keeps its saved progress for Resume.
  async function finishBulk(s: BulkSummary, success: () => void) {
    refreshUnfinished();
    if (s.status === "completed" && !s.conflicts.length) success();
    else setFormError(bulkMessage(s));
    await load();
  }
  async function resumeBulk(id: string) {
    const state = loadBulkOperation(sessionStorage, id);
    if (!state) return refreshUnfinished();
    setBusy(true);
    setFormError("");
    setError("");
    try {
      const s =
        state.kind === "move-city"
          ? await runMoveCity(state as BulkState<MoveCityParams, MoveCityResult>)
          : await runAssign(state as BulkState<AssignParams>);
      refreshUnfinished();
      setToast(bulkMessage(s));
      await load();
    } catch (e) {
      setError(localizeError((e as Error).message, isAr));
    } finally {
      setBusy(false);
    }
  }
  const metre = isAr ? "م" : "m";
  useEffect(() => {
    const saved = localStorage.getItem("ibvs-locale");
    if (saved === "ar") setLocale("ar");
    setDark(localStorage.getItem("ibvs-theme") === "dark");
    const update = () => setOffline(!navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = localeDirection(locale);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [locale, dark]);
  // Server-side filters of the visit list (city and search box), and a counter that drops stale responses.
  const taskQuery = useRef({ city: "", q: "" });
  const taskRequest = useRef(0);
  const fetchTasks = useCallback((cursor?: string | null) => {
    const params = new URLSearchParams({ paged: "true", limit: String(TASK_PAGE_SIZE) });
    if (taskQuery.current.city) params.set("city", taskQuery.current.city);
    if (taskQuery.current.q) params.set("q", taskQuery.current.q);
    if (cursor) params.set("cursor", cursor);
    return api<AssignmentPage>("assignments?" + params.toString());
  }, []);
  const showTasks = useCallback((page: AssignmentPage) => {
    setTasks(page.items);
    setTaskCursor(page.nextCursor);
    setTaskTotal(page.total);
  }, []);
  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const request = ++taskRequest.current;
    try {
      const [f, a, c, s, e, w] = await Promise.all([
        api<Face[]>("inventory"),
        fetchTasks(),
        api<AssignmentSummary>("assignments/summary"),
        api<Summary>("overview"),
        api<Event[]>("audit"),
        api<{ id: string; name: string; email: string }[]>("workers"),
      ]);
      setFaces(f);
      if (request === taskRequest.current) showTasks(a);
      setTaskSummary(c);
      setSummary(s);
      setEvents(e);
      setWorkers(w);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [fetchTasks, showTasks]);
  useEffect(() => {
    void load();
  }, [load]);
  // On the visits tab, the city and the search box filter on the server, so every matching visit can be reached.
  useEffect(() => {
    if (tab !== "assignments") return;
    const next = { city, q: search.trim() };
    if (next.city === taskQuery.current.city && next.q === taskQuery.current.q) return;
    const timer = setTimeout(
      async () => {
        taskQuery.current = next;
        const request = ++taskRequest.current;
        setTasksBusy(true);
        try {
          const page = await fetchTasks();
          if (request === taskRequest.current) showTasks(page);
        } catch (e) {
          if (request === taskRequest.current) setToast(localizeError((e as Error).message, locale === "ar"));
        } finally {
          setTasksBusy(false);
        }
      },
      next.q === taskQuery.current.q ? 0 : 300,
    );
    return () => clearTimeout(timer);
  }, [tab, city, search, fetchTasks, showTasks, locale]);
  async function loadMoreTasks() {
    if (!taskCursor || tasksBusy) return;
    const request = taskRequest.current;
    setTasksBusy(true);
    try {
      const page = await fetchTasks(taskCursor);
      if (request !== taskRequest.current) return;
      setTasks((current) => {
        const seen = new Set(current.map((t) => t.assignment_id));
        return [...current, ...page.items.filter((t) => !seen.has(t.assignment_id))];
      });
      setTaskCursor(page.nextCursor);
    } catch (e) {
      setToast(localizeError((e as Error).message, isAr));
    } finally {
      setTasksBusy(false);
    }
  }
  // "Move city visits" needs every open visit in the city, not just the loaded page: ids only, from the server.
  const [cityMovable, setCityMovable] = useState<{ assignment_id: string }[]>([]);
  // Set when the city holds more open visits than the server lists at once: a move would then miss some.
  const [cityMovableTruncated, setCityMovableTruncated] = useState(false);
  useEffect(() => {
    if (tab !== "assignments" || !city) {
      setCityMovable([]);
      setCityMovableTruncated(false);
      return;
    }
    let active = true;
    api<{ ids: string[]; truncated?: boolean }>("assignments/open-ids?" + new URLSearchParams({ city }).toString())
      .then((r) => {
        if (!active) return;
        setCityMovable(r.ids.map((assignment_id) => ({ assignment_id })));
        setCityMovableTruncated(r.truncated === true);
      })
      .catch(() => {
        if (!active) return;
        setCityMovable([]);
        setCityMovableTruncated(false);
      });
    return () => {
      active = false;
    };
    // The summary is refreshed after every change, so the list of movable visits follows it.
  }, [tab, city, taskSummary]);
  // Arabic site names: when the administrator opens the dashboard, untranslated names are translated in the
  // background, one batch at a time, and the lists are refreshed afterwards. Runs once per page load.
  const [siteNames, setSiteNames] = useState<{
    configured: boolean;
    remaining: number;
    running: boolean;
    problem?: string | null;
  } | null>(null);
  const siteNamesStarted = useRef(false);
  // Read inside the translation loop so a city chosen while it runs takes priority next batch.
  const cityRef = useRef("");
  useEffect(() => {
    cityRef.current = city;
  }, [city]);
  useEffect(() => {
    if (actor.role !== "admin" || loading || siteNamesStarted.current) return;
    siteNamesStarted.current = true;
    let active = true;
    void (async () => {
      try {
        let status = await api<{ configured: boolean; remaining: number }>("site-names");
        if (!active) return;
        setSiteNames({ ...status, running: status.configured && status.remaining > 0 });
        let translated = 0;
        while (active && status.configured && status.remaining > 0) {
          // Whichever city is on screen when a batch starts is translated first.
          const result = await api<{ translated: number; remaining: number }>("site-names", {
            city: cityRef.current || undefined,
          });
          translated += result.translated;
          status = { configured: true, remaining: result.remaining };
          if (active) setSiteNames({ ...status, running: result.remaining > 0 });
        }
        if (active && translated) {
          const request = ++taskRequest.current;
          const [f, a] = await Promise.all([api<Face[]>("inventory"), fetchTasks()]);
          setFaces(f);
          if (request === taskRequest.current) showTasks(a);
        }
      } catch (e) {
        // Translation is best effort, but the reason must be visible: otherwise the footer only
        // reports names left over and an administrator cannot tell a failure from unfinished work.
        const problem = (e as Error).message;
        if (active) setSiteNames((s) => (s ? { ...s, running: false, problem } : s));
      }
    })();
    return () => {
      active = false;
    };
  }, [actor.role, loading, fetchTasks, showTasks]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 6000);
    return () => clearTimeout(timer);
  }, [toast]);
  function navigate(next: Tab) {
    setTab(next);
    setSearch("");
    setCity("");
    setMenu(false);
    setDetail(null);
  }
  // Closing the form after "Assign whole city" drops that city's selection again.
  function closeModal() {
    setModal(null);
    if (assignCity) {
      setSelected([]);
      setAssignCity(null);
    }
  }
  function openModal(kind: "import" | "assign") {
    setModal(kind);
    setFormError("");
    setPreview(null);
  }
  async function validate() {
    setBusy(true);
    setFormError("");
    try {
      setPreview(
        await api<Preview>("inventory/preview", { csv, sourceName: fileName }),
      );
    } catch (e) {
      setFormError(localizeError((e as Error).message, isAr));
    } finally {
      setBusy(false);
    }
  }
  async function commit() {
    setBusy(true);
    setFormError("");
    try {
      const r = await api<{ imported: number }>("inventory/import", {
        csv,
        sourceName: fileName,
      });
      setModal(null);
      setCsv("");
      setToast(
        `${r.imported} ${locale === "ar" ? "واجهة مستوردة" : "faces imported"}`,
      );
      await load();
    } catch (e) {
      setFormError(localizeError((e as Error).message, isAr));
    } finally {
      setBusy(false);
    }
  }
  async function createAssignment(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setFormError("");
    const data = new FormData(e.currentTarget);
    // A whole city can hold more sites than one request accepts, so the runner sends batches of 200. It saves its
    // progress, asks for an authenticator code if the 15-minute window passes mid-run, and never resends a batch
    // the server already applied.
    try {
      const state = createBulkOperation<AssignParams>(sessionStorage, {
        kind: "assign",
        userId: actor.id,
        params: { workerId: String(data.get("worker")), dueDate: String(data.get("due")) },
        items: selected,
        batchSize: assignOperation().batchSize,
      });
      const s = await runAssign(state, (p) =>
        setAssignProgress(
          p.phase === "waiting_for_step_up"
            ? isAr
              ? "بانتظار رمز المصادقة…"
              : "Waiting for your authenticator code…"
            : isAr
              ? `جارٍ التكليف: ${p.completedItems} من ${p.totalItems}`
              : `Assigning ${p.completedItems} of ${p.totalItems}…`,
        ),
      );
      const done = s.appliedItems + s.alreadyAppliedItems;
      await finishBulk(s, () => {
        setModal(null);
        setSelected([]);
        setAssignCity(null);
        setToast(
          locale === "ar"
            ? `تم إنشاء ${done} مهمة`
            : `${done} ${done === 1 ? "assignment" : "assignments"} created`,
        );
        navigate("assignments");
      });
      // Finished with conflicts: nothing is left to send (the message lists what could not be applied).
      // Paused, stopped or interrupted: the saved run continues from the Resume notice, not a new submit.
      if (s.status === "completed" && s.conflicts.length) setSelected([]);
      if (s.status !== "completed") {
        setModal(null);
        setSelected([]);
        setToast(bulkMessage(s));
      }
    } catch (e) {
      setFormError(localizeError((e as Error).message, isAr));
    } finally {
      setAssignProgress("");
      setBusy(false);
    }
  }
  const filteredFaces = faces.filter(
    (f) =>
      (locationKind === "all" ||
        (locationKind === "test" ? f.is_test : !f.is_test)) &&
      (!city || f.city === city) &&
      matchesFilter(`${f.code} ${f.city} ${f.zone} ${f.description} ${f.description_ar ?? ""}`, search),
  );
  // Every unassigned site in a city, whatever the search box says, within the location-type filter.
  const unassignedIn = (name: string) =>
    faces.filter(
      (f) =>
        f.city === name &&
        !f.status &&
        (locationKind === "all" ||
          (locationKind === "test" ? f.is_test : !f.is_test)),
    );
  const cityUnassigned = city ? unassignedIn(city) : [];
  // Opens the assign form with every unassigned site in one city; shared by the toolbar and the city rows.
  const assignWholeCity = (name: string) => {
    setSelected(unassignedIn(name).map((f) => f.id));
    setAssignCity(name);
    openModal("assign");
  };
  const filteredTasks = tasks.filter(
    (f) =>
      (!city || f.city === city) &&
      matchesFilter(`${f.code} ${f.city} ${f.zone} ${f.description} ${f.description_ar ?? ""} ${f.worker_name}`, search),
  );
  const nav = [
    { id: "overview" as Tab, icon: LayoutDashboard, label: t.overview },
    { id: "inventory" as Tab, icon: PanelsTopLeft, label: t.inventory },
    {
      id: "workers" as Tab,
      icon: Users,
      label: locale === "ar" ? "الموظفون" : "Workers",
    },
    {
      id: "assignments" as Tab,
      icon: ClipboardList,
      label: t.assignments,
    },
    {
      id: "submissions" as Tab,
      icon: Camera,
      label: locale === "ar" ? "الزيارات المكتملة" : "Submissions",
    },
    { id: "audit" as Tab, icon: ScrollText, label: t.audit },
  ];
  // Open visits across the organization, counted on the server rather than from the loaded page.
  const openCount = taskSummary?.open ?? 0;
  const taskCities = taskSummary
    ? taskSummary.cities.map((c) => ({ city: c.city, count: c.total, attention: 0 }))
    : cityCounts(tasks);
  return (
    <div className="app-shell">
      {stepUpDialog}
      <a href="#main" className="skip-link">
        {isAr ? "انتقل إلى المحتوى" : "Skip to content"}
      </a>
      {menu && (
        <button
          className="nav-shade"
          aria-label={t.close}
          onClick={() => setMenu(false)}
        />
      )}
      <aside className={"sidebar " + (menu ? "open" : "")}>
        <Link href="/" className="brand">
          <span className="brand-icon">
            <Compass />
          </span>
          <span>
            IBVS<span className="brand-sub">{isAr ? "التحقق من اللوحات الإعلانية في العراق" : "IRAQ BILLBOARD VERIFICATION"}</span>
          </span>
        </Link>
        <nav>
          {nav.map((n) => (
            <button
              key={n.id}
              className={tab === n.id ? "active" : ""}
              onClick={() => navigate(n.id)}
            >
              <n.icon size={19} />
              {n.label}
              {n.id === "assignments" && openCount > 0 && (
                <span className="nav-count">{openCount}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="user">
            <span className="avatar">{actor.name.slice(0, 1)}</span>
            <span>
              {actor.name}
              <small>{isAr ? "مدير" : "Administrator"}</small>
            </span>
            {signInRequired && (
              <button
                aria-label={t.signout}
                title={t.signout}
                className="icon-button"
                onClick={async () => {
                  const response = await fetch("/api/auth/sign-out", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: "{}",
                  });
                  if (response.ok) {
                    localStorage.removeItem("ibvs-field-owner-v2");
                    localStorage.setItem("ibvs-field-locked", "1");
                    location.assign("/sign-in");
                  } else setToast(isAr ? "تعذّر تسجيل الخروج. حاول مرة أخرى." : "Sign out failed. Please retry.");
                }}
              >
                <LogOut size={17} />
              </button>
            )}
          </div>
        </div>
      </aside>
      <div className="main-area">
        <header className="topbar">
          <div className="breadcrumbs">
            <button
              className="icon-button mobile-menu"
              aria-label={isAr ? "القائمة" : "Menu"}
              onClick={() => setMenu(!menu)}
            >
              <Menu size={21} />
            </button>
          </div>
          <div className="top-actions">
            <Link className="secondary" href="/review">
              {locale === "ar" ? "مركز المراجعة" : "Review center"}
            </Link>
            <span className="connection">
              <span className={offline ? "offline-dot" : "online-dot"} />
              {offline ? (isAr ? "غير متصل" : "Offline") : isAr ? "متصل" : "Connected"}
            </span>
            <button
              className="icon-button locale"
              aria-label={isAr ? "تغيير اللغة" : "Switch language"}
              onClick={() => {
                const l = locale === "en" ? "ar" : "en";
                setLocale(l);
                localStorage.setItem("ibvs-locale", l);
              }}
            >
              <Languages size={17} />
              <span>{locale === "en" ? "العربية" : "English"}</span>
            </button>
            <button
              className="icon-button"
              aria-label={isAr ? "تبديل المظهر" : "Toggle theme"}
              onClick={() => {
                setDark(!dark);
                localStorage.setItem("ibvs-theme", !dark ? "dark" : "light");
              }}
            >
              {dark ? <Sun size={19} /> : <Moon size={19} />}
            </button>
            <span className="avatar small">{actor.name.slice(0, 1)}</span>
          </div>
        </header>
        <main id="main" tabIndex={-1}>
          {offline && (
            <div className="notice warning" role="status">
              <TriangleAlert size={18} />
              {t.offline}
            </div>
          )}
          {unfinished.map((op) => {
            const done = op.status.filter((b) => b === "done").length;
            return (
              <div key={op.id} className="notice warning" role="status">
                <TriangleAlert size={18} />
                <span>
                  {op.kind === "move-city"
                    ? isAr
                      ? `نقل زيارات مدينة لم يكتمل (${done} من ${op.batches.length} دفعات).`
                      : `Moving city visits did not finish (${done} of ${op.batches.length} batches).`
                    : isAr
                      ? `تكليف المواقع لم يكتمل (${done} من ${op.batches.length} دفعات).`
                      : `Assigning sites did not finish (${done} of ${op.batches.length} batches).`}
                </span>
                <button className="secondary" disabled={busy} onClick={() => void resumeBulk(op.id)}>
                  {isAr ? "متابعة" : "Resume"}
                </button>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    discardBulkOperation(sessionStorage, op.id);
                    refreshUnfinished();
                  }}
                >
                  {isAr ? "تجاهل" : "Discard"}
                </button>
              </div>
            );
          })}
          {actor.organizationId === "demo-iraq" && (
            <div className="demo-label">
              <Radio size={13} />
              {t.demo}
            </div>
          )}
          <div className="page-heading">
            <div>
              <h1>{nav.find((n) => n.id === tab)?.label}</h1>
            </div>
            <div className="heading-actions">
              {(tab === "overview" || tab === "inventory") && (
                <>
                  <button
                    className="primary"
                    onClick={() => setLocationEditor("new")}
                  >
                    <MapPin size={17} />
                    {locale === "ar" ? "إضافة موقع" : "Add location"}
                  </button>
                  <button
                    className="secondary"
                    onClick={() => openModal("import")}
                  >
                    <Plus size={17} />
                    {t.import}
                  </button>
                </>
              )}
              {tab === "assignments" && (
                <a className="secondary" href="/api/export" download>
                  <ArrowDownToLine size={16} />
                  {t.export}
                </a>
              )}
            </div>
          </div>
          {loading ? (
            <div className="loading" role="status">
              <LoaderCircle className="spin" />
              {t.loading}
            </div>
          ) : error ? (
            <div className="notice danger" role="alert">
              {t.error}
              <p>{localizeError(error, isAr)}</p>
              <button className="secondary" onClick={() => void load()}>
                {t.retry}
              </button>
            </div>
          ) : (
            <>
              {tab === "submissions" && <Submissions ar={locale === "ar"} />}
              {tab === "workers" && (
                <WorkerManagement
                  workers={workers}
                  locale={locale}
                  enabled={signInRequired}
                  onCreated={(worker) => {
                    setWorkers((current) =>
                      [...current, worker].sort((a, b) =>
                        a.name.localeCompare(b.name),
                      ),
                    );
                    setSummary((current) =>
                      current
                        ? { ...current, workers: current.workers + 1 }
                        : current,
                    );
                  }}
                />
              )}
              {tab === "overview" && summary && (
                <>
                  <section className="metric-grid">
                    {[
                      {
                        label: t.total,
                        value: summary.faces,
                        icon: PanelsTopLeft,
                        caption: `${summary.structures} ${t.structures.toLowerCase()}`,
                        tone: "blue",
                      },
                      {
                        label: t.assigned,
                        value: summary.assigned,
                        icon: ClipboardList,
                        caption:
                          locale === "ar"
                            ? "بانتظار زيارة ميدانية"
                            : "Awaiting a field visit",
                        tone: "cyan",
                      },
                      {
                        label: t.pending,
                        value: summary.pending,
                        icon: Clock,
                        caption:
                          locale === "ar"
                            ? "بانتظار المشرف"
                            : "Waiting for a supervisor",
                        tone: "amber",
                      },
                      {
                        label: t.verified,
                        value: summary.verified,
                        icon: ShieldCheck,
                        caption:
                          locale === "ar"
                            ? "وافق عليها المشرف"
                            : "Approved by a supervisor",
                        tone: "green",
                      },
                    ].map((m) => (
                      <article className="metric" key={m.label}>
                        <div>
                          <span>{m.label}</span>
                          <span className={"metric-icon " + m.tone}>
                            <m.icon size={19} />
                          </span>
                        </div>
                        <strong>
                          {m.value.toLocaleString(
                            locale === "ar" ? "ar-IQ" : "en",
                          )}
                        </strong>
                        <small>{m.caption}</small>
                      </article>
                    ))}
                  </section>
                  <div className="overview-grid">
                    <section className="panel coverage-panel">
                      <div className="panel-heading">
                        <div>
                          <h2>{t.coverage}</h2>
                          <p>{t.coverageSub}</p>
                        </div>
                        <span className="panel-symbol">
                          <MapPin size={20} />
                        </span>
                      </div>
                      {summary.cities.length ? (
                        <div className="progress-list">
                          <p className="progress-total">
                            {locale === "ar" ? "أُرسلت" : "Submitted"}:{" "}
                            <strong>
                              {summary.cities.reduce((sum, c) => sum + c.submitted, 0)} /{" "}
                              {summary.cities.reduce((sum, c) => sum + c.faces, 0)}
                            </strong>
                          </p>
                          {summary.cities.map((c) => {
                            const pct = c.faces ? Math.round((c.submitted / c.faces) * 100) : 0;
                            const pinPct = c.faces ? Math.round((c.pinned / c.faces) * 100) : 0;
                            return (
                              <div className="progress-row" key={c.city}>
                                <div className="progress-head">
                                  <strong>{cityLabel(c.city, isAr)}</strong>
                                  <span>
                                    {c.submitted} / {c.faces} · {pct}%
                                  </span>
                                </div>
                                <div
                                  className="progress-track"
                                  role="progressbar"
                                  aria-label={`${cityLabel(c.city, isAr)}: ${pct}% ${locale === "ar" ? "مُرسلة" : "submitted"}`}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                  aria-valuenow={pct}
                                >
                                  <div className="progress-fill" style={{ width: `${pct}%` }} />
                                </div>
                                <small>
                                  {locale === "ar" ? "مثبّتة بالإحداثيات" : "Pinned"}: {c.pinned} ({pinPct}%)
                                </small>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <Empty title={t.empty} text={t.emptySub} />
                      )}
                      <div className="panel-footer">
                        <span>
                          {locale === "ar"
                            ? "لا تشمل المواقع التجريبية"
                            : "Test locations not included"}
                        </span>
                        <button
                          className="text-button"
                          onClick={() => navigate("inventory")}
                        >
                          {t.inventory}
                          <ArrowUpRight size={15} />
                        </button>
                      </div>
                    </section>
                    <section className="panel activity-panel">
                      <div className="panel-heading">
                        <div>
                          <h2>{t.activity}</h2>
                          <p>{t.activitySub}</p>
                        </div>
                        <ScrollText size={19} />
                      </div>
                      {events.length ? (
                        <div className="event-list">
                          {events.slice(0, 5).map((e) => (
                            <article className="event" key={e.id}>
                              <span className="event-icon">
                                {e.action === "inventory.import" ? (
                                  <Upload size={16} />
                                ) : e.action === "assignment.create" ? (
                                  <ClipboardList size={16} />
                                ) : (
                                  <Users size={16} />
                                )}
                              </span>
                              <div>
                                <strong>
                                  {e.action === "inventory.import"
                                    ? locale === "ar"
                                      ? "استيراد المخزون"
                                      : "Inventory imported"
                                    : e.action === "assignment.create"
                                      ? locale === "ar"
                                        ? "إنشاء مهمة"
                                        : "Visit assigned"
                                      : locale === "ar"
                                        ? "إنشاء حساب"
                                        : "Account provisioned"}
                                </strong>
                                <span>{e.actor_name}</span>
                                <small>
                                  {new Date(e.created_at).toLocaleString(
                                    locale === "ar" ? "ar-IQ" : "en-GB",
                                    {
                                      timeZone: "Asia/Baghdad",
                                      month: "short",
                                      day: "numeric",
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    },
                                  )}{" "}
                                  · {isAr ? "بغداد" : "Baghdad"}
                                </small>
                              </div>
                            </article>
                          ))}
                        </div>
                      ) : (
                        <Empty title={t.noActivity} text="" />
                      )}
                      <div className="panel-footer">
                        <span>
                          {events.length}{" "}
                          {locale === "ar" ? "حدثاً معروضاً" : "events loaded"}
                        </span>
                        <button
                          className="text-button"
                          onClick={() => navigate("audit")}
                        >
                          {t.audit}
                          <ArrowUpRight size={15} />
                        </button>
                      </div>
                    </section>
                  </div>
                </>
              )}
              {(tab === "inventory" || tab === "assignments") && !detail && (
                <section className="panel">
                  {tab === "inventory" && (
                    <div className="view-switch" role="group" aria-label={locale === "ar" ? "طريقة العرض" : "View"}>
                      <button
                        className={inventoryView === "cities" ? "primary" : "secondary"}
                        aria-pressed={inventoryView === "cities"}
                        onClick={() => setInventoryView("cities")}
                      >
                        {locale === "ar" ? "حسب المدينة" : "By city"}
                      </button>
                      <button
                        className={inventoryView === "table" ? "primary" : "secondary"}
                        aria-pressed={inventoryView === "table"}
                        onClick={() => setInventoryView("table")}
                      >
                        {locale === "ar" ? "جدول" : "Table"}
                      </button>
                    </div>
                  )}
                  <div className="table-toolbar">
                    <label className="search-field">
                      <Search size={17} />
                      <input
                        aria-label={t.search}
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder={t.search}
                      />
                    </label>
                    <select
                      className="city-select"
                      aria-label={locale === "ar" ? "المدينة" : "City"}
                      value={city}
                      onChange={(e) => {
                        setCity(e.target.value);
                        setSelected([]);
                      }}
                    >
                      <option value="">
                        {locale === "ar" ? "كل المدن" : "All cities"} (
                        {tab === "inventory" ? faces.length : (taskSummary?.total ?? tasks.length)})
                      </option>
                      {(tab === "inventory"
                        ? cityCounts(faces, (f) => needsLocationAttention(f))
                        : taskCities
                      ).map((c) => (
                        <option key={c.city} value={c.city}>
                          {cityLabel(c.city, isAr)} ({c.count}
                          {c.attention > 0
                            ? locale === "ar"
                              ? ` · ${c.attention} للمتابعة`
                              : ` · ${c.attention} to check`
                            : ""}
                          )
                        </option>
                      ))}
                    </select>
                    {tab === "inventory" && (
                      <select
                        aria-label={
                          locale === "ar" ? "نوع الموقع" : "Location type"
                        }
                        value={locationKind}
                        onChange={(e) => {
                          setLocationKind(e.target.value);
                          setSelected([]);
                        }}
                      >
                        <option value="all">
                          {locale === "ar" ? "كل المواقع" : "All locations"}
                        </option>
                        <option value="real">
                          {locale === "ar"
                            ? "مواقع تشغيلية"
                            : "Operational locations"}
                        </option>
                        <option value="test">
                          {locale === "ar" ? "مواقع تجريبية" : "Test locations"}
                        </option>
                      </select>
                    )}
                    {tab === "inventory" && city && (
                      <button
                        className="secondary"
                        disabled={!cityUnassigned.length}
                        onClick={() => assignWholeCity(city)}
                      >
                        <MapPin size={16} />
                        {locale === "ar" ? "تكليف المدينة كاملة" : "Assign whole city"} (
                        {cityUnassigned.length})
                      </button>
                    )}
                    {tab === "inventory" && city && (
                      <button
                        className="secondary"
                        onClick={() => {
                          setCityName("");
                          setCityReason("");
                          setFormError("");
                          setRenameCityFrom(city);
                        }}
                      >
                        {locale === "ar" ? "إعادة تسمية المدينة" : "Rename city"}
                      </button>
                    )}
                    {tab === "assignments" && city && (
                      <button
                        className="secondary"
                        disabled={!cityMovable.length}
                        onClick={() => {
                          setMoveWorker("");
                          setFormError("");
                          setMoveCityFrom(city);
                        }}
                      >
                        <Users size={16} />
                        {locale === "ar" ? "نقل زيارات المدينة" : "Move city visits"} (
                        {cityMovable.length})
                      </button>
                    )}
                    {tab === "inventory" && (
                      <button
                        disabled={!selected.length}
                        className="primary"
                        onClick={() => {
                          setAssignCity(null);
                          openModal("assign");
                        }}
                      >
                        <Plus size={16} />
                        {t.newAssignment}
                        {selected.length > 0 && ` (${selected.length})`}
                      </button>
                    )}
                  </div>
                  {tab === "inventory" && selected.length > 0 && (
                    <div className="selection-bar">
                      {selected.length} {t.selected}
                      <button
                        className="text-button"
                        onClick={() => setSelected([])}
                      >
                        {t.cancel}
                      </button>
                    </div>
                  )}
                  {tab === "inventory" && inventoryView === "cities" ? (
                    <CityInventory
                      sites={filteredFaces}
                      ar={locale === "ar"}
                      keyOf={(site) => site.id}
                      emptyText={t.emptySub}
                      // Pick single sites here as in the table; only sites with no worker can be picked.
                      selection={{
                        isSelected: (f) => selected.includes(f.id),
                        canSelect: (f) => !f.status,
                        toggle: (f, checked) =>
                          setSelected((current) =>
                            checked ? [...current, f.id] : current.filter((id) => id !== f.id),
                          ),
                      }}
                      renderCityActions={(name) => {
                        const open = unassignedIn(name).length;
                        return (
                          <button
                            type="button"
                            className="secondary city-card-assign"
                            disabled={!open || busy}
                            title={
                              open
                                ? undefined
                                : locale === "ar"
                                  ? "كل مواقع هذه المدينة مكلّفة"
                                  : "Every site in this city is already assigned"
                            }
                            onClick={() => assignWholeCity(name)}
                          >
                            {locale === "ar" ? "تكليف المدينة" : "Assign city"} ({open})
                          </button>
                        );
                      }}
                    />
                  ) : tab === "inventory" ? (
                    filteredFaces.length ? (
                      <div className="table-scroll">
                        <table>
                          <thead>
                            <tr>
                              <th>
                                <input
                                  type="checkbox"
                                  aria-label={isAr ? "تحديد كل الواجهات غير المكلّفة" : "Select all unassigned faces"}
                                  checked={
                                    filteredFaces.some((f) => !f.status) &&
                                    filteredFaces
                                      .filter((f) => !f.status)
                                      .every((f) => selected.includes(f.id))
                                  }
                                  onChange={(e) =>
                                    setSelected(
                                      e.target.checked
                                        ? filteredFaces
                                            .filter((f) => !f.status)
                                            .map((f) => f.id)
                                        : [],
                                    )
                                  }
                                />
                              </th>
                              <th>{t.face}</th>
                              <th>{t.city}</th>
                              <th>{t.coordinates}</th>
                              <th>{t.orientation}</th>
                              <th>{t.status}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredFaces.map((f) => (
                              <tr key={f.id}>
                                <td>
                                  <input
                                    type="checkbox"
                                    aria-label={isAr ? `تحديد ${f.code}` : `Select ${f.code}`}
                                    disabled={!!f.status}
                                    checked={selected.includes(f.id)}
                                    onChange={(e) =>
                                      setSelected(
                                        e.target.checked
                                          ? [...selected, f.id]
                                          : selected.filter(
                                              (id) => id !== f.id,
                                            ),
                                      )
                                    }
                                  />
                                </td>
                                <td>
                                  <bdi className="face-code">{f.code}</bdi>
                                  {f.is_test && (
                                    <span className="status-pill location-test">
                                      {locale === "ar" ? "تجريبي" : "Test"}
                                    </span>
                                  )}
                                  <small>
                                    <bdi>{f.structure_code}</bdi>
                                  </small>
                                </td>
                                <td>
                                  <strong>{cityLabel(f.city, isAr)}</strong>
                                  <small>{f.zone || "—"}</small>
                                  {f.city_label && f.city_label !== f.city && (
                                    <small>
                                      {locale === "ar" ? "الأصلي" : "Original"}: <bdi>{f.city_label}</bdi>
                                    </small>
                                  )}
                                  {f.city_status && f.city_status !== "confirmed" && (
                                    <button
                                      className="text-button"
                                      onClick={() => {
                                        setCityFix(f);
                                        setCityName("");
                                        setCityReason("");
                                      }}
                                    >
                                      {locale === "ar" ? "تصحيح المدينة" : "Correct city"}
                                    </button>
                                  )}
                                </td>
                                <td>
                                  {f.latitude === null || f.longitude === null ? (
                                    <>
                                      <strong className="pending-gps">
                                        {locale === "ar" ? "بانتظار تحديد الموقع" : "Pending GPS"}
                                      </strong>
                                      <small>
                                        {locale === "ar"
                                          ? "يُسجَّل الموقع من الزيارة الأولى"
                                          : "Captured on the first visit"}
                                      </small>
                                      {f.reference_latitude !== null && f.reference_longitude !== null && (
                                        <small>
                                          {locale === "ar" ? "مرجع غير موثّق" : "Unverified reference"}:{" "}
                                          <bdi>
                                            {f.reference_latitude}, {f.reference_longitude}
                                          </bdi>
                                        </small>
                                      )}
                                    </>
                                  ) : (
                                  <>
                                  <bdi className="mono">
                                    {f.latitude.toFixed(5)},{" "}
                                    {f.longitude.toFixed(5)}
                                  </bdi>
                                  <small>
                                    ± {f.uncertainty_m} {metre} ·{" "}
                                    {locale === "ar"
                                      ? "غير موثّقة"
                                      : "unverified"}
                                  </small>
                                  <button
                                    className="text-button"
                                    onClick={() => setLocationEditor(f)}
                                  >
                                    {locale === "ar"
                                      ? "الخريطة / تصحيح"
                                      : "Map / correct"}
                                  </button>
                                  {(f.original_latitude !== f.latitude ||
                                    f.original_longitude !== f.longitude) && (
                                    <small>
                                      {locale === "ar" ? "الأصلي" : "Original"}:{" "}
                                      <bdi>
                                        {f.original_latitude},{" "}
                                        {f.original_longitude}
                                      </bdi>
                                    </small>
                                  )}
                                  {f.description && (
                                    <small>{(isAr && f.description_ar) || f.description}</small>
                                  )}
                                  </>
                                  )}
                                </td>
                                <td>
                                  <bdi>{f.orientation}</bdi>
                                </td>
                                <td>
                                  <Badge
                                    status={f.status}
                                    ar={locale === "ar"}
                                  />
                                  <LocationFlags item={f} ar={locale === "ar"} />
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <Empty title={t.empty} text={t.emptySub} />
                    )
                  ) : filteredTasks.length ? (
                    <div className="task-grid">
                      {filteredTasks.map((a) => (
                        <div className="task-card-group" key={a.assignment_id}>
                          <button
                            className="task-card"
                            onClick={async () => {
                              try {
                                setDetail(
                                  await api<Assignment>(
                                    "assignments/" + a.assignment_id,
                                  ),
                                );
                              } catch (e) {
                                setToast(localizeError((e as Error).message, isAr));
                              }
                            }}
                          >
                            <div>
                              <span className="task-pin">
                                <MapPin size={19} />
                              </span>
                              <Badge
                                status={
                                  a.review_state === "pending" &&
                                  a.status === "approved"
                                    ? "pending_review"
                                    : a.status
                                }
                                ar={locale === "ar"}
                              />
                            </div>
                            <h3>
                              <bdi>{a.code}</bdi>
                            </h3>
                            <p>{cityLine(a.city, a.zone, isAr)}</p>
                            <LocationFlags item={a} ar={locale === "ar"} />
                            <div className="task-bottom">
                              <span>
                                <Clock size={14} />
                                <bdi>{a.due_date}</bdi>
                              </span>
                              <ChevronRight size={17} />
                            </div>
                            <small>{a.worker_name}</small>
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <Empty
                      title={t.noTasks}
                      text={t.emptySub}
                    />
                  )}
                  <div className="panel-footer">
                    <span>
                      {tab === "inventory"
                        ? filteredFaces.length
                        : filteredTasks.length}{" "}
                      {tab === "assignments" && taskTotal !== null && taskTotal > filteredTasks.length
                        ? locale === "ar"
                          ? `من ${taskTotal} سجلاً`
                          : `of ${taskTotal} records`
                        : locale === "ar"
                          ? "سجلاً"
                          : "records"}
                    </span>
                    {tab === "assignments" && taskCursor && (
                      <button className="secondary" disabled={tasksBusy} onClick={() => void loadMoreTasks()}>
                        {tasksBusy ? <LoaderCircle className="spin" size={16} /> : null}
                        {locale === "ar" ? "عرض المزيد" : "Load more"}
                      </button>
                    )}
                    {tab === "inventory" && siteNames && siteNames.remaining > 0 && (
                      <span role="status">
                        {!siteNames.configured
                          ? locale === "ar"
                            ? "ترجمة أسماء المواقع إلى العربية غير مفعّلة بعد."
                            : "Arabic site names are not set up yet."
                          : siteNames.running
                            ? locale === "ar"
                              ? `جارٍ ترجمة أسماء المواقع إلى العربية… متبقٍ ${siteNames.remaining}`
                              : `Translating site names to Arabic… ${siteNames.remaining} left`
                            : siteNames.problem
                              ? // The reason is a short technical code, shown as it is in both
                                // languages so it can be reported without translating it back.
                                (locale === "ar"
                                  ? `تعذّرت ترجمة أسماء المواقع: ${siteNames.problem}`
                                  : `Site names could not be translated: ${siteNames.problem}`)
                              : locale === "ar"
                                ? `${siteNames.remaining} اسم موقع لم يُترجم بعد.`
                                : `${siteNames.remaining} site names not translated yet.`}
                      </span>
                    )}
                  </div>
                </section>
              )}
              {detail && (
                <section className="panel detail-panel">
                  <button
                    className="text-button"
                    onClick={() => setDetail(null)}
                  >
                    <ArrowLeft size={17} />
                    {t.back}
                  </button>
                  <div className="detail-header">
                    <h2>
                      <bdi>{detail.code}</bdi>
                    </h2>
                    <Badge status={detail.status} ar={locale === "ar"} />
                  </div>
                  <dl className="detail-grid">
                    <div>
                      <dt>{t.city}</dt>
                      <dd>
                        {cityLabel(detail.city, isAr)} · {detail.zone}
                      </dd>
                    </div>
                    <div>
                      <dt>{t.coordinates}</dt>
                      <dd>
                        <bdi>
                          {detail.latitude}, {detail.longitude}
                        </bdi>
                      </dd>
                    </div>
                    <div>
                      <dt>{t.uncertainty}</dt>
                      <dd>± {detail.uncertainty_m} {metre}</dd>
                    </div>
                    <div>
                      <dt>{t.orientation}</dt>
                      <dd>{detail.orientation}</dd>
                    </div>
                    <div>
                      <dt>{t.worker}</dt>
                      <dd>{detail.worker_name}</dd>
                    </div>
                    <div>
                      <dt>{t.due}</dt>
                      <dd>
                        <bdi>{detail.due_date}</bdi>
                      </dd>
                    </div>
                  </dl>
                  {detail.latitude !== null &&
                  detail.longitude !== null &&
                  detail.uncertainty_m !== null ? (
                    <LocationMap
                      latitude={detail.latitude}
                      longitude={detail.longitude}
                      uncertainty={detail.uncertainty_m}
                      ar={locale === "ar"}
                    />
                  ) : (
                    <p className="notice">
                      {locale === "ar"
                        ? "لا يوجد موقع موثّق لهذه اللوحة بعد. سيُسجَّل الموقع أثناء الزيارة الأولى."
                        : "No verified location yet. The position is recorded during the first visit."}
                    </p>
                  )}
                  {detail.location_exception && (
                    <div className="notice warning">
                      {locale === "ar"
                        ? "استثناء موقع نشط حتى"
                        : "Location exception active until"}{" "}
                      {new Date(
                        detail.location_exception.expires_at,
                      ).toLocaleString(isAr ? "ar-IQ" : undefined)}{" "}
                      · {detail.location_exception.reason}
                    </div>
                  )}
                  {["assigned", "resurvey_requested"].includes(
                      detail.status,
                    ) && (
                      <>
                        <button
                          className="secondary"
                          onClick={() => {
                            setExceptionTask(detail);
                            setExceptionReason("");
                            setFormError("");
                          }}
                        >
                          {locale === "ar"
                            ? "السماح باستثناء الموقع"
                            : "Authorize location exception"}
                        </button>
                        <button
                          className="secondary"
                          onClick={() => {
                            setMoveTask(detail);
                            setMoveWorker("");
                            setFormError("");
                          }}
                        >
                          {locale === "ar"
                            ? "نقل إلى موظف آخر"
                            : "Move to another worker"}
                        </button>
                      </>
                    )}
                  <a
                    className="primary"
                    href={`https://www.google.com/maps/dir/?api=1&destination=${detail.latitude},${detail.longitude}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <Navigation size={17} />
                    {t.navigation}
                  </a>
                </section>
              )}
              {tab === "audit" && (
                <section className="panel">
                  <div className="panel-heading">
                    <div>
                      <h2>{t.audit}</h2>
                      <p>
                        {locale === "ar"
                          ? "آخر ٢٠٠ حدث • وقت بغداد"
                          : "Latest 200 events • Baghdad time"}
                      </p>
                    </div>
                    <ShieldCheck size={20} />
                  </div>
                  {events.length ? (
                    <div className="table-scroll">
                      <table>
                        <thead>
                          <tr>
                            <th>{locale === "ar" ? "العملية" : "Operation"}</th>
                            <th>{locale === "ar" ? "المنفذ" : "Actor"}</th>
                            <th>{locale === "ar" ? "التوقيت" : "Timestamp"}</th>
                            <th>{locale === "ar" ? "التفاصيل" : "Details"}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {events.map((e) => (
                            <tr key={e.id}>
                              <td>
                                <bdi className="face-code">{isAr ? auditActions[e.action] ?? e.action : e.action}</bdi>
                                <small>
                                  <bdi>{e.entity_id}</bdi>
                                </small>
                              </td>
                              <td>{e.actor_name}</td>
                              <td>
                                {new Date(e.created_at).toLocaleString(
                                  locale === "ar" ? "ar-IQ" : "en-GB",
                                  { timeZone: "Asia/Baghdad" },
                                )}
                              </td>
                              <td>
                                <code>{JSON.stringify(e.detail)}</code>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <Empty title={t.noActivity} text="" />
                  )}
                </section>
              )}
            </>
          )}
        </main>
      </div>
      {toast && (
        <div className="toast" role="status">
          <Check size={18} />
          {localizeError(toast, isAr)}
          <button
            className="icon-button"
            aria-label={t.close}
            onClick={() => setToast("")}
          >
            <X size={15} />
          </button>
        </div>
      )}
      {locationEditor && (
        <Modal
          title={
            locationEditor === "new"
              ? locale === "ar"
                ? "إضافة موقع"
                : "Add location"
              : locale === "ar"
                ? "خريطة الموقع وتصحيحه"
                : "Location map & correction"
          }
          close={() => {
            if (!busy) setLocationEditor(null);
          }}
          closeLabel={t.close}
        >
          <LocationEditor
            onBusyChange={setBusy}
            face={locationEditor === "new" ? undefined : locationEditor}
            ar={locale === "ar"}
            onCancel={() => setLocationEditor(null)}
            onSaved={() => {
              setLocationEditor(null);
              setToast(
                locale === "ar"
                  ? "تم حفظ الموقع. حدّث المهام الميدانية بعد التصحيح."
                  : "Location saved. Refresh downloaded field tasks after a correction.",
              );
              void load();
            }}
          />
        </Modal>
      )}
      {cityFix && (
        <Modal
          title={locale === "ar" ? "تصحيح مدينة الموقع" : "Correct location city"}
          close={() => {
            if (!busy) setCityFix(null);
          }}
          closeLabel={t.close}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setFormError("");
              try {
                await api("locations/city", {
                  faceId: cityFix.id,
                  city: cityName,
                  reason: cityReason,
                });
                setCityFix(null);
                setToast(locale === "ar" ? "تم تصحيح المدينة وحفظ السجل." : "City corrected and recorded in history.");
                await load();
              } catch (error) {
                setFormError(localizeError((error as Error).message, isAr));
              } finally {
                setBusy(false);
              }
            }}
          >
            <p>
              <bdi>{cityFix.code}</bdi> · {locale === "ar" ? "الأصلي" : "Original"}:{" "}
              <bdi>{cityFix.city_label}</bdi>
            </p>
            <label>
              {locale === "ar" ? "المدينة الصحيحة" : "Correct city"}
              <input
                value={cityName}
                onChange={(e) => setCityName(e.target.value)}
                maxLength={120}
                required
                disabled={busy}
              />
            </label>
            <label>
              {locale === "ar" ? "السبب (١٠ أحرف على الأقل)" : "Reason (at least 10 characters)"}
              <textarea
                value={cityReason}
                onChange={(e) => setCityReason(e.target.value)}
                minLength={10}
                maxLength={1000}
                required
                disabled={busy}
              />
            </label>
            {formError && (
              <div className="notice danger" role="alert">
                {formError}
              </div>
            )}
            <div className="modal-actions">
              <button className="secondary" type="button" disabled={busy} onClick={() => setCityFix(null)}>
                {t.cancel}
              </button>
              <button className="primary" type="submit" disabled={busy}>
                {busy ? <LoaderCircle className="spin" size={16} /> : null}
                {locale === "ar" ? "حفظ التصحيح" : "Save correction"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {renameCityFrom && (
        <Modal
          title={locale === "ar" ? "إعادة تسمية المدينة" : "Rename city"}
          close={() => {
            if (!busy) setRenameCityFrom(null);
          }}
          closeLabel={t.close}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setFormError("");
              try {
                const result = await api<{ sites: number; to: string }>("locations/rename-city", {
                  from: renameCityFrom,
                  to: cityName,
                  reason: cityReason,
                });
                setRenameCityFrom(null);
                setCity("");
                setToast(
                  locale === "ar"
                    ? `تمت إعادة تسمية ${result.sites} موقعاً إلى ${result.to}.`
                    : `${result.sites} sites renamed to ${result.to}.`,
                );
                await load();
              } catch (error) {
                setFormError(localizeError((error as Error).message, isAr));
              } finally {
                setBusy(false);
              }
            }}
          >
            <p className="muted">
              {locale === "ar"
                ? "تتغير المدينة لكل المواقع التي تحمل هذا الاسم. يبقى الاسم الأصلي في السجل مع السبب."
                : "Every site with this city name changes. The original name stays on record with your reason."}
            </p>
            <p>
              <bdi>{cityLabel(renameCityFrom, isAr)}</bdi> ·{" "}
              {faces.filter((f) => f.city === renameCityFrom).length}{" "}
              {locale === "ar" ? "موقعاً" : "sites"}
            </p>
            <label>
              {locale === "ar" ? "الاسم الجديد" : "New name"}
              <input
                value={cityName}
                onChange={(e) => setCityName(e.target.value)}
                maxLength={120}
                required
                disabled={busy}
              />
            </label>
            <label>
              {locale === "ar" ? "السبب" : "Reason"}
              <textarea
                value={cityReason}
                onChange={(e) => setCityReason(e.target.value)}
                minLength={10}
                maxLength={1000}
                required
                disabled={busy}
              />
            </label>
            {formError && (
              <div className="notice danger" role="alert">
                {formError}
              </div>
            )}
            <div className="modal-actions">
              <button className="secondary" type="button" disabled={busy} onClick={() => setRenameCityFrom(null)}>
                {t.cancel}
              </button>
              <button className="primary" type="submit" disabled={busy}>
                {busy ? <LoaderCircle className="spin" size={16} /> : null}
                {locale === "ar" ? "إعادة التسمية" : "Rename city"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {moveCityFrom && (
        <Modal
          title={locale === "ar" ? "نقل زيارات المدينة" : "Move city visits"}
          close={() => {
            if (!busy) setMoveCityFrom(null);
          }}
          closeLabel={t.close}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              // A partial list would move only some of the city's visits: refuse rather than move part of it.
              if (cityMovableTruncated) return;
              setBusy(true);
              setFormError("");
              try {
                // A whole city can hold more visits than one request accepts, so the runner sends batches of 200,
                // pausing for an authenticator code if the 15-minute window passes mid-run. Resending is safe here.
                const state = createBulkOperation<MoveCityParams>(sessionStorage, {
                  kind: "move-city",
                  userId: actor.id,
                  params: { workerId: moveWorker },
                  items: cityMovable.map((t) => t.assignment_id),
                  batchSize: moveCityOperation().batchSize,
                });
                const s = await runMoveCity(state as BulkState<MoveCityParams, MoveCityResult>);
                const { moved, kept } = moveCityTotals(s.results, s.resultsReconciled);
                await finishBulk(s, () => {
                setMoveCityFrom(null);
                setToast(
                  kept
                    ? locale === "ar"
                      ? `نُقلت ${moved} زيارة. بقيت ${kept} مع الموظف السابق لأن العمل عليها بدأ.`
                      : `${moved} visits moved. ${kept} stayed with the previous worker because work had started.`
                    : locale === "ar"
                      ? `نُقلت ${moved} زيارة.`
                      : `${moved} visits moved.`,
                );
                });
              } catch (error) {
                setFormError(localizeError((error as Error).message, isAr));
              } finally {
                setBusy(false);
              }
            }}
          >
            <p className="muted">
              {locale === "ar"
                ? "تبقى اللوحات وتواريخ الاستحقاق كما هي. أي زيارة بدأ العمل عليها أو أُرسلت تبقى مع صاحبها."
                : "The sites and due dates stay the same. Any visit already started or submitted stays with the worker who did the work."}
            </p>
            <p>
              <bdi>{cityLabel(moveCityFrom, isAr)}</bdi> · {cityMovable.length}{" "}
              {locale === "ar" ? "زيارة قابلة للنقل" : "visits that can move"}
            </p>
            {cityMovableTruncated && (
              <div className="notice warning" role="alert">
                {locale === "ar"
                  ? `في هذه المدينة أكثر من ${cityMovable.length} زيارة مفتوحة، وهو أقصى عدد يمكن نقله دفعة واحدة. لم يُنقل شيء. انقل الزيارات حسب الموظف أو واحدة تلو الأخرى، أو اطلب المساعدة من الدعم الفني.`
                  : `This city has more than ${cityMovable.length} open visits, the most that can be moved at once. Nothing has been moved. Move visits by worker or one at a time, or ask support for help.`}
              </div>
            )}
            <label>
              {locale === "ar" ? "الموظف الجديد" : "New worker"}
              <select
                aria-label={locale === "ar" ? "الموظف الجديد" : "New worker"}
                value={moveWorker}
                onChange={(e) => setMoveWorker(e.target.value)}
                required
                disabled={busy}
              >
                <option value="" disabled>
                  {t.selectWorker}
                </option>
                {workers.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
            {formError && (
              <div className="notice danger" role="alert">
                {formError}
              </div>
            )}
            <div className="modal-actions">
              <button className="secondary" type="button" disabled={busy} onClick={() => setMoveCityFrom(null)}>
                {t.cancel}
              </button>
              <button className="primary" type="submit" disabled={busy || cityMovableTruncated}>
                {busy ? <LoaderCircle className="spin" size={16} /> : null}
                {locale === "ar" ? "نقل الزيارات" : "Move visits"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {moveTask && (
        <Modal
          title={
            locale === "ar" ? "نقل الزيارة إلى موظف آخر" : "Move visit to another worker"
          }
          close={() => {
            if (!busy) setMoveTask(null);
          }}
          closeLabel={t.close}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setFormError("");
              try {
                await api("assignments/reassign", {
                  assignmentId: moveTask.assignment_id,
                  workerId: moveWorker,
                });
                setMoveTask(null);
                setDetail(null);
                setToast(
                  locale === "ar"
                    ? "تم نقل الزيارة."
                    : "Visit moved to the other worker.",
                );
                await load();
              } catch (error) {
                setFormError(localizeError((error as Error).message, isAr));
              } finally {
                setBusy(false);
              }
            }}
          >
            <p className="muted">
              {locale === "ar"
                ? "تبقى اللوحة وتاريخ الاستحقاق كما هما. ينتهي أي استثناء موقع ممنوح للموظف السابق، ولا يعود بإمكانه فتح هذه الزيارة."
                : "The site and the due date stay the same. Any location exception granted to the previous worker ends, and they can no longer open this visit."}
            </p>
            <p>
              <bdi>{moveTask.code}</bdi> · {moveTask.worker_name}
            </p>
            <label>
              {locale === "ar" ? "الموظف الجديد" : "New worker"}
              <select
                aria-label={locale === "ar" ? "الموظف الجديد" : "New worker"}
                value={moveWorker}
                onChange={(e) => setMoveWorker(e.target.value)}
                required
                disabled={busy}
              >
                <option value="" disabled>
                  {t.selectWorker}
                </option>
                {workers
                  .filter((w) => w.id !== moveTask.worker_id)
                  .map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
              </select>
            </label>
            {formError && (
              <div className="notice danger" role="alert">
                {formError}
              </div>
            )}
            <div className="modal-actions">
              <button
                className="secondary"
                type="button"
                disabled={busy}
                onClick={() => setMoveTask(null)}
              >
                {t.cancel}
              </button>
              <button className="primary" type="submit" disabled={busy}>
                {busy ? <LoaderCircle className="spin" size={16} /> : null}
                {locale === "ar" ? "نقل الزيارة" : "Move visit"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {exceptionTask && (
        <Modal
          title={
            locale === "ar"
              ? "استثناء موقع بإذن المشرف"
              : "Supervisor location exception"
          }
          close={() => {
            if (!busy) setExceptionTask(null);
          }}
          closeLabel={t.close}
        >
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setFormError("");
              try {
                await api("locations/exceptions", {
                  assignmentId: exceptionTask.assignment_id,
                  assignmentVersion: exceptionTask.version,
                  reason: exceptionReason,
                });
                setExceptionTask(null);
                setDetail(null);
                setToast(
                  locale === "ar"
                    ? "تم تسجيل استثناء الموقع."
                    : "Location exception recorded.",
                );
                await load();
              } catch (error) {
                setFormError(localizeError((error as Error).message, isAr));
              } finally {
                setBusy(false);
              }
            }}
          >
            <p className="muted">
              {locale === "ar"
                ? "يسمح هذا باستثناء فحوص الموقع لهذه النسخة من المهمة لمدة ٢٤ ساعة. تبقى مراجعة الصور والتحقق البشري إلزاميين."
                : "This authorizes a location exception for this assignment version for 24 hours. Photo checks and human review remain required."}
            </p>
            <p>
              <bdi>{exceptionTask.code}</bdi> · {exceptionTask.worker_name}
            </p>
            <label>
              {locale === "ar"
                ? "السبب (١٠ أحرف على الأقل)"
                : "Reason (at least 10 characters)"}
              <textarea
                value={exceptionReason}
                onChange={(e) => setExceptionReason(e.target.value)}
                minLength={10}
                maxLength={1000}
                required
                disabled={busy}
              />
            </label>
            {formError && (
              <div className="notice danger" role="alert">
                {formError}
              </div>
            )}
            <div className="modal-actions">
              <button
                className="secondary"
                type="button"
                disabled={busy}
                onClick={() => setExceptionTask(null)}
              >
                {t.cancel}
              </button>
              <button className="primary" type="submit" disabled={busy}>
                {busy ? <LoaderCircle className="spin" size={16} /> : null}
                {locale === "ar" ? "تسجيل الاستثناء" : "Record exception"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {modal && (
        <Modal
          title={modal === "import" ? t.import : t.newAssignment}
          close={() => {
            if (!busy) closeModal();
          }}
          closeLabel={t.close}
        >
          {modal === "import" ? (
            <>
              <p className="muted">{t.importIntro}</p>
              <a
                className="text-button"
                href="/inventory-template.csv"
                download
              >
                <ArrowDownToLine size={16} />
                {locale === "ar" ? "تحميل قالب CSV" : "Download CSV template"}
              </a>
              <label className="file-input">
                <Upload size={25} />
                <strong>
                  {locale === "ar" ? "اختر ملف CSV" : "Choose a CSV file"}
                </strong>
                <span>{isAr ? "UTF-8 · ١٠٠٠ صف كحد أقصى · ١ ميغابايت" : "UTF-8 · 1,000 rows maximum · 1 MB"}</span>
                <input
                  aria-label={isAr ? "ملف CSV" : "CSV file"}
                  type="file"
                  accept=".csv,text/csv"
                  disabled={busy}
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    setFormError("");
                    setPreview(null);
                    if (file.size > 1000000) {
                      setFormError(isAr ? "حجم الملف أكبر من ١ ميغابايت." : "File exceeds 1 MB");
                      return;
                    }
                    setCsv(await file.text());
                    setFileName(file.name);
                  }}
                />
              </label>
              <label>
                {locale === "ar"
                  ? "أو الصق محتوى CSV"
                  : "Or paste CSV contents"}
                <textarea
                  aria-label={isAr ? "محتوى CSV" : "CSV contents"}
                  rows={5}
                  value={csv}
                  disabled={busy}
                  onChange={(e) => {
                    setCsv(e.target.value);
                    setPreview(null);
                  }}
                  placeholder="code,structure_code,city,zone,latitude,longitude,uncertainty_m,orientation"
                  dir="ltr"
                />
              </label>
              {preview && (
                <div className="preview-result" role="status">
                  <strong>
                    {preview.rows.length}{" "}
                    {locale === "ar" ? "صف صالح" : "valid rows"} ·{" "}
                    {preview.errors.length} {locale === "ar" ? "خطأ" : "errors"}
                  </strong>
                  {preview.errors.length > 0 && (
                    <ul>
                      {preview.errors.map((e, i) => (
                        <li key={i}>
                          {isAr ? `الصف ${e.row}: ${rowErrorAr(e.message)}` : `Row ${e.row}: ${e.message}`}
                        </li>
                      ))}
                    </ul>
                  )}
                  {preview.rows.slice(0, 5).map((r) => (
                    <div className="preview-row" key={r.code}>
                      <bdi>{r.code}</bdi>
                      <span>{cityLabel(r.city, isAr)}</span>
                      <bdi>
                        {r.latitude}, {r.longitude}
                      </bdi>
                    </div>
                  ))}
                  {preview.rows.length > 5 && (
                    <small>+ {preview.rows.length - 5} {isAr ? "صفوف أخرى" : "rows"}</small>
                  )}
                </div>
              )}
              {formError && (
                <div className="notice danger" role="alert">
                  {formError}
                </div>
              )}
              <div className="modal-actions">
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={closeModal}
                >
                  {t.cancel}
                </button>
                {preview && !preview.errors.length ? (
                  <button
                    className="primary"
                    disabled={busy || !preview.rows.length}
                    onClick={() => void commit()}
                  >
                    {busy ? (
                      <LoaderCircle className="spin" size={16} />
                    ) : (
                      <Check size={16} />
                    )}{" "}
                    {t.commit}
                  </button>
                ) : (
                  <button
                    className="primary"
                    disabled={busy || !csv}
                    onClick={() => void validate()}
                  >
                    {busy && <LoaderCircle className="spin" size={16} />}{" "}
                    {t.preview}
                  </button>
                )}
              </div>
            </>
          ) : (
            <form onSubmit={createAssignment}>
              <p className="muted">
                {assignCity
                  ? locale === "ar"
                    ? `كل المواقع غير المكلّفة في ${cityLabel(assignCity, true)}: ${selected.length}`
                    : `All ${selected.length} unassigned sites in ${assignCity}`
                  : `${selected.length} ${t.selected}`}
              </p>
              {assignProgress && (
                <p className="muted" role="status">
                  {assignProgress}
                </p>
              )}
              {!workers.length && (
                <div className="notice warning">
                  {locale === "ar"
                    ? "يجب إنشاء حساب موظف نشط أولاً."
                    : "Provision an active worker account before assigning visits."}
                </div>
              )}
              <label>
                {t.worker}
                <select
                  name="worker"
                  aria-label={t.worker}
                  required
                  defaultValue=""
                >
                  <option value="" disabled>
                    {t.selectWorker}
                  </option>
                  {workers.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t.due}
                <input name="due" type="date" required />
              </label>
              {formError && (
                <div className="notice danger" role="alert">
                  {formError}
                </div>
              )}
              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={closeModal}
                >
                  {t.cancel}
                </button>
                <button className="primary" disabled={busy || !workers.length}>
                  {busy && <LoaderCircle className="spin" size={16} />}{" "}
                  {t.assign}
                </button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </div>
  );
}
function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div className="empty-state">
      <PanelsTopLeft size={30} />
      <h3>{title}</h3>
      {text && <p>{text}</p>}
    </div>
  );
}
function Modal({
  title,
  close,
  closeLabel,
  children,
}: {
  title: string;
  close: () => void;
  closeLabel: string;
  children: React.ReactNode;
}) {
  const closeRef = useRef(close);
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    closeRef.current = close;
  }, [close]);
  useEffect(() => {
    const active = document.activeElement as HTMLElement;
    dialogRef.current?.querySelector<HTMLElement>("button")?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    document.addEventListener("keydown", key);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", key);
      document.body.style.overflow = "";
      active?.focus();
    };
  }, []);
  return (
    <div className="modal-backdrop">
      <dialog
        open
        aria-modal="true"
        aria-labelledby="modal-title"
        ref={dialogRef}
        onKeyDown={(e) => {
          if (e.key !== "Tab") return;
          const items = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>(
              "button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href]",
            ),
          );
          const first = items[0],
            last = items.at(-1);
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
        }}
      >
        <div className="modal-heading">
          <h2 id="modal-title">{title}</h2>
          <button
            className="icon-button"
            aria-label={closeLabel}
            onClick={close}
          >
            <X size={20} />
          </button>
        </div>
        {children}
      </dialog>
    </div>
  );
}
