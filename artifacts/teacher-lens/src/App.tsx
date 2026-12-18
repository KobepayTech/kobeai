import {CameraTools, Preview} from "./CameraTools";
import {difference, quality, sample, type Sample} from "./paperVision";
import { useServerConnection } from "./serverConnection";
import { Connections } from "./Connections";
import { TeacherWorkspace, type PaperReview } from "./TeacherWorkspace";
import { assertRoom, discardFrame, enqueueFrame, ownerKey, retryFrames, retryNow, settled, startUploads, useUploadQueue } from "./uploadQueue";
import { useCamera } from "./camera";
import { captureGlasses, GlassesControl, speakThroughGlasses } from "./glasses";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// ---------------------------------------------------------------------------
// KobeAI Lens — a phone/glasses PWA for the teacher.
//
// Two modes:
//   Lookup      — teacher looks at a student, taps the shutter, and the
//                 phone speaks a whisper through the connected earbud
//                 ("Asha. Last Biology: 92 percent. Weak in Newton's laws.")
//   Mark paper  — teacher grades a paper. On shutter, a sheet slides up
//                 with an editable list of items (question → student
//                 answer → correct/wrong). "Send to K9" submits.
//
// The camera streams via getUserMedia. Actual face-recognition / OCR
// happens server-side on the K9 GPU box; this client just captures a
// frame and posts JSON with whatever the teacher typed.
//
// Login is a one-time teacher email + password, cached in localStorage.
// Kept intentionally minimal — everything about lens style + workflow is
// the point, not auth chrome.
// ---------------------------------------------------------------------------

const DEFAULT_API_BASE =
  (import.meta.env.VITE_KOBEAI_API_BASE as string | undefined) ?? "";

type Mode = "lookup" | "mark";

type StoredAuth = {
  api_base: string;
  token: string;
  teacher_name: string;
};

function loadAuth(): StoredAuth | null {
  try {
    const raw = localStorage.getItem("k9-lens.auth");
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.token && parsed?.api_base) return parsed as StoredAuth;
    return null;
  } catch {
    return null;
  }
}

function saveAuth(a: StoredAuth): void {
  localStorage.setItem("k9-lens.auth", JSON.stringify(a));
}

function clearAuth(): void {
  localStorage.removeItem("k9-lens.auth");
}

async function apiPost<T>(auth: StoredAuth, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${auth.api_base}/api${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${auth.token}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text().catch(() => "")}`);
  return res.json();
}

async function apiGet<T>(auth: StoredAuth, path: string): Promise<T | null> {
  const res = await fetch(`${auth.api_base}/api${path}`, {
    headers: { authorization: `Bearer ${auth.token}` },
  });
  if (res.status === 204) return null;
  if (!res.ok) return null;
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// TTS whisper: use the platform SpeechSynthesis so the phone speaks
// through whatever audio output the OS is routed to (a paired earbud in
// practice). Falls back gracefully on browsers without support.
// ---------------------------------------------------------------------------
function speak(text: string): void {
  if (speakThroughGlasses(text)) return;
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.05;
  u.pitch = 1.0;
  u.volume = 1.0;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}

// ---------------------------------------------------------------------------
// Setup screen — one-time login. Uses the existing /v1/auth/teacher/login.
// ---------------------------------------------------------------------------
function Setup({ onReady, initialServer }: { onReady: (a: StoredAuth) => void; initialServer: string }) {
  const [apiBase, setApiBase] = useState(initialServer || DEFAULT_API_BASE);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const login = async () => {
    setErr(null);
    setBusy(true);
    try {
      const base = apiBase.replace(/\/$/, "") || window.location.origin;
      const parsed = new URL(base);
      if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("Enter a valid school server address without credentials, query or fragment.");
      if (window.KobeNative && parsed.protocol !== "https:") throw new Error("The Android app requires your school server’s HTTPS address.");
      const res = await fetch(`${base}/api/v1/auth/teacher/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text().catch(() => "")}`);
      const body = await res.json();
      const auth: StoredAuth = {
        api_base: base,
        token: body.access_token,
        teacher_name: body.teacher_name ?? "Teacher",
      };
      saveAuth(auth);
      onReady(auth);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="setup">
      <div className="setup-brand"><span className="setup-logo">K9</span><span>K9 <small>FOR TEACHERS</small></span></div>
      <div className="setup-welcome">
        <span className="setup-eyebrow">WELCOME BACK</span>
        <h1>Make every lesson count.</h1>
        <p>Sign in to your school to capture papers, review results and support your students.</p>
      </div>
      <div className="setup-form">
        <label htmlFor="school-server">School server</label>
        <input id="school-server" value={apiBase} onChange={(e) => setApiBase(e.target.value)} placeholder="https://your-school.example" autoComplete="url" />
        <label htmlFor="teacher-email">Email address</label>
        <input id="teacher-email" value={email} onChange={(e) => setEmail(e.target.value)} type="email" autoComplete="username" placeholder="teacher@school.ac.tz" />
        <label htmlFor="teacher-password">Password</label>
        <input id="teacher-password" value={password} onChange={(e) => setPassword(e.target.value)} type="password" autoComplete="current-password" placeholder="Your password" />
        {err && <p role="alert" className="setup-error">{err}</p>}
        <button className="setup-btn" onClick={login} disabled={busy}>{busy ? "Signing in…" : "Continue to K9 →"}</button>
      </div>
      <p className="setup-footer">Your school information stays on your school server.</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Wake-word listener. Uses webkitSpeechRecognition (Chromium; iOS Safari
// exposes it under a vendor prefix). Falls back silently on unsupported
// browsers — the shutter still works. Only trigger on the word "Kobe".
// ---------------------------------------------------------------------------
type WakeWordOptions = { enabled: boolean; onFire: (phrase:string) => void };
function useWakeWord({ enabled, onFire }: WakeWordOptions) {
  const callback=useRef(onFire);
  callback.current=onFire;
  useEffect(() => {
    if (!enabled) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anyWindow = window as any;
    const SR = anyWindow.SpeechRecognition ?? anyWindow.webkitSpeechRecognition;
    if (!SR) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rec: any = new SR();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = "en-US";
    let stopped = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rec.onresult = (ev: any) => {
      for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
        const t = (ev.results[i]?.[0]?.transcript ?? "").toLowerCase().trim();
        if (!t) continue;
        if (/\bk9\b/.test(t) || /\bkay nine\b/.test(t) || /\bk nine\b/.test(t) || /\bkobe\b/.test(t) || /\bcoby\b/.test(t) || /\bkobey\b/.test(t)) {
          callback.current(t);
          break;
        }
      }
    };
    rec.onerror = (e: {error:string}) => {
      if (["not-allowed","service-not-allowed","audio-capture"].includes(e.error)) {
        stopped=true; callback.current("unavailable");
      }
    };
    rec.onend = () => {
      // Chrome kills continuous recognition after ~60s. Restart while enabled.
      if (!stopped && enabled) {
        try {
          rec.start();
        } catch {
          /* ignore */
        }
      }
    };
    try {
      rec.start();
    } catch {
      /* already started or not permitted */
    }
    return () => {
      stopped = true;
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    };
  }, [enabled]);
}

// ---------------------------------------------------------------------------
// Whisper poll — drains /v1/teacher-lens/whisper/next every couple of
// seconds and speaks each one. Session-scoped so a different phone on
// the same account doesn't intercept another teacher's whispers.
// ---------------------------------------------------------------------------
function useWhisperPoll(auth: StoredAuth, sessionId: number | null) {
  useEffect(() => {
    if (sessionId == null) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await apiGet<{ whisper: { text: string } }>(
          auth,
          `/v1/teacher-lens/whisper/next?session_id=${sessionId}`,
        );
        if (!cancelled && res?.whisper?.text) speak(res.whisper.text);
      } catch {
        // ignore — next tick retries
      }
    };
    const t = setInterval(tick, 2000);
    tick();
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [auth, sessionId]);
}

// ---------------------------------------------------------------------------
// Mode: Lookup
// ---------------------------------------------------------------------------
type StudentBrief = {
  student_code: string;
  student_name: string | null;
  whisper: string;
  profile: {
    topics_strong: string[];
    topics_weak: string[];
    attendance_rate: number | null;
    questions_asked_count: number;
  };
  recent_papers: Array<{
    assessment_title: string | null;
    subject: string | null;
    score_percent: number | null;
    graded_at: string;
  }>;
};

/** `waiting`: the photo is stored on the phone but the server has not accepted it yet. */
type LensUpload = { request_id: number | null; image_key: string | null; waiting: boolean };

type ReadItem = {
  question_number: number;
  question_text: string | null;
  question_topic?: string | null;
  student_answer: string | null;
  expected_answer: string | null;
  is_correct: boolean | null;
  marks_awarded: number | null;
  marks_possible: number | null;
};

/** A lens frame request as the K9 worker left it (GET /v1/teacher-lens/frame/:id). */
type LensResult = {
  id: number;
  status: "pending" | "in_progress" | "completed" | "failed" | "cancelled";
  kind: string;
  response: null | {
    student_code?: string | null;
    student_name?: string | null;
    hint?: string;
    note?: string;
    items?: ReadItem[];
    total_marks_awarded?: number | null;
  };
};

function LookupPanel({
  auth,
  sessionId,
  onClose,
  brief,
}: {
  auth: StoredAuth;
  sessionId: number | null;
  onClose: () => void;
  brief: StudentBrief | null;
}) {
  if (!brief) return null;
  return (
    <div className="lens-sheet" onClick={onClose}>
      <div className="lens-sheet-body" onClick={(e) => e.stopPropagation()}>
        <h2>{brief.student_name ?? brief.student_code}</h2>
        <p style={{ color: "var(--brand-green)", marginBottom: 12 }}>{brief.whisper}</p>
        <div className="lens-pill-row">
          {brief.profile.topics_strong.map((t) => (
            <span key={"s-" + t} className="lens-pill lens-pill-strong">Strong · {t}</span>
          ))}
          {brief.profile.topics_weak.map((t) => (
            <span key={"w-" + t} className="lens-pill lens-pill-weak">Weak · {t}</span>
          ))}
          {brief.profile.attendance_rate != null && (
            <span className="lens-pill lens-pill-strong">Attendance {brief.profile.attendance_rate}%</span>
          )}
        </div>
        {brief.recent_papers.length > 0 && (
          <>
            <p style={{ color: "var(--brand-muted)", fontSize: 12, marginBottom: 6, marginTop: 8 }}>Recent papers</p>
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
              {brief.recent_papers.slice(0, 5).map((p, i) => (
                <li
                  key={i}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    padding: "8px 0",
                    borderBottom: "1px solid var(--brand-card-border)",
                    fontSize: 14,
                  }}
                >
                  <span>
                    {p.assessment_title ?? "Untitled paper"}
                    {p.subject && (
                      <span style={{ color: "var(--brand-muted)", marginLeft: 6 }}>· {p.subject}</span>
                    )}
                  </span>
                  <span
                    style={{
                      fontWeight: 700,
                      color:
                        (p.score_percent ?? 0) >= 80
                          ? "var(--brand-green)"
                          : (p.score_percent ?? 0) >= 60
                            ? "var(--brand-warn)"
                            : "var(--brand-danger)",
                    }}
                  >
                    {p.score_percent ?? "—"}%
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="mark-actions">
          <button className="mark-primary" onClick={() => { speak(brief.whisper); }}>
            Repeat whisper
          </button>
          <button
            className="mark-ghost"
            onClick={async () => {
              // Ask K9 for a longer summary via the on-prem tutor.
              try {
                const r = await apiPost<{ answer: string }>(auth, "/v1/classroom/ask", {
                  question: `Summarise ${brief.student_name ?? brief.student_code} in three sentences for their teacher.`,
                });
                if (r?.answer) speak(r.answer);
              } catch {
                speak("K9 is offline right now.");
              }
            }}
          >
            Ask K9
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Mode: Mark paper
// ---------------------------------------------------------------------------
type MarkItem = {
  question_number: number;
  question_topic: string;
  student_answer: string;
  expected_answer: string;
  is_correct: boolean | null;
  marks_awarded: string;
  marks_possible: string;
};

const isBlankItem = (it: MarkItem) =>
  !it.student_answer.trim() && !it.expected_answer.trim() && !it.question_topic.trim() && !it.marks_awarded.trim();

function newItem(n: number): MarkItem {
  return {
    question_number: n,
    question_topic: "",
    student_answer: "",
    expected_answer: "",
    is_correct: null,
    marks_awarded: "",
    marks_possible: "",
  };
}

// Exams are set up in the dashboard. Marking against one records the
// student's result live: report card, scoreboard and classroom TV update
// straight away, and the earbud whispers the grade and position.
type LensExam = {
  id: number;
  class_name?: string;
  subject: string;
  title: string;
  kind: "ca" | "terminal";
  total_marks: number;
};

type ExamStudent = { student_id: number; name: string; student_code: string | null; marks: number | null };

type PaperGraded = {
  /** This reading had already been decided; nothing new was recorded. */
  duplicate?: boolean;
  decision?: "confirmed" | "dismissed" | "auto_recorded";
  confirmed_student_code?: string | null;
  summary: { total: number; correct: number; score_percent: number | null };
  result: null | {
    marks: number;
    percent: number;
    exam: LensExam;
    standing: null | {
      school_grade: string;
      necta_grade: string;
      subject_position: number;
      subject_out_of: number;
    };
  };
  curated_notes_generated: number;
  retest: { retest_id: number; items: number } | null;
};

const EXAM_STORAGE_KEY = "k9-lens.exam";

function storedExamId(): number | null {
  try {
    const id = Number(localStorage.getItem(EXAM_STORAGE_KEY));
    return id > 0 ? id : null;
  } catch {
    return null;
  }
}

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
}

function errorDetail(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const start = message.indexOf("{");
  if (start >= 0) {
    try {
      const body = JSON.parse(message.slice(start));
      return body.detail ?? body.error ?? message;
    } catch {
      // not JSON
    }
  }
  return message;
}

function MarkPanel({
  auth,
  sessionId,
  paper,
  review,
  onReviewed,
  onClose,
}: {
  auth: StoredAuth;
  sessionId: number | null;
  /** The photo taken with the shutter, queued for the K9 brain to read. */
  paper: { requestId: number | null; imageKey: string | null };
  /**
   * Set when the sheet is confirming a paper K9 read from a photograph. The
   * teacher then has to choose the student themselves and say so before
   * anything is recorded; what K9 read is shown, never applied.
   */
  review?: PaperReview;
  /** A review was saved or set aside: close and say what happened. */
  onReviewed?: (message: string) => void;
  onClose: () => void;
}) {
  const [exams, setExams] = useState<LensExam[]>([]);
  const [examId, setExamId] = useState<number | null>(() => review?.exam_id ?? storedExamId());
  const [checked, setChecked] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  // K9's own reading of each question, kept so the saved paper records where
  // the teacher's mark differs from it.
  const aiItems = useRef(new Map<number, ReadItem>());
  const [aiStudent, setAiStudent] = useState<{ name: string | null; code: string | null } | null>(
    review ? { name: review.ai.student_name, code: review.ai.student_code } : null,
  );

  useEffect(() => {
    if (!review || !paper.requestId) return;
    let cancelled = false;
    let url: string | null = null;
    fetch(`${auth.api_base}/api/v1/teacher-lens/frame/${paper.requestId}/image`, { headers: { authorization: `Bearer ${auth.token}` } })
      .then((response) => (response.ok ? response.blob() : null))
      .then((blob) => {
        if (!blob || cancelled) return;
        url = URL.createObjectURL(blob);
        setPhoto(url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [auth, paper.requestId, review]);
  const [students, setStudents] = useState<ExamStudent[]>([]);
  const [studentCode, setStudentCode] = useState("");
  const [marksObtained, setMarksObtained] = useState("");
  const [subject, setSubject] = useState("");
  const [assessment, setAssessment] = useState("");
  const [items, setItems] = useState<MarkItem[]>(() => [newItem(1)]);
  const [busy, setBusy] = useState(false);
  const [lastResult, setLastResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const exam = exams.find((e) => e.id === examId) ?? null;

  useEffect(() => {
    let cancelled = false;
    apiGet<{ exams: LensExam[] }>(auth, "/v1/results/exams?status=open").then((r) => {
      if (cancelled) return;
      const list = r?.exams ?? [];
      setExams(list);
      setExamId((id) => (id !== null && list.some((e) => e.id === id) ? id : null));
    });
    return () => {
      cancelled = true;
    };
  }, [auth]);

  const loadStudents = useCallback(
    async (id: number) => {
      const r = await apiGet<{ students: ExamStudent[] }>(auth, `/v1/results/exams/${id}/results`);
      setStudents(r?.students ?? []);
    },
    [auth],
  );

  useEffect(() => {
    try {
      // Reviewing an old paper must not change which exam new photographs are
      // captured for.
      if (review) {
        /* leave the stored exam alone */
      } else if (examId) localStorage.setItem(EXAM_STORAGE_KEY, String(examId));
      else localStorage.removeItem(EXAM_STORAGE_KEY);
    } catch {
      // storage unavailable — the picker still works for this sheet
    }
    if (!review) window.dispatchEvent(new CustomEvent("k9:exam-selected", { detail: examId }));
    setStudents([]);
    if (examId) loadStudents(examId);
  }, [examId, loadStudents, review]);

  // The brain reads the photo in the background; its answers fill the sheet
  // for the teacher to check before saving.
  const [paperImageKey, setPaperImageKey] = useState<string | null>(paper.imageKey);
  const [readState, setReadState] = useState<"none" | "reading" | "read" | "failed">(paper.requestId ? "reading" : "none");
  const [readNote, setReadNote] = useState<string | null>(null);

  useEffect(() => {
    if (!paper.requestId) return;
    let cancelled = false;
    (async () => {
      const deadline = Date.now() + 15 * 60_000;
      while (!cancelled && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const result = await apiGet<LensResult>(auth, `/v1/teacher-lens/frame/${paper.requestId}`);
        if (cancelled) return;
        if (!result || result.status === "pending" || result.status === "in_progress") continue;
        const found = result.status === "completed" ? (result.response?.items ?? []) : [];
        if (found.length === 0) {
          setReadState("failed");
          setReadNote(`K9 couldn't read the paper: ${result.response?.note ?? "no answers found"}`);
          return;
        }
        setItems((prev) =>
          prev.length === 1 && isBlankItem(prev[0]!)
            ? found.map((it, i) => ({
                question_number: it.question_number ?? i + 1,
                question_topic: it.question_topic ?? "",
                student_answer: it.student_answer ?? "",
                expected_answer: it.expected_answer ?? "",
                is_correct: it.is_correct ?? null,
                marks_awarded: it.marks_awarded != null ? String(it.marks_awarded) : "",
                marks_possible: it.marks_possible != null ? String(it.marks_possible) : "",
              }))
            : prev,
        );
        for (const it of found) aiItems.current.set(Number(it.question_number), it);
        // What K9 read about whose paper this is goes on screen as a reading.
        // It is never put in the student field: a name on a page is a guess
        // until the teacher has looked at the paper.
        setAiStudent({ name: result.response?.student_name ?? null, code: result.response?.student_code ?? null });
        const total = result.response?.total_marks_awarded;
        if (total != null) setMarksObtained((marks) => marks || String(total));
        setReadState("read");
        setReadNote(
          `K9 read ${found.length} answer${found.length === 1 ? "" : "s"}` +
            " — check them against the paper before saving.",
        );
        return;
      }
      if (!cancelled) {
        setReadState("failed");
        setReadNote("K9 is taking too long — enter the marks by hand.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [auth, paper.requestId]);

  const patch = (i: number, k: keyof MarkItem, v: MarkItem[keyof MarkItem]) => {
    setItems((prev) => {
      const copy = prev.slice();
      copy[i] = { ...copy[i], [k]: v } as MarkItem;
      return copy;
    });
  };

  const submit = async () => {
    const code = studentCode.trim();
    if (!code) return;
    const filled = items.filter(
      (it) => it.expected_answer.trim() !== "" || it.student_answer.trim() !== "" || it.marks_awarded.trim() !== "",
    );
    const marks = marksObtained.trim();
    for(const row of filled) {
      if(row.is_correct == null) return setError("Choose Right or Wrong for Q"+row.question_number+".");
      const earned=Number(row.marks_awarded), possible=Number(row.marks_possible);
      if ((row.marks_awarded.trim() && (!Number.isInteger(earned)||earned<0)) ||
          (row.marks_possible.trim() && (!Number.isInteger(possible)||possible<=0||earned>possible))) {
        return setError("Check marks and maximum for Q"+row.question_number+".");
      }
    }
    if (exam && marks && (!Number.isFinite(Number(marks)) || Number(marks)<0 || Number(marks)>exam.total_marks))
      return setError("Check the paper total.");
    if(exam && filled.length && filled.every(row=>row.marks_awarded.trim() && row.marks_possible.trim())) {
      const sum=filled.reduce((n,row)=>n+Number(row.marks_awarded),0);
      const max=filled.reduce((n,row)=>n+Number(row.marks_possible),0);
      if(max!==exam.total_marks || (marks && sum!==Number(marks)))
        return setError("Questions add up to "+sum+" / "+max+". Reconcile the exam total before saving.");
    }
    if (filled.length === 0 && !(exam && marks !== "")) {
      speak(exam ? "Enter the marks or add a question first." : "Add at least one question first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const num = (value: string) => (value.trim() === "" ? undefined : Number(value));
      const payload = {
        session_id: sessionId,
        student_code: code,
        exam_id: exam?.id,
        marks_obtained: exam ? num(marks) : undefined,
        subject: exam ? undefined : subject.trim() || undefined,
        assessment_title: exam ? undefined : assessment.trim() || undefined,
        paper_image_key: paperImageKey ?? undefined,
        // Saving a paper K9 read: the server records it once per reading and
        // keeps K9's own reading beside the teacher's choice of student.
        lens_request_id: review ? paper.requestId : undefined,
        items: filled.map(({ marks_awarded, marks_possible, ...it }) => {
          const ai = aiItems.current.get(it.question_number);
          return {
            ...it,
            marks_awarded: num(marks_awarded),
            marks_possible: num(marks_possible),
            ...(ai ? { metadata: { ai_is_correct: ai.is_correct ?? undefined, ai_marks_awarded: ai.marks_awarded ?? undefined } } : {}),
          };
        }),
      };
      const r = await apiPost<PaperGraded>(auth, "/v1/teacher-lens/paper-graded", payload);
      if (review && onReviewed) {
        const name = students.find((s) => s.student_code === code)?.name ?? code;
        onReviewed(
          r.duplicate
            ? r.decision === "dismissed"
              ? "This paper was already set aside. Nothing was recorded."
              : `This paper was already saved${r.confirmed_student_code ? ` for ${r.confirmed_student_code}` : ""}. Nothing was recorded twice.`
            : r.result
              ? `Saved for ${name}: ${r.result.marks}/${r.result.exam.total_marks} (${r.result.percent}%).`
              : `Saved for ${name}: ${r.summary.correct} of ${r.summary.total}.`,
        );
        return;
      }
      if (r.result) {
        // The server whispers the result through the earbud. Keep the sheet
        // open on the same exam so the next paper is one tap away.
        const standing = r.result.standing;
        const name = students.find((s) => s.student_code === code)?.name ?? code;
        setLastResult(
          `${name}: ${r.result.marks}/${r.result.exam.total_marks} (${r.result.percent}%)` +
            (standing
              ? ` · grade ${standing.school_grade} · NECTA ${standing.necta_grade} · ${ordinal(standing.subject_position)} of ${standing.subject_out_of}`
              : ""),
        );
        setStudentCode("");
        setMarksObtained("");
        setItems([newItem(1)]);
        setPaperImageKey(null);
        setReadState("none");
        if (exam) loadStudents(exam.id);
        return;
      }
      const parts: string[] = [];
      parts.push(
        `Saved ${studentCode}: ${r.summary.correct} of ${r.summary.total}` +
          (r.summary.score_percent != null ? `, ${r.summary.score_percent} percent` : "") +
          ".",
      );
      if (r.curated_notes_generated > 0) {
        parts.push(
          `${r.curated_notes_generated} curated note${r.curated_notes_generated === 1 ? "" : "s"} ready.`,
        );
      }
      if (r.retest) {
        parts.push(
          `Retest ${r.retest.items} question${r.retest.items === 1 ? "" : "s"} queued.`,
        );
      }
      speak(parts.join(" "));
      onClose();
    } catch (err) {
      setError(errorDetail(err));
      speak("Couldn't save. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const marked = students.filter((s) => s.marks !== null).length;
  const pickable = students.filter((s): s is ExamStudent & { student_code: string } => !!s.student_code);

  return (
    <div className="lens-sheet" onClick={onClose}>
      <div className="lens-sheet-body" onClick={(e) => e.stopPropagation()}>
        <h2>{review ? "Review paper" : "Mark paper"}</h2>
        {review && (
          <>
            <p>
              Photographed {new Date(review.captured_at).toLocaleString([], { hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" })}.
              Nothing is recorded until you choose the student and save.
            </p>
            {photo ? (
              <a href={photo} target="_blank" rel="noreferrer">
                <img className="mark-paper-photo" src={photo} alt="The photographed paper" />
              </a>
            ) : (
              <div className="mark-error">The photograph could not be loaded. Check the marks against the paper itself.</div>
            )}
          </>
        )}
        <label className="mark-label">Exam</label>
        <select
          className="mark-input"
          value={examId ?? ""}
          onChange={(e) => {
            setExamId(e.target.value ? Number(e.target.value) : null);
            setLastResult(null);
            setError(null);
          }}
        >
          <option value="">No exam — practice marking</option>
          {exams.map((e) => (
            <option key={e.id} value={e.id}>
              {e.class_name ? `${e.class_name} · ` : ""}
              {e.subject} · {e.title} (out of {e.total_marks})
            </option>
          ))}
        </select>
        {exam ? (
          <p>
            Results go straight to report cards and the scoreboard · {marked} of {students.length} marked.
          </p>
        ) : (
          <p>Fill only what you need — the vision worker will fill the rest later.</p>
        )}
        {lastResult && <div className="mark-result">✓ {lastResult}</div>}
        {error && <div className="mark-error">{error}</div>}
        {readState !== "none" && (
          <div className={readState === "failed" ? "mark-error" : "mark-result"}>
            {readState === "reading" ? "📄 K9 is reading the paper… you can start filling in meanwhile." : readNote}
          </div>
        )}

        <label className="mark-label">Student</label>
        {aiStudent && (aiStudent.name || aiStudent.code) && (
          <div className="mark-reading" role="note">
            K9 read on the paper: {[aiStudent.name && `name “${aiStudent.name}”`, aiStudent.code && `code “${aiStudent.code}”`].filter(Boolean).join(", ")}.
            This is not confirmed. Choose the student yourself.
          </div>
        )}
        {exam && pickable.length > 0 && (
          <select
            className="mark-input"
            value={pickable.some((s) => s.student_code === studentCode) ? studentCode : ""}
            onChange={(e) => { setStudentCode(e.target.value); setChecked(false); }}
          >
            <option value="">Pick a student…</option>
            {pickable.map((s) => (
              <option key={s.student_id} value={s.student_code}>
                {s.name}
                {s.marks !== null ? ` ✓ ${s.marks}` : ""}
              </option>
            ))}
          </select>
        )}
        <input
          className="mark-input"
          value={studentCode}
          onChange={(e) => { setStudentCode(e.target.value); setChecked(false); }}
          placeholder={exam ? "Or type a student code" : "K9-002"}
        />
        {exam ? (
          <>
            <div className="mark-row">
              <input
                className="mark-input"
                inputMode="decimal"
                value={marksObtained}
                onChange={(e) => setMarksObtained(e.target.value)}
                placeholder="Paper total"
              />
              <span className="mark-outof">out of {exam.total_marks}</span>
            </div>
            <p className="mark-hint">Enter the paper total, or mark questions below and K9 calculates the total.</p>
          </>
        ) : (
          <div className="mark-row">
            <input className="mark-input" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" />
            <input className="mark-input" value={assessment} onChange={(e) => setAssessment(e.target.value)} placeholder="Assessment title" />
          </div>
        )}

        {items.map((it, i) => (
          <div key={i} className="mark-item">
            <div className="mark-item-header">
              <span className="q">Q{it.question_number}{it.is_correct==null?" · Check":""}</span>
              <div className="mark-toggle">
                <button
                  className={it.is_correct ? "on-right" : ""}
                  onClick={() => patch(i, "is_correct", true)}
                >
                  ✓ Right
                </button>
                <button
                  className={it.is_correct === false ? "on-wrong" : ""}
                  onClick={() => patch(i, "is_correct", false)}
                >
                  ✗ Wrong
                </button>
              </div>
            </div>
            <input
              className="mark-input"
              value={it.question_topic}
              onChange={(e) => patch(i, "question_topic", e.target.value)}
              placeholder="Topic (e.g. multiplication basics)"
            />
            <input
              className="mark-input"
              value={it.student_answer}
              onChange={(e) => patch(i, "student_answer", e.target.value)}
              placeholder="Student's answer"
            />
            <input
              className="mark-input"
              value={it.expected_answer}
              onChange={(e) => patch(i, "expected_answer", e.target.value)}
              placeholder="Correct answer"
            />
            {exam && (
              <div className="mark-row">
                <input
                  className="mark-input"
                  inputMode="decimal"
                  value={it.marks_awarded}
                  onChange={(e) => patch(i, "marks_awarded", e.target.value)}
                  placeholder="Marks given"
                />
                <input
                  className="mark-input"
                  inputMode="decimal"
                  value={it.marks_possible}
                  onChange={(e) => patch(i, "marks_possible", e.target.value)}
                  placeholder="Question out of"
                />
              </div>
            )}
          </div>
        ))}
        <button className="mark-add" onClick={() => setItems((p) => [...p, newItem(p.length + 1)])}>
          + Add another question
        </button>
        {review && studentCode.trim() && (
          <label className="mark-check">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            I have checked the paper: it belongs to{" "}
            {students.find((s) => s.student_code === studentCode.trim())?.name ?? studentCode.trim()} and these marks are mine.
          </label>
        )}
        <div className="mark-actions">
          <button className="mark-primary" onClick={submit} disabled={busy || !studentCode.trim() || (!!review && !checked)}>
            {busy ? "Sending…" : review ? "Confirm student and save result" : exam ? "Record result" : "Send to K9"}
          </button>
          {review && onReviewed && (
            <button
              className="mark-ghost"
              disabled={busy}
              onClick={async () => {
                if (!window.confirm("Set this photograph aside? No result will be recorded from it.")) return;
                setBusy(true);
                try {
                  await apiPost(auth, `/v1/teacher-lens/frame/${paper.requestId}/dismiss`, {});
                  onReviewed("Photograph set aside. Nothing was recorded.");
                } catch (err) {
                  setError(errorDetail(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Not a paper to save
            </button>
          )}
          <button className="mark-ghost" onClick={onClose}>{lastResult ? "Done" : "Cancel"}</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One line on the lens about photos that have not reached the school server.
// Silent when there is nothing waiting: the common case should not nag.
// ---------------------------------------------------------------------------
function UploadSummary({ queue, onOpen }: { queue: ReturnType<typeof useUploadQueue>; onOpen: () => void }) {
  const waiting = queue.frames.filter((f) => f.state === "pending" || f.state === "uploading").length;
  const failed = queue.frames.filter((f) => f.state === "failed").length;
  if (!waiting && !failed) return null;
  const parts = [
    waiting ? `${waiting} photo${waiting === 1 ? "" : "s"} saved on this phone, waiting to upload` : "",
    failed ? `${failed} could not be uploaded` : "",
  ].filter(Boolean);
  return (
    <button className="lens-upload-summary" role="status" onClick={onOpen}>
      {parts.join(" · ")}
      {queue.status.needsSignIn ? " · sign in again to send them" : ""} · Open saved photos
    </button>
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export function App() {
  const [auth, setAuth] = useState<StoredAuth | null>(() => loadAuth());
  const serverStatus = useServerConnection(auth);
  const authRef = useRef(auth);
  authRef.current = auth;
  const [connectionsOpen, setConnectionsOpen] = useState(false);
  const [initialServer, setInitialServer] = useState("");
  const [workspaceOpen, setWorkspaceOpen] = useState(true);
  const [workspaceInitialTab, setWorkspaceInitialTab] = useState<"Home" | "Papers">("Home");
  const queue = useUploadQueue(auth);
  // Why the last capture produced no photo. Stays up until a capture succeeds.
  const [captureProblem, setCaptureProblem] = useState<string | null>(null);
  const sessionRef = useRef<number | null>(null);
  const [glassesConnected, setGlassesConnected] = useState(false);
  const [glassesSource, setGlassesSource] = useState<string | null>(null);
  const shutterBusy = useRef(false);
  const [mode, setMode] = useState<Mode>("lookup");
  const [activeExamId, setActiveExamId] = useState<number | null>(storedExamId);
  const [activeExams, setActiveExams] = useState<LensExam[]>([]);
  const [examLoadError, setExamLoadError] = useState("");
  useEffect(() => {
    if (!auth) return;
    let cancelled = false;
    apiGet<{ exams: LensExam[] }>(auth, "/v1/results/exams?status=open")
      .then((data) => {
        if (cancelled) return;
        setActiveExams(data?.exams ?? []);
        setExamLoadError("");
      })
      .catch(() => { if (!cancelled) setExamLoadError("Could not load open exams. Practice capture remains available."); });
    return () => { cancelled = true; };
  }, [auth]);
  useEffect(() => {
    const syncExam = (event: Event) => {
      const id = (event as CustomEvent<number | null>).detail;
      setActiveExamId(typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null);
    };
    window.addEventListener("k9:exam-selected", syncExam);
    return () => window.removeEventListener("k9:exam-selected", syncExam);
  }, []);
  const chooseExam = (value: string) => {
    const id = value ? Number(value) : null;
    setActiveExamId(id);
    try {
      if (id) localStorage.setItem(EXAM_STORAGE_KEY, String(id));
      else localStorage.removeItem(EXAM_STORAGE_KEY);
    } catch { /* storage unavailable */ }
  };
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [lookupBrief, setLookupBrief] = useState<StudentBrief | null>(null);
  const [markOpen, setMarkOpen] = useState<null | { requestId: number | null; imageKey: string | null; review?: PaperReview }>(null);
  const [reviews, setReviews] = useState<PaperReview[]>([]);
  const [reviewsStamp, setReviewsStamp] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [wakeWordOn, setWakeWordOn] = useState<boolean>(false);
  const [studentPicker, setStudentPicker] = useState<null | {
    students: Array<{ student_code: string; student_name: string | null }>;
    imageKey: string | null;
    requestId: number | null;
    /** Stored on the phone but not yet accepted by the server. */
    waiting: boolean;
    recognising: boolean;
    hint: string | null;
  }>(null);
  const [rememberFace, setRememberFace] = useState(false);
  // The frame request the open picker is waiting on; cleared when it closes.
  const pickerRequest = useRef<number | null>(null);
  // Guards the continuous marking tick: one upload in flight at a time.
  const markUploadInFlight = useRef(false);
  // Check for a changed, stable page before queueing an automatic photo. That suits a
  // school server that reads a page in seconds; one that needs minutes per
  // page is buried by it. Off, marking takes a photograph only on the shutter.
  const [autoCapture, setAutoCapture] = useState<boolean>(() => {
    try { return localStorage.getItem("k9-lens.auto-capture") !== "off"; } catch { return true; }
  });
  const toggleAutoCapture = () => setAutoCapture((on) => {
    try { localStorage.setItem("k9-lens.auto-capture", on ? "off" : "on"); } catch { /* this session only */ }
    return !on;
  });
  useEffect(() => {
    if (!studentPicker) { pickerRequest.current = null; setRememberFace(false); }
  }, [studentPicker]);
  const { videoRef, ready: camReady, err: camErr, captureFrame, captureBlob } = useCamera(!!auth && !glassesSource && !workspaceOpen && !connectionsOpen);

  const [preview,setPreview]=useState<Blob|null>(null);
  const [toolsOpen,setToolsOpen]=useState(false);
  const [guide,setGuide]=useState("");
  const profile="k9-focus:"+ (auth?ownerKey(auth):"")+":"+(glassesSource||"phone");
  const last=useRef<Sample|null>(null), candidate=useRef<Sample|null>(null);
  const interval=useRef(1000);
  const taking=useRef(false);
  const take=useCallback(async()=>{
    if(taking.current) throw new Error("Camera busy. Try again in a moment.");
    taking.current=true;
    try { return await (glassesSource?captureGlasses(glassesSource):captureBlob(mode==="mark"?1600:1280)); }
    finally { taking.current=false; }
  },[glassesSource,captureBlob,mode]);
  useEffect(()=>{
    setPreview(null); setGuide(""); last.current=null; candidate.current=null; interval.current=1000;
  },[profile,mode,activeExamId,workspaceOpen,connectionsOpen,toolsOpen]);
  // Start a session as soon as we have auth — and keep trying. The lens is
  // often opened before the school Wi-Fi is: with one attempt, a teacher who
  // opened it offline stayed without a session after the network came back,
  // and every photograph on the phone waited for a session that never started.
  const [sessionAttempt, setSessionAttempt] = useState(0);
  useEffect(() => {
    if (!auth || sessionId != null) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const again = () => { if (!cancelled) setSessionAttempt((n) => n + 1); };
    window.addEventListener("online", again);
    (async () => {
      try {
        const r = await apiPost<{ session: { id: number } }>(auth, "/v1/teacher-lens/session", {
          mode,
          device: navigator.userAgent,
        });
        if (cancelled || authRef.current !== auth) {
          await apiPost(auth, `/v1/teacher-lens/session/${r.session.id}/end`, {});
          return;
        }
        setSessionId(r.session.id);
      } catch {
        if (cancelled) return;
        if (sessionAttempt === 0) setToast("Couldn't start lens session — check the server URL.");
        retry = setTimeout(again, Math.min(3000 * 2 ** Math.min(sessionAttempt, 4), 30_000));
      }
    })();
    return () => { cancelled = true; clearTimeout(retry); window.removeEventListener("online", again); };
  }, [auth, mode, sessionId, sessionAttempt]);

  useWhisperPoll(auth ?? ({ api_base: "", token: "", teacher_name: "" } as StoredAuth), sessionId);

  // Papers K9 has read that are waiting for this teacher to confirm whose
  // they are. Refreshed while signed in, and at once after a decision or a
  // finished upload.
  const uploadedCount = queue.frames.filter((f) => f.state === "done").length;
  useEffect(() => {
    if (!auth) {
      setReviews([]);
      return;
    }
    let stopped = false;
    const load = async () => {
      const r = await apiGet<{ reviews: PaperReview[] }>(auth, "/v1/teacher-lens/reviews").catch(() => null);
      // A server without the review route answers 404 (null here); anything
      // that is not a list is treated the same way.
      if (!stopped && r) setReviews(Array.isArray(r.reviews) ? r.reviews : []);
    };
    void load();
    const timer = window.setInterval(load, 20_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [auth, reviewsStamp, uploadedCount]);

  // Upload whatever this account has stored on the phone — including frames
  // from before the app was last closed — for as long as it stays signed in.
  sessionRef.current = sessionId;
  useEffect(() => (auth ? startUploads(auth, () => sessionRef.current) : undefined), [auth]);

  // End the session on page hide (bfcache-friendly). Best effort.
  useEffect(() => {
    const handler = () => {
      if (auth && sessionId != null) {
        navigator.sendBeacon?.(
          `${auth.api_base}/api/v1/teacher-lens/session/${sessionId}/end`,
          new Blob([JSON.stringify({})], { type: "application/json" }),
        );
      }
    };
    window.addEventListener("pagehide", handler);
    return () => window.removeEventListener("pagehide", handler);
  }, [auth, sessionId]);

  useEffect(() => {
    const handler = (event: Event) => setToast((event as CustomEvent<string>).detail);
    window.addEventListener("kobe-glasses-error", handler);
    return () => window.removeEventListener("kobe-glasses-error", handler);
  }, []);

  // Toast auto-dismiss.
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  // Fetch a small recent-student picker so lookup mode always has a
  // list of names to tap while face-rec isn't running yet. Cached
  // per-session; refreshed lazily.
  const fetchRecentStudents = useCallback(async (): Promise<
    Array<{ student_code: string; student_name: string | null }>
  > => {
    if (!auth) return [];
    try {
      const res = await fetch(`${auth.api_base}/api/v1/teacher/students?limit=25`, {
        headers: { authorization: `Bearer ${auth.token}` },
      });
      if (!res.ok) return [];
      const body = await res.json();
      // /v1/teacher/students returns { students: [{ student_id, name, ... }] }
      // where student_id is the student_code.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (body?.students ?? []).map((s: any) => ({
        student_code: String(s.student_id ?? s.student_code ?? ""),
        student_name: s.name ?? null,
      })).filter((s: { student_code: string }) => s.student_code);
    } catch {
      return [];
    }
  }, [auth]);

  // Capture one frame and store it on the phone; the upload queue then sends
  // it to /v1/teacher-lens/frame, where the server saves it and queues it for
  // the K9 worker. Storing comes first, so a frame survives the school Wi-Fi
  // dropping or the app being closed. `waitMs` lets the shutter wait briefly
  // for the server's answer; continuous marking does not wait at all.
  //
  // The camera is whichever one the teacher selected. Glasses that fail to
  // return a photo throw — they are never replaced by the phone camera.
  const uploadFrame = useCallback(async (waitMs = 0, shouldStore: () => boolean = () => true): Promise<LensUpload | null> => {
    if (!auth) return null;
    const owner = ownerKey(auth);
    await assertRoom(owner);
    const blob = await take();
    if (authRef.current !== auth) throw new Error("Session ended — sign in again");
    if (!blob || !shouldStore()) return null;
    let current:Sample|null=null;
    if (mode==="mark") {
      const bitmap=await createImageBitmap(blob);
      try { current=sample(bitmap); } finally { bitmap.close(); }
      if(!shouldStore() || authRef.current!==auth) return null;
      if(glassesSource) setPreview(blob);
      let reference=0;
      try { reference=Number(localStorage.getItem(profile))||0; } catch { /* use default */ }
      const warning=quality(current,reference);
      if(!waitMs) {
        interval.current=glassesSource?1700:650;
        if(warning) { candidate.current=null; setGuide(warning); return null; }
        if(last.current && difference(last.current,current)<0.012) {
          interval.current=glassesSource?3200:1500;
          setGuide("No change detected · use shutter to save another copy"); return null;
        }
        const prior=candidate.current;
        candidate.current=current;
        if(!prior || difference(prior,current)>0.06) { setGuide("Hold the page still"); return null; }
      }
      setGuide(warning);
    } else if(glassesSource) setPreview(blob);
    const frame = await enqueueFrame(owner, { blob, mode, examId: mode === "mark" ? activeExamId : null });
    if(authRef.current===auth && shouldStore()) {
      last.current=current; setCaptureProblem(null);
      if(!waitMs) setGuide("Saved to the upload queue");
    }
    const sent = waitMs > 0 ? await settled(frame.id, owner, waitMs) : null;
    return { request_id: sent?.requestId ?? null, image_key: sent?.imageKey ?? null, waiting: sent?.state !== "done" };
  }, [auth, activeExamId, take, glassesSource, mode,profile]);

  // Camera-first exam marking: no shutter and no teacher narration are required.
  // K9 samples the teacher's view while they mark normally.
  useEffect(() => {
    // No session is needed to photograph: frames are stored on the phone and
    // wait there, so marking can start before the school server is reachable.
    if (toolsOpen || mode !== "mark" || !autoCapture || !auth || workspaceOpen || connectionsOpen || markOpen) return;
    let active = true;
    const tick = async () => {
      if (!active || document.hidden || shutterBusy.current || markUploadInFlight.current) return;
      markUploadInFlight.current = true;
      try {
        await uploadFrame(0, () => active);
      } catch (error) {
        // A missed frame during marking is a gap in the exam record, so it is
        // shown until the next frame succeeds rather than flashed as a toast.
        if (active && authRef.current === auth) setCaptureProblem(errorDetail(error));
      } finally {
        markUploadInFlight.current = false;
      }
    };
    let timer=0;
    const schedule=async()=>{
      await tick();
      if(active) timer=window.setTimeout(schedule,interval.current);
    };
    void schedule();
    return () => { active = false; window.clearTimeout(timer); };
  }, [auth, autoCapture, mode, uploadFrame, workspaceOpen, connectionsOpen, markOpen,toolsOpen]);

  const runLookup = useCallback(
    async (studentCode: string, quiet = false) => {
      if (!auth) return;
      pickerRequest.current = null;
      setStudentPicker(null);
      try {
        const r = await apiPost<StudentBrief>(auth, "/v1/teacher-lens/lookup", {
          student_code: studentCode,
          session_id: sessionId,
          quiet,
        });
        setLookupBrief(r);
      } catch (err) {
        setToast(err instanceof Error ? err.message : "lookup failed");
      }
    },
    [auth, sessionId],
  );

  // Waits for the worker to recognise the face. A match opens the brief (the
  // server has already whispered it); otherwise the picker stays open.
  const watchLookup = useCallback(
    async (requestId: number) => {
      if (!auth) return;
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && pickerRequest.current === requestId) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const result = await apiGet<LensResult>(auth, `/v1/teacher-lens/frame/${requestId}`);
        if (pickerRequest.current !== requestId) return;
        if (!result || result.status === "pending" || result.status === "in_progress") continue;
        const code = result.status === "completed" ? result.response?.student_code : null;
        if (code) {
          runLookup(code, true);
        } else {
          setStudentPicker((p) =>
            p && p.requestId === requestId ? { ...p, recognising: false, hint: result.response?.hint ?? null } : p,
          );
        }
        return;
      }
      setStudentPicker((p) => (p && p.requestId === requestId ? { ...p, recognising: false } : p));
    },
    [auth, runLookup],
  );

  // The teacher picked the student; optionally remember the face from this frame.
  const pickStudent = useCallback(
    (studentCode: string) => {
      const imageKey = studentPicker?.imageKey;
      if (auth && imageKey && rememberFace) {
        apiPost(auth, "/v1/teacher-lens/enroll-face", { student_code: studentCode, image_key: imageKey }).catch((err) =>
          setToast(`Face not saved: ${errorDetail(err)}`),
        );
      }
      runLookup(studentCode);
    },
    [auth, rememberFace, runLookup, studentPicker],
  );

  const onShutter = useCallback(async () => {
    if (!auth || shutterBusy.current || toolsOpen) return;
    shutterBusy.current = true;
    try {
      // Priming the SpeechSynthesis on the first user gesture is critical
      // on iOS/Android — later background whispers only fire if we've spoken
      // at least once from a direct tap.
      if(mode==="lookup") speak("Looking up.");
      if (!glassesSource) captureFrame();

      if (mode === "lookup") {
        // The picker opens straight away; a recognised face replaces it.
        const [uploaded, recent] = await Promise.all([uploadFrame(8000), fetchRecentStudents()]);
        if (authRef.current !== auth) return;
        const requestId = uploaded?.request_id ?? null;
        pickerRequest.current = requestId;
        setStudentPicker({ students: recent, imageKey: uploaded?.image_key ?? null, requestId, waiting: !!uploaded?.waiting, recognising: requestId !== null, hint: null });
        if (requestId !== null) watchLookup(requestId);
      } else {
        // Manual capture is kept as a recovery action, not the marking
        // workflow: marking is continuous camera observation now, and the
        // paper's result is finalised by the server once it has seen a
        // complete paper. So this uploads one frame and says so, rather than
        // opening a sheet that would claim one shutter press is a whole paper.
        const uploaded = await uploadFrame(8000);
        if (authRef.current !== auth) return;
        setToast(!uploaded ? "No photo was taken — the camera is not ready."
          : uploaded.waiting ? "Photo saved on this phone. It uploads when the school server is reachable."
          : "Photo accepted by the school server.");
      }
    } catch (error) { setCaptureProblem(errorDetail(error)); }
    finally { shutterBusy.current = false; }
  }, [auth, mode, glassesSource, captureFrame, uploadFrame, fetchRecentStudents, watchLookup,toolsOpen]);

  useWakeWord({
    enabled:wakeWordOn && !workspaceOpen && !connectionsOpen && !toolsOpen && !!auth && !markOpen && !studentPicker && !lookupBrief,
    onFire:phrase=>{
      if(document.hidden) return;
      if(phrase==="unavailable"){setWakeWordOn(false); setToast("Microphone unavailable."); return;}
      if(phrase.includes("start marking")) { setMode("mark"); if(!autoCapture) toggleAutoCapture(); }
      else if(phrase.includes("pause") || phrase.includes("stop marking")) { if(autoCapture) toggleAutoCapture(); }
      else if(phrase.includes("papers")) { setWorkspaceInitialTab("Papers"); setWorkspaceOpen(true); }
      else if(phrase.includes("capture") || phrase.includes("take a photo")) void onShutter();
    }
  });

  const selectGlassesSource = useCallback((source: string | null, connected = false) => {
    setGlassesSource(source); setGlassesConnected(connected);
    // The message described the previous source or connection state.
    setCaptureProblem(null);
  }, []);

  const uptimeLabel = useMemo(() => `Session ${sessionId ?? "starting…"}`, [sessionId]);

  const signOut = () => {
            if (auth && sessionId != null) void fetch(`${auth.api_base}/api/v1/teacher-lens/session/${sessionId}/end`, {
              method: "POST", headers: { authorization: `Bearer ${auth.token}`, "content-type": "application/json" }, body: "{}", keepalive: true,
            }).catch(() => undefined);
            pickerRequest.current = null;
            setSessionId(null); setStudentPicker(null); setLookupBrief(null); setMarkOpen(null);
            authRef.current = null;
            setGlassesSource(null);
            setGlassesConnected(false);
            setCaptureProblem(null); setReviews([]); setWorkspaceOpen(true); setWakeWordOn(false);
            clearAuth();
            setAuth(null);
            setConnectionsOpen(false);
  };

  if (!auth) {
    return <Setup onReady={setAuth} initialServer={initialServer} />;
  }

  return (
    <div className="lens">
      <header className="lens-header">
        <div>
          <div className="lens-brand">
            <span className="k">K9</span><span className="lens-brand-sub"> CAMERA</span>
          </div>
          <div className="lens-mode">
            <span className={"lens-status-dot " + ((camReady || glassesConnected) ? "ok" : "bad")} />
            {mode === "lookup" ? "Student lookup" : "Paper marking"} · {uptimeLabel}
          </div>
        </div>
        <button
          className="lens-secondary"
          style={{ padding: "10px 14px" }}
          onClick={signOut}
        >
          Sign out
        </button>
      </header>

      <button className="lens-back" onClick={() => { setWorkspaceInitialTab("Home"); setWorkspaceOpen(true); }}>← Back to K9 home</button>
      <Connections auth={auth} open={connectionsOpen} onClose={() => setConnectionsOpen(false)} onChangeServer={() => { setInitialServer(auth.api_base); signOut(); }}>
        <GlassesControl onSource={selectGlassesSource} />
      </Connections>
      <div className="lens-viewport">
        <video ref={videoRef} playsInline muted />
        {glassesSource && glassesConnected && preview && <Preview blob={preview}/>}
        {glassesSource && (!preview || !glassesConnected) && <div className="frame-cover">{glassesConnected
          ? `Camera: ${glassesSource}. Tap the shutter to capture.`
          : `${glassesSource} are selected but not connected. Open Connections to connect them, or choose Phone camera there. The phone camera is not used in their place.`}</div>}
        {!glassesSource && !camReady && !camErr && (
          <div className="frame-cover">Requesting camera access…</div>
        )}
        {!glassesSource && camErr && (
          <div className="frame-cover">
            Camera unavailable: {camErr}. Open Settings to choose another camera.
          </div>
        )}
      </div>
      <div className="k9-guide" role="status">{glassesSource && preview && glassesConnected ? "Last still · " : ""}{mode==="mark" && !autoCapture
        ? "Automatic capture is off. Tap the shutter to take a photo."
        : guide || (mode==="mark"?"Keep the entire page visible":"Position the student in view")}</div>
      {mode==="mark" && !workspaceOpen && !connectionsOpen && !markOpen && <CameraTools
        key={profile+activeExamId} auth={auth} take={take} profile={profile} pause={setToolsOpen}
        save={async blob=>{
          const owner=ownerKey(auth);
          await assertRoom(owner);
          if(authRef.current!==auth) throw new Error("Session ended");
          await enqueueFrame(owner,{blob,mode:"mark",examId:activeExamId});
          if(autoCapture) toggleAutoCapture();
          setToast("Page saved to the queue. Auto-capture paused.");
        }}/>}
      {wakeWordOn && <p className="k9-guide">Say “K9” then “start marking”, “capture”, “pause” or “papers”.</p>}
      {captureProblem && <div role="alert" className="mark-error lens-capture-problem">{captureProblem}</div>}
      <UploadSummary queue={queue} onOpen={() => { setWorkspaceInitialTab("Papers"); setWorkspaceOpen(true); }} />

      <div className="lens-tabs">
        <button className={mode === "lookup" ? "active" : ""} onClick={() => setMode("lookup")}>
          Lookup
        </button>
        <button className={mode === "mark" ? "active" : ""} onClick={() => setMode("mark")}>
          Mark paper
        </button>
      </div>
      {mode === "mark" && (
        <div className="lens-exam-picker">
          <label htmlFor="lens-active-exam">Marking for</label>
          <select id="lens-active-exam" value={activeExamId ?? ""} onChange={(event) => chooseExam(event.target.value)}>
            <option value="">Practice — don't record an exam result</option>
            {activeExams.map((exam) => <option key={exam.id} value={exam.id}>
              {exam.class_name ? `${exam.class_name} · ` : ""}{exam.subject} · {exam.title} / {exam.total_marks}
            </option>)}
          </select>
          {examLoadError && <p role="status">{examLoadError}</p>}
          {activeExamId && !activeExams.some((exam) => exam.id === activeExamId) && !examLoadError &&
            <p role="status">Saved exam not in the current open list. Select an open exam before recording results.</p>}
        </div>
      )}
      {mode === "mark" && <button className="lens-secondary lens-auto-capture" aria-pressed={autoCapture} onClick={toggleAutoCapture}>
        Auto-capture: {autoCapture ? "On ✓" : "Off"}
      </button>}

      <div className="lens-actions">
        <button
          className={"lens-secondary" + (wakeWordOn ? " lens-wake-on" : "")}
          onClick={() => {
            if (!("SpeechRecognition" in window || "webkitSpeechRecognition" in window)) {
              setToast("Speech recognition unavailable on this device."); return;
            }
            setWakeWordOn((v) => !v);
            speak(!wakeWordOn ? "Listening for K9." : "Wake-word off.");
          }}
          aria-label="Wake word"
        >
          {wakeWordOn ? "🎙️ K9 on" : "🎙️ K9 off"}
        </button>
        <button className="lens-shutter" onClick={onShutter} aria-label="Capture / check frame" />
        <button
          className="lens-secondary"
          onClick={() => {
            setLookupBrief(null);
            setStudentPicker(null);
          }}
          disabled={!lookupBrief && !studentPicker}
          aria-label="Close"
        >
          Close
        </button>
      </div>

      {workspaceOpen && <TeacherWorkspace initialTab={workspaceInitialTab} serverStatus={serverStatus} auth={auth} connected={glassesConnected} source={glassesSource} queue={queue} reviews={reviews}
        onReview={(review) => { setWorkspaceOpen(false); setMarkOpen({ requestId: review.request_id, imageKey: null, review }); }}
        onRetry={(id) => void retryFrames(ownerKey(auth), id)} onRetryNow={retryNow} onDiscard={(id) => void discardFrame(id)}
        onConnections={() => setConnectionsOpen(true)} onSignOut={signOut} onClose={() => setWorkspaceOpen(false)} onCapture={next => { setMode(next); setWorkspaceOpen(false); }} onSpeak={speak} />}
      {toast && <div className="lens-toast">{toast}</div>}

      {studentPicker && (
        <div className="lens-sheet" onClick={() => setStudentPicker(null)}>
          <div className="lens-sheet-body" onClick={(e) => e.stopPropagation()}>
            <h2>Confirm student</h2>
            <p>
              {studentPicker.recognising
                ? "K9 is checking the photo. You can also choose the student."
                : studentPicker.imageKey
                  ? (studentPicker.hint ?? "Pick the student.")
                  : studentPicker.waiting
                    ? "The photo is saved on this phone but has not reached the school server yet — pick a student manually to continue."
                    : "No photo was taken — pick a student manually to continue."}
            </p>
            {studentPicker.imageKey && (
              <label className="mark-check">
                <input type="checkbox" checked={rememberFace} onChange={(e) => setRememberFace(e.target.checked)} />
                Remember this face for future student recognition
              </label>
            )}
            <ul style={{ listStyle: "none", padding: 0, margin: 0, maxHeight: "50vh", overflowY: "auto" }}>
              {studentPicker.students.length === 0 ? (
                <li style={{ color: "var(--brand-muted)", padding: "8px 0" }}>No students loaded. Enter a code:</li>
              ) : (
                studentPicker.students.map((s) => (
                  <li key={s.student_code} style={{ borderBottom: "1px solid var(--brand-card-border)" }}>
                    <button
                      className="mark-add"
                      style={{ textAlign: "left", borderStyle: "solid", margin: "6px 0" }}
                      onClick={() => pickStudent(s.student_code)}
                    >
                      <strong>{s.student_name ?? s.student_code}</strong>
                      <span style={{ color: "var(--brand-muted)", marginLeft: 8, fontFamily: "SF Mono, monospace", fontSize: 12 }}>
                        {s.student_code}
                      </span>
                    </button>
                  </li>
                ))
              )}
            </ul>
            <div className="mark-actions">
              <input
                className="mark-input"
                placeholder="Or type a student code (e.g. K9-001)"
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  const v = (e.target as HTMLInputElement).value.trim();
                  if (v) pickStudent(v);
                }}
              />
              <button className="mark-ghost" onClick={() => setStudentPicker(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      <LookupPanel auth={auth} sessionId={sessionId} onClose={() => setLookupBrief(null)} brief={lookupBrief} />
      {markOpen && <MarkPanel key={markOpen.requestId ?? "new"} auth={auth} sessionId={sessionId} paper={markOpen} review={markOpen.review}
        onReviewed={(message) => { setMarkOpen(null); setToast(message); setReviewsStamp((n) => n + 1); setWorkspaceOpen(true); }}
        onClose={() => { const reviewing = !!markOpen.review; setMarkOpen(null); if (reviewing) setWorkspaceOpen(true); }} />}
    </div>
  );
}
