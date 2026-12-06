"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ShieldCheck, X } from "lucide-react";
import { localeDirection } from "@ibvs/domain";

// Step-up re-verification prompt (IBVS-007). Sensitive changes need a second factor in the last 15 minutes.
// When that window has passed, the administrator enters a current authenticator code (or a one-time backup
// code) here instead of signing out, and the work in progress carries on. The server decides everything:
// this dialog only sends the code to POST /api/security/step-up and reports the answer.

type Locale = "en" | "ar";
type Method = "totp" | "backup_code";
type ErrorKey = "" | "badCode" | "badBackup" | "rateLimited" | "locked" | "signIn" | "offline" | "failed";

const words = {
  en: {
    title: "Confirm it's you",
    intro: "For your security, changes need an authenticator code from the last 15 minutes. Enter a current code to continue. Your work so far is kept.",
    authenticatorCode: "Authenticator code",
    backupCode: "Backup code",
    useBackup: "Use a backup code instead",
    useAuthenticator: "Use an authenticator code instead",
    backupNote: "Each backup code works once.",
    verify: "Verify and continue",
    verifying: "Checking…",
    cancel: "Not now",
    close: "Close",
    signIn: "Sign in again",
    errors: {
      badCode: "That code is not valid. Check the code in your authenticator app and try again.",
      badBackup: "That backup code is not valid or was already used.",
      rateLimited: "Too many attempts. Wait a minute and try again.",
      locked: "Too many incorrect codes. Wait 15 minutes, or sign out and sign in again.",
      signIn: "Your session needs a full sign-in. Your progress is saved in this tab and continues after you sign in.",
      offline: "Connection unavailable. Try again.",
      failed: "The code could not be checked. Try again.",
    },
  },
  ar: {
    title: "تأكيد هويتك",
    intro: "لحماية حسابك، تتطلب التغييرات رمز مصادقة خلال آخر ١٥ دقيقة. أدخل رمزاً حالياً للمتابعة. يبقى ما أنجزته محفوظاً.",
    authenticatorCode: "رمز تطبيق المصادقة",
    backupCode: "رمز احتياطي",
    useBackup: "استخدم رمزاً احتياطياً بدلاً من ذلك",
    useAuthenticator: "استخدم رمز تطبيق المصادقة بدلاً من ذلك",
    backupNote: "يعمل كل رمز احتياطي مرة واحدة فقط.",
    verify: "تحقّق وتابع",
    verifying: "جارٍ التحقق…",
    cancel: "ليس الآن",
    close: "إغلاق",
    signIn: "سجّل الدخول مرة أخرى",
    errors: {
      badCode: "هذا الرمز غير صالح. تحقّق من الرمز في تطبيق المصادقة وحاول مرة أخرى.",
      badBackup: "هذا الرمز الاحتياطي غير صالح أو استُخدم من قبل.",
      rateLimited: "محاولات كثيرة. انتظر دقيقة ثم حاول مرة أخرى.",
      locked: "رموز غير صحيحة كثيرة. انتظر ١٥ دقيقة، أو سجّل الخروج ثم سجّل الدخول مرة أخرى.",
      signIn: "تحتاج جلستك إلى تسجيل دخول كامل. تقدّمك محفوظ في هذا التبويب ويستمر بعد تسجيل الدخول.",
      offline: "الاتصال غير متاح. حاول مرة أخرى.",
      failed: "تعذّر التحقق من الرمز. حاول مرة أخرى.",
    },
  },
} as const;

export type StepUpDialogProps = {
  locale: Locale;
  // Called after the server accepted a code. The sensitive window is refreshed for this session.
  onVerified: () => void;
  // Called when the administrator closes the dialog without verifying.
  onCancel: () => void;
  // Where "Sign in again" goes when the session itself needs a full sign-in. Default /sign-in?reauth=1.
  signInHref?: string;
  // For tests. Defaults to the browser's fetch.
  fetchImpl?: typeof fetch;
};

export function StepUpDialog({ locale, onVerified, onCancel, signInHref = "/sign-in?reauth=1", fetchImpl }: StepUpDialogProps) {
  const t = words[locale];
  const dir = localeDirection(locale);
  const titleId = useId();
  const introId = useId();
  const errorId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [method, setMethod] = useState<Method>("totp");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorKey>("");
  const cancelRef = useRef(onCancel);
  useEffect(() => {
    cancelRef.current = onCancel;
  }, [onCancel]);

  // Focus the code field on open, and give focus back to where it was on close.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => previous?.focus?.();
  }, []);
  useEffect(() => {
    inputRef.current?.focus();
  }, [method]);

  const close = () => {
    if (!busy) cancelRef.current();
  };

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await (fetchImpl ?? fetch)("/api/security/step-up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, code }),
        cache: "no-store",
        credentials: "same-origin",
      });
      const data = (await response.json().catch(() => null)) as { code?: string } | null;
      if (response.ok) {
        setCode("");
        onVerified();
        return;
      }
      setCode("");
      if (response.status === 401 || data?.code === "MFA_REAUTH_REQUIRED" || data?.code === "MFA_SETUP_REQUIRED" || data?.code === "MFA_STATE_MISSING")
        setError("signIn");
      else if (data?.code === "STEP_UP_LOCKED") setError("locked");
      else if (response.status === 429) setError("rateLimited");
      else if (response.status === 422) setError(method === "totp" ? "badCode" : "badBackup");
      else setError("failed");
    } catch {
      setError("offline");
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  }

  const dialog = (
    <div className="modal-backdrop">
      <dialog
        open
        ref={dialogRef}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={introId}
        dir={dir}
        lang={locale}
        onKeyDown={(e) => {
          // Keep keys inside this dialog: a dialog underneath must not close or move focus.
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            e.nativeEvent.stopPropagation();
            close();
            return;
          }
          if (e.key !== "Tab") return;
          const items = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),a[href]"),
          );
          const first = items[0];
          const last = items.at(-1);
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
          <h2 id={titleId}>
            <ShieldCheck size={20} aria-hidden="true" style={{ verticalAlign: "middle", marginInlineEnd: 8 }} />
            {t.title}
          </h2>
          <button type="button" className="icon-button" aria-label={t.close} onClick={close} disabled={busy}>
            <X size={20} />
          </button>
        </div>
        <p id={introId} className="muted">
          {t.intro}
        </p>
        {error && (
          <div id={errorId} className="notice danger" role="alert">
            {t.errors[error]}
            {error === "signIn" && (
              <button
                type="button"
                className="text-button"
                onClick={async () => {
                  // End this session first, so the sign-in page asks for the password and authenticator code.
                  await (fetchImpl ?? fetch)("/api/auth/sign-out", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: "{}",
                    credentials: "same-origin",
                  }).catch(() => null);
                  location.assign(signInHref);
                }}
              >
                {t.signIn}
              </button>
            )}
          </div>
        )}
        <form onSubmit={submit} noValidate={false}>
          <label>
            {method === "totp" ? t.authenticatorCode : t.backupCode}
            <input
              ref={inputRef}
              name="code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
              disabled={busy}
              dir="ltr"
              autoComplete="one-time-code"
              spellCheck={false}
              autoCapitalize="off"
              {...(method === "totp"
                ? { inputMode: "numeric" as const, pattern: "[0-9 ]{6,7}", maxLength: 7 }
                : { inputMode: "text" as const, maxLength: 64 })}
              aria-invalid={error === "badCode" || error === "badBackup" ? true : undefined}
              aria-describedby={error ? errorId : undefined}
            />
          </label>
          {method === "backup_code" && <p className="muted">{t.backupNote}</p>}
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={() => {
              setMethod(method === "totp" ? "backup_code" : "totp");
              setCode("");
              setError("");
            }}
          >
            {method === "totp" ? t.useBackup : t.useAuthenticator}
          </button>
          <div className="modal-actions">
            <button type="button" className="secondary" onClick={close} disabled={busy}>
              {t.cancel}
            </button>
            <button type="submit" className="primary" disabled={busy || !code.trim()} aria-busy={busy || undefined}>
              {busy ? t.verifying : t.verify}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
  // Above any dialog already open, outside its focus trap.
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}

// Promise-style prompt for the bulk runner: requestStepUp() opens the dialog and resolves true once the
// server accepted a code, or false if the administrator cancelled. Render stepUpDialog once in the page.
export function useStepUpPrompt(locale: Locale) {
  // Only one prompt at a time: a second request while it is open shares the answer of the first.
  const waiters = useRef<((verified: boolean) => void)[]>([]);
  const [open, setOpen] = useState(false);
  const requestStepUp = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        waiters.current.push(resolve);
        setOpen(true);
      }),
    [],
  );
  const finish = useCallback((verified: boolean) => {
    const list = waiters.current;
    waiters.current = [];
    setOpen(false);
    for (const resolve of list) resolve(verified);
  }, []);
  // A page that goes away answers "not verified", so a waiting run pauses (its progress is saved).
  useEffect(() => () => finish(false), [finish]);
  const stepUpDialog = open ? (
    <StepUpDialog locale={locale} onVerified={() => finish(true)} onCancel={() => finish(false)} />
  ) : null;
  return { requestStepUp, stepUpDialog };
}
