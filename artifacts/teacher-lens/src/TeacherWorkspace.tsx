import {History,Planning,Screen} from "./Classroom";
import { useEffect, useRef, useState } from "react";
import "./workspace.css";
import type { QueuedFrame, QueueStatus } from "./uploadQueue";

/** A paper K9 has read that is waiting for the teacher to say whose it is. */
export type PaperReview = {
  request_id: number;
  captured_at: string;
  read_at: string | null;
  exam_id: number | null;
  has_image: boolean;
  questions: number;
  /** What K9 read. Shown to the teacher; never used to choose a student. */
  ai: { student_code: string | null; student_name: string | null; student_confidence: number | null };
};
export type TeacherAuth = {
  api_base: string;
  token: string;
  teacher_name: string;
};
type Period = {
  period_id: number;
  class_name: string | null;
  subject: string;
  room: string | null;
  start_minute: number;
  end_minute: number;
};
type Context = { current_period: Period | null; upcoming_periods: Period[] };
type Student = { student_id: string; name: string; grade?: string };
type Summary = {
  follow_up?:{subject:string|null;topic:string;attempted:number;correct:number;previous_attempted:number;previous_correct:number}[];
  profile: {
    student_name?: string;
    topics_strong?: string[];
    topics_weak?: string[];
    attendance_rate?: number | null;
  };
  recent_papers: {
    id: number;
    assessment_title: string | null;
    subject: string | null;
    score_percent: number | null;
  }[];
};
type Note = { id: number; topic: string; body_markdown: string };
type TaskState = { busy: boolean; error: string; notice: string };
const IDLE: TaskState = { busy: false, error: "", notice: "" };

/**
 * The per-skill picture built from this teacher's own marking
 * (docs/K9_SKILL_ENGINE.md). `entitled: false` comes back when the student has
 * no K9 learning subscription — the school's own marks still arrive, so the
 * panel shows those rather than an empty box.
 */
type SkillRow = {
  skill_id: number;
  name: string;
  subject: string;
  mastery: number;
  confidence: number;
  trend: number;
  attempts: number;
  dominant_error: string | null;
};
type SkillProfile =
  | {
      entitled?: true;
      subjects: Array<{ subject: string; average: number; skills: SkillRow[] }>;
      priority: SkillRow[];
    }
  | { entitled: false; message: string };
type Answer = { answer: string; provider?: string; model?: string };
const categories = [
  "attentive",
  "reading",
  "writing",
  "collaborating",
  "drawing",
  "sleeping",
  "idle",
  "restless",
  "distracted",
];
const time = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

export async function teacherRequest<T>(
  auth: TeacherAuth,
  path: string,
  signal: AbortSignal,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${auth.api_base}/api/v1${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${auth.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (!response.ok) {
    if (response.status === 401)
      throw new Error("Your session expired. Sign out and sign in again.");
    if (response.status === 403)
      throw new Error("Your account does not have access to this feature.");
    throw new Error(
      response.status === 404
        ? "No record found."
        : `School server returned ${response.status}. Please try again.`,
    );
  }
  return response.json();
}

function ToolIcon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    Home: "M3 10 12 3l9 7M5 9v12h5v-7h4v7h5V9",
    Papers: "M14 2H5v20h14V7l-5-5v5h5M8 12h8M8 16h5",
    Settings: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M4 12a8 8 0 1 0 16 0 8 8 0 0 0-16 0",
    Students:
      "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M20 21v-2a4 4 0 0 0-3-3.9M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8M17 3a4 4 0 0 1 0 8",
    "Ask K9": "m12 3 2.6 6.4L21 12l-6.4 2.6L12 21l-2.6-6.4L3 12l6.4-2.6L12 3",
    Activity: "M3 12h4l3-8 4 16 3-8h4",
    lens: "M8 4H4v4M16 4h4v4M4 16v4h4M20 16v4h-4M16 12a4 4 0 1 0-8 0 4 4 0 0 0 8 0",
    paper: "M14 2H5v20h14V7l-5-5v5h5M8 12h8M8 16h5",
    glasses:
      "M2 13h3m14 0h3M10 13h4M2 13l2-7h3m15 7-2-7h-3M10 14a4 4 0 1 0-8 0 4 4 0 0 0 8 0M22 14a4 4 0 1 0-8 0 4 4 0 0 0 8 0",
  };
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name] ?? paths.Today} />
    </svg>
  );
}

export function TeacherWorkspace({
  initialTab = "Home",
  auth,
  connected,
  source,
  queue,
  reviews,
  onReview,
  onRetry,
  onRetryNow,
  onDiscard,
  onCapture,
  onClose,
  onSpeak,
  onConnections,
  onSignOut,
  serverStatus,
}: {
  initialTab?: "Home" | "Papers";
  serverStatus: string;
  auth: TeacherAuth;
  connected: boolean;
  source: string | null;
  /** This account's captures stored on the phone, newest first. */
  queue: { frames: QueuedFrame[]; status: QueueStatus; otherAccounts: number };
  reviews: PaperReview[];
  onReview: (review: PaperReview) => void;
  /** Put one failed capture (or, with no id, all of them) back in line. */
  onRetry: (id?: string) => void;
  /** Stop waiting out the backoff and try the server again now. */
  onRetryNow: () => void;
  onDiscard: (id: string) => void;
  onCapture: (mode: "lookup" | "mark") => void;
  onClose: () => void;
  onSpeak: (text: string) => void;
  onConnections: () => void;
  onSignOut: () => void;
}) {
  const [tab, setTab] = useState<string>(initialTab);
  const serverOnline = serverStatus === "School server connected";
  const workspaceRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    workspaceRef.current?.scrollTo({ top: 0 });
  }, [tab]);
  const [context, setContext] = useState<Context | null>(null);
  const [search, setSearch] = useState("");
  const [students, setStudents] = useState<Student[]>([]);
  const [selected, setSelected] = useState<Student | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [notes, setNotes] = useState<Note[]>([]);
  const [skills, setSkills] = useState<SkillProfile | null>(null);
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("attentive");
  const [question, setQuestion] = useState("");
  const [subject, setSubject] = useState("");
  function draft(prompt:string,course:string) {
    setAnswer(null); setSubject(course); setQuestion(prompt.slice(0,800)); setTab("Ask K9");
  }
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [statuses, setStatuses] = useState<Record<number, string>>({});
  // Request state is per task, not one global flag.
  //
  // A single `busy` disabled every tab, so on a school LAN with a 60-second
  // timeout one slow student search froze the whole workspace mid-lesson; and
  // a `locked` ref made a second press a silent no-op, which is how a teacher
  // learns an app is broken. Now a slow search only greys out the search.
  const [tasks, setTasks] = useState<Record<string, TaskState>>({});
  const pending = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const inFlight = pending.current;
    return () => inFlight.forEach((controller) => controller.abort());
  }, []);

  const task = (key: string): TaskState => tasks[key] ?? IDLE;
  const setTask = (key: string, state: Partial<TaskState>) =>
    setTasks((current) => ({
      ...current,
      [key]: { ...(current[key] ?? IDLE), ...state },
    }));

  async function run(
    key: string,
    work: (signal: AbortSignal) => Promise<void>,
  ) {
    // Pressing the same button again supersedes the older request rather than
    // being dropped on the floor — the teacher meant the newer one.
    pending.current.get(key)?.abort();
    const controller = new AbortController();
    pending.current.set(key, controller);
    setTask(key, { busy: true, error: "", notice: "" });
    try {
      await work(controller.signal);
      if (!controller.signal.aborted) setTask(key, { busy: false });
    } catch (e) {
      if (controller.signal.aborted) return;
      setTask(key, {
        busy: false,
        error:
          e instanceof Error ? e.message : "Could not reach the school server.",
      });
    } finally {
      if (pending.current.get(key) === controller) pending.current.delete(key);
    }
  }

  /** One panel's own busy / error / notice line. */
  const Status = ({ k }: { k: string }) => {
    const t = task(k);
    return (
      <>
        {t.busy && (
          <p role="status" className="teacher-muted">
            Contacting the school server…
          </p>
        )}
        {t.error && (
          <p role="alert" className="teacher-error">
            {t.error}
          </p>
        )}
        {t.notice && (
          <p role="status" className="teacher-success">
            {t.notice}
          </p>
        )}
      </>
    );
  };

  function refreshToday() {
    void run("today", async (signal) =>
      setContext(
        await teacherRequest<Context>(auth, "/classroom/context", signal),
      ),
    );
  }
  useEffect(refreshToday, []);

  // Captures resolve on the server seconds after they are sent, so the
  // teacher should not have to press "Refresh status" to find out. Poll only
  // the ones still unresolved, and stop once they all are.
  //
  // The dependency is the *ids* of the unresolved captures, not the objects:
  // this effect calls setStatuses, and depending on `statuses` would restart
  // the timer on every poll — a 4-second interval turned into a hot loop.
  // Only uploaded captures have a server request to ask about.
  const captures = queue.frames.flatMap((f) =>
    f.state === "done" && f.requestId != null
      ? [{ id: f.requestId, mode: f.mode, at: f.uploadedAt ?? f.createdAt }]
      : [],
  );
  const waitingFrames = queue.frames.filter(
    (f) => f.state === "pending" || f.state === "uploading",
  );
  const failedFrames = queue.frames.filter((f) => f.state === "failed");
  const clock = (at: number) =>
    new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const kind = (mode: string) =>
    mode === "mark" ? "Paper reading" : "Student lookup";
  const unresolvedIds = captures
    .filter((c) => !statuses[c.id] || statuses[c.id] === "pending")
    .map((c) => c.id);
  const unresolvedKey = unresolvedIds.join(",");
  useEffect(() => {
    if (!unresolvedKey) return;
    const ids = unresolvedKey.split(",").map(Number);
    const controller = new AbortController();
    const timer = setInterval(() => {
      void Promise.all(
        ids.map(async (id) => {
          try {
            const result = await teacherRequest<{ status: string }>(
              auth,
              `/teacher-lens/frame/${id}`,
              controller.signal,
            );
            return [id, result.status] as const;
          } catch {
            // A capture whose status cannot be fetched keeps its last known
            // one. This is a background refresh; it never raises an error at
            // the teacher, who did not ask for it.
            return null;
          }
        }),
      ).then((entries) => {
        if (controller.signal.aborted) return;
        const resolved = entries.filter(
          (e): e is readonly [number, string] => e !== null,
        );
        if (resolved.length)
          setStatuses((c) => ({ ...c, ...Object.fromEntries(resolved) }));
      });
    }, 4000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [unresolvedKey, auth]);
  function findStudents() {
    setSelected(null);
    setSummary(null);
    setNotes([]);
    void run("search", async (signal) => {
      const result = await teacherRequest<{ students: Student[] }>(
        auth,
        `/teacher/students?limit=50&search=${encodeURIComponent(search.trim())}`,
        signal,
      );
      setStudents(result.students);
      if (!result.students.length)
        setTask("search", { notice: "No matching students." });
    });
  }
  function openStudent(student: Student) {
    setSelected(student);
    setSummary(null);
    setNotes([]);
    setSkills(null);
    setDescription("");
    const code = encodeURIComponent(student.student_id);

    void run("student", async (signal) => {
      setSummary(
        await teacherRequest<Summary>(
          auth,
          `/teacher-lens/student/${code}/summary`,
          signal,
        ),
      );
    });

    // Three separate tasks on purpose: a student whose learning subscription
    // has lapsed still gets their summary and their notes, and one slow panel
    // never blanks the others.
    void run("skills", async (signal) => {
      setSkills(
        await teacherRequest<SkillProfile>(
          auth,
          `/skills/students/${code}`,
          signal,
        ),
      );
    });
    void run("notes", async (signal) => {
      const result = await teacherRequest<{ notes: Note[] }>(
        auth,
        `/staff/curated-notes/${code}?limit=5`,
        signal,
      );
      setNotes(result.notes ?? []);
    });
  }
  const period = (p: Period) => (
    <article className="teacher-period" key={p.period_id}>
      <span>
        {time(p.start_minute)}–{time(p.end_minute)}
      </span>
      <div>
        <strong>{p.subject}</strong>
        <small>
          {p.class_name ?? "Class not set"} · {p.room ?? "Room not set"}
        </small>
      </div>
      <button
        onClick={() => {
          setSubject(p.subject);
          setTab("Ask K9");
        }}
      >
        Prepare
      </button>
    </article>
  );

  return (
    <section
      ref={workspaceRef}
      className="teacher-workspace"
      aria-label="Teacher workspace"
    >
      <header className="teacher-heading">
        <div>
          <span className="teacher-eyebrow">
            <span className="teacher-logo">K9</span> <span className="teacher-wordmark">K9</span>{" "}
            <span className="teacher-edition">CLASSROOM</span>
          </span>
          <h1>
            Welcome, {auth.teacher_name.split(" ")[0]}{" "}
            <span className="teacher-greeting">✦</span>
          </h1>
          <p>Your teaching day, made simpler.</p>
        </div>
        <button className="teacher-lens-button" onClick={onClose}>
          <ToolIcon name="lens" />
          <span>Camera</span>
        </button>
      </header>
      <div className="teacher-live-grid">
        <button className="teacher-device" onClick={onConnections} aria-label="Open glasses settings">
          <span className="teacher-device-icon"><ToolIcon name="glasses" /></span>
          <span className="teacher-device-copy">
            <small>GLASSES</small>
            <strong>{connected ? `${source ?? "Glasses"} connected` : "Not connected"}</strong>
            <small>{connected ? "Ready to capture" : "Tap to connect"}</small>
          </span>
          <span className="teacher-connection-indicator" data-online={connected} aria-hidden="true" />
        </button>
        <div className="teacher-server" role="status" data-online={serverOnline}>
          <span className="teacher-device-icon"><ToolIcon name="Activity" /></span>
          <span className="teacher-device-copy">
            <small>SCHOOL SERVER</small>
            <strong>{serverOnline ? "Connected" : serverStatus.startsWith("Checking") ? "Checking…" : "Needs attention"}</strong>
            <small>{serverStatus}</small>
          </span>
        </div>
      </div>
      <nav className="teacher-nav" role="tablist" aria-label="Teacher tools">
        {["Home", "Papers", "Students", "Settings"].map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
          >
            <ToolIcon name={t} />
            <span>{t}</span>
          </button>
        ))}
      </nav>
      <main className="teacher-content" role="tabpanel">
        {tab === "Home" && (
          <>
            <Status k="today" />
            <article className="teacher-hero">
              <div aria-hidden="true" className="k9-orb"><i/><i/></div>
              <h2>{context?.current_period?.subject||context?.upcoming_periods[0]?.subject||"Ready to mark?"}</h2>
              <p>{context?.current_period ? "Now · "+(context.current_period.class_name||"School timetable") :
                context?.upcoming_periods[0] ? "Next · "+(context.upcoming_periods[0].class_name||"School timetable") : "Use your glasses or phone camera."}</p>
              <button onClick={() => onCapture("mark")}>Start marking</button>
              {reviews.length>0&&<button onClick={()=>setTab("Papers")}>Review papers ({reviews.length})</button>}
            </article>
            <div className="teacher-section-title">
              <h2>Teaching tools</h2>

            </div>
            <div className="teacher-actions">
              <button onClick={() => onCapture("lookup")}>
                <span className="teacher-tool-icon">
                  <ToolIcon name="Students" />
                </span>
                <strong>Student insights</strong>
                <small>See strengths & support needs</small>
              </button>
              <button onClick={()=>setTab("Classroom")}>
                <span className="teacher-tool-icon"><ToolIcon name="paper"/></span>
                <strong>Classroom</strong><small>Lessons, curriculum and TV</small>
              </button>
              <button onClick={() => setTab("Ask K9")}>
                <span className="teacher-tool-icon"><ToolIcon name="Ask K9" /></span>
                <strong>Ask K9</strong>
                <small>Prepare lessons and get support</small>
              </button>
            </div>
            <div className="teacher-section-title">
              <h2>School timetable</h2>
              <button disabled={task("today").busy} onClick={refreshToday}>
                Refresh
              </button>
            </div>
            <p className="teacher-muted">
              School-wide schedule · School server time
            </p>
            {context?.current_period && (
              <>
                <h3>Happening now</h3>
                {period(context.current_period)}
              </>
            )}
            {context?.upcoming_periods.map(period)}
            {context &&
              !context.current_period &&
              context.upcoming_periods.length === 0 && (
                <p>No current or upcoming lessons recorded.</p>
              )}
            <aside className="teacher-card teacher-tip">
              <h3>You make the final call</h3>
              <p>
                Connect your glasses or choose the phone camera. Review
                AI suggestions before recording marks.
              </p>
            </aside>
          </>
        )}
        {tab === "Students" && (
          <>
            <Status k="search" />
            <h2>Student support</h2>
            <form
              className="teacher-search"
              onSubmit={(e) => {
                e.preventDefault();
                findStudents();
              }}
            >
              <input
                aria-label="Search students"
                placeholder="Name or student code"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                maxLength={100}
              />
              <button disabled={task("search").busy}>Search</button>
            </form>
            <p className="teacher-muted">
              Up to 50 matches. Refine your search for larger classes.
            </p>
            <div className="teacher-students">
              {students.map((s) => (
                <button
                  key={s.student_id}
                  aria-pressed={selected?.student_id === s.student_id}
                  onClick={() => openStudent(s)}
                >
                  <strong>{s.name}</strong>
                  <small>
                    {s.student_id}
                    {s.grade ? ` · ${s.grade}` : ""}
                  </small>
                </button>
              ))}
            </div>
            {selected && (
              <article className="teacher-card">
                <h2>{selected.name}</h2>
                <Status k="student" />
                {summary && (
                  <>
                    <p>
                      <strong>Strengths:</strong>{" "}
                      {summary.profile.topics_strong?.join(", ") ||
                        "Not recorded"}
                    </p>
                    <p>
                      <strong>Needs support:</strong>{" "}
                      {summary.profile.topics_weak?.join(", ") ||
                        "Not recorded"}
                    </p>
                    <p>
                      Attendance:{" "}
                      {summary.profile.attendance_rate == null
                        ? "Not recorded"
                        : `${summary.profile.attendance_rate}%`}
                    </p>
                    {!!summary.profile.topics_weak?.length&&<button onClick={()=>draft(
                      "Make a printable revision worksheet for one learner. Topics to revisit: "+
                      summary.profile.topics_weak?.slice(0,3).join(", ")+
                      ". Include a worked example, five practice questions, a follow-up test and a separate answer key. Use no names.",
                      summary.recent_papers[0]?.subject||"")}>Prepare individual practice</button>}
                    {!!summary.follow_up?.length && <details>
                      <summary>Compare the last two papers by topic</summary>
                      {summary.follow_up.map((r,i)=><div key={i}>
                        <strong>{r.subject} · {r.topic}</strong>
                        <p>Previously {r.previous_correct}/{r.previous_attempted} correct · Latest {r.correct}/{r.attempted} correct</p>
                        {r.correct<r.attempted&&<button onClick={()=>draft("Plan a short intervention on "+r.topic+
                          " for a learner who answered "+r.correct+" of "+r.attempted+
                          " correctly. Include one explanation, two guided examples and a three-question retest.",r.subject||"")}>Prepare follow-up</button>}
                      </div>)}
                    </details>}
                    <h3>Recent papers</h3>
                    {summary.recent_papers.length ? (
                      summary.recent_papers.map((p) => (
                        <p key={p.id}>
                          {p.assessment_title ?? p.subject ?? "Paper"}{" "}
                          <strong>
                            {p.score_percent == null
                              ? "Not scored"
                              : `${p.score_percent}%`}
                          </strong>
                        </p>
                      ))
                    ) : (
                      <p>No papers recorded.</p>
                    )}
                  </>
                )}
                {/* The per-skill map, which is the thing a teacher can act
                    on. "48% in Mathematics" is a number; "Trigonometry 31%,
                    mostly wrong formula" is a lesson. */}
                <h3>What to teach next</h3>
                <Status k="skills" />
                {skills && skills.entitled === false && (
                  <p className="teacher-muted">
                    {skills.message ??
                      "No K9 learning subscription for this student."}{" "}
                    The school’s own marks are above; the skill breakdown needs
                    this student’s K9 learning subscription.
                  </p>
                )}
                {skills && skills.entitled !== false && (
                  <>
                    {(skills.priority ?? []).length > 0 ? (
                      <ol className="teacher-priority">
                        {(skills.priority ?? []).map((sk) => (
                          <li key={sk.skill_id}>
                            <strong>{sk.name}</strong>
                            <span
                              className="teacher-mastery"
                              aria-hidden="true"
                            >
                              <i
                                style={{ width: `${Math.max(3, sk.mastery)}%` }}
                              />
                            </span>
                            <small>
                              {sk.mastery}% · {sk.subject}
                              {sk.dominant_error
                                ? ` · mostly ${sk.dominant_error}`
                                : ""}
                              {sk.confidence < 40
                                ? " · not much evidence yet"
                                : ""}
                              {sk.trend > 5 ? ` · improving +${sk.trend}` : ""}
                              {sk.trend < -5 ? ` · slipping ${sk.trend}` : ""}
                            </small>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="teacher-muted">
                        Nothing stands out yet — the picture fills in as you
                        mark their papers.
                      </p>
                    )}
                    {(skills.subjects ?? []).map((subjectRow) => (
                      <details key={subjectRow.subject}>
                        <summary>
                          {subjectRow.subject} · {subjectRow.average}% average
                        </summary>
                        {(subjectRow.skills ?? []).map((sk) => (
                          <p key={sk.skill_id} className="teacher-skill-row">
                            <span>{sk.name}</span>
                            <span
                              className="teacher-mastery"
                              aria-hidden="true"
                            >
                              <i
                                style={{ width: `${Math.max(3, sk.mastery)}%` }}
                              />
                            </span>
                            <b>{sk.mastery}%</b>
                          </p>
                        ))}
                      </details>
                    ))}
                  </>
                )}

                <h3>Learning notes</h3>
                <Status k="notes" />
                {notes.map((n) => (
                  <details key={n.id}>
                    <summary>{n.topic}</summary>
                    <p className="teacher-prewrap">{n.body_markdown}</p>
                  </details>
                ))}
                {!notes.length && (
                  <p className="teacher-muted">No learning notes loaded.</p>
                )}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!description.trim()) return;
                    void run("observation", async (signal) => {
                      await teacherRequest(auth, "/behavior/event", signal, {
                        student_code: selected.student_id,
                        category,
                        description: description.trim(),
                        confidence: 100,
                        metadata: {
                          source: "teacher-lens",
                          human_observation: true,
                        },
                      });
                      setDescription("");
                      setTask("observation", {
                        notice: `Observation saved to ${selected.name}’s school record.`,
                      });
                    });
                  }}
                >
                  <h3>Add your observation</h3>
                  <label>
                    Observed activity
                    <select
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                    >
                      {categories.map((c) => (
                        <option key={c}>{c}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    What did you observe?
                    <textarea
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      maxLength={500}
                      required
                      placeholder="Specific facts and the support the student may need"
                    />
                  </label>
                  <button
                    disabled={task("observation").busy || !description.trim()}
                  >
                    Save to school record
                  </button>
                  <Status k="observation" />
                </form>
              </article>
            )}
          </>
        )}
        {tab==="Classroom" && <>
          <button onClick={()=>setTab("Home")}>← Home</button>
          <Screen auth={auth}/>
          <Planning auth={auth} draft={draft}/>
        </>}
        {tab === "Ask K9" && (
          <>
            <Status k="ask" />
            <h2>Your teaching assistant</h2>
            <p className="teacher-muted">
              Ask for an explanation, a classroom activity or a short lesson
              outline.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!question.trim()) return;
                setAnswer(null);
                void run("ask", async (signal) =>
                  setAnswer(
                    await teacherRequest<Answer>(
                      auth,
                      "/classroom/ask",
                      signal,
                      {
                        question: question.trim(),
                        subject: subject.trim() || undefined,
                      },
                    ),
                  ),
                );
              }}
            >
              <label>
                Subject
                <input
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  maxLength={200}
                  placeholder="e.g. Biology"
                />
              </label>
              <label>
                Question
                <textarea
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  maxLength={800}
                  required
                  placeholder="Explain photosynthesis with a practical classroom activity…"
                />
              </label>
              <button disabled={task("ask").busy || !question.trim()}>
                Ask K9
              </button>
            </form>
            {answer && (
              <article className="teacher-card">
                <p className="teacher-prewrap">{answer.answer}</p>
                <button onClick={()=>window.print()}>Print draft</button>
                <Screen auth={auth} initial={answer.answer}/>
                <small>
                  Source: {answer.provider ?? "school server"}
                  {answer.model ? ` · ${answer.model}` : ""}
                </small>
                <button onClick={() => onSpeak(answer.answer)}>
                  Read aloud / show on glasses
                </button>
              </article>
            )}
          </>
        )}
        {tab === "Papers" && (
          <>
            <History auth={auth}/>
            <div className="teacher-page-intro"><div><span className="teacher-overline">YOUR EXAM WORKFLOW</span><h2>Papers</h2><p>Captured, waiting and ready for review.</p></div><button onClick={() => onCapture("mark")}>Start marking ↗</button></div>
            <Status k="captures" />
            <div className="teacher-section-title">
              <h2>Capture history</h2>
              <button
                disabled={task("captures").busy || !captures.length}
                onClick={() =>
                  void run("captures", async (signal) => {
                    const entries = await Promise.all(
                      captures.map(async (c) => {
                        const result = await teacherRequest<{ status: string }>(
                          auth,
                          `/teacher-lens/frame/${c.id}`,
                          signal,
                        );
                        return [c.id, result.status] as const;
                      }),
                    );
                    setStatuses(Object.fromEntries(entries));
                  })
                }
              >
                Refresh status
              </button>
            </div>
            <p className="teacher-muted">
              Every photo is saved on this phone first and stays here until the
              school server accepts it, including after the app is closed. A
              processed capture is not a submitted grade.
            </p>
            {reviews.length > 0 && (
              <section aria-label="Papers to review" className="teacher-queue">
                <div className="teacher-section-title">
                  <h3>
                    {reviews.length} paper{reviews.length === 1 ? "" : "s"} to
                    review
                  </h3>
                </div>
                <p className="teacher-muted">
                  K9 has read these. No result is recorded until you choose
                  the student and save.
                </p>
                {reviews.map((r) => (
                  <article className="teacher-period" key={r.request_id}>
                    <span>{clock(Date.parse(r.captured_at))}</span>
                    <div>
                      <strong>
                        {r.questions} question{r.questions === 1 ? "" : "s"} read
                      </strong>
                      <small>
                        {r.ai.student_name || r.ai.student_code
                          ? `K9 read “${r.ai.student_name ?? r.ai.student_code}” on the paper · not confirmed`
                          : "K9 could not read a name · choose the student"}
                      </small>
                      <div className="connection-actions">
                        <button onClick={() => onReview(r)}>Review</button>
                      </div>
                    </div>
                  </article>
                ))}
              </section>
            )}
            {queue.status.needsSignIn && (
              <p role="alert" className="teacher-queue-alert">
                The school server no longer accepts this sign-in, so uploads
                are paused. Your photos are safe on this phone. Use
                Connections → Change server / sign in, and sign in as the same
                teacher to send them.
              </p>
            )}
            {(waitingFrames.length > 0 || failedFrames.length > 0) && (
              <section aria-label="Waiting to upload" className="teacher-queue">
                <div className="teacher-section-title">
                  <h3>
                    {waitingFrames.length} waiting to upload
                    {failedFrames.length
                      ? ` · ${failedFrames.length} failed`
                      : ""}
                  </h3>
                  <div className="connection-actions">
                    <button
                      disabled={!waitingFrames.length || queue.status.needsSignIn}
                      onClick={onRetryNow}
                    >
                      Try now
                    </button>
                    {failedFrames.filter((f) => !f.expired).length > 1 && (
                      <button onClick={() => onRetry()}>Retry all failed</button>
                    )}
                  </div>
                </div>
                {failedFrames.map((f) => (
                  <article className="teacher-period teacher-frame-failed" key={f.id}>
                    <span>{clock(f.createdAt)}</span>
                    <div>
                      <strong>{kind(f.mode)} · failed</strong>
                      <small>{f.lastError ?? "Upload failed."}</small>
                      <div className="connection-actions">
                        {!f.expired && (
                          <button onClick={() => onRetry(f.id)}>Retry</button>
                        )}
                        <button
                          onClick={() => {
                            if (
                              window.confirm(
                                "Remove this photo from the phone? It has not reached the school server and cannot be recovered.",
                              )
                            )
                              onDiscard(f.id);
                          }}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
                {waitingFrames.map((f) => (
                  <article className="teacher-period" key={f.id}>
                    <span>{clock(f.createdAt)}</span>
                    <div>
                      <strong>
                        {kind(f.mode)} ·{" "}
                        {f.state === "uploading" ? "uploading" : "pending"}
                      </strong>
                      <small>
                        {f.lastError ??
                          (f.state === "uploading"
                            ? "Sending to the school server…"
                            : "Saved on this phone. Next in line.")}
                      </small>
                    </div>
                  </article>
                ))}
              </section>
            )}
            {queue.otherAccounts > 0 && (
              <p className="teacher-muted">
                {queue.otherAccounts} photo
                {queue.otherAccounts === 1 ? "" : "s"} from a different sign-in
                {queue.otherAccounts === 1 ? " is" : " are"} stored on this
                phone. They are not shown here and are only sent when that
                teacher signs in again.
              </p>
            )}
            {!queue.frames.length && !reviews.length && (
              <p>No papers yet. Tap Start marking to begin.</p>
            )}
            {captures.map((c) => (
              <article className="teacher-period" key={c.id}>
                <span>{clock(c.at)}</span>
                <div>
                  <strong>{kind(c.mode)} · uploaded</strong>
                  <small>
                    #{c.id} · {statuses[c.id] ?? "Accepted by server"}
                  </small>
                </div>
              </article>
            ))}
          </>
        )}
        {tab === "Settings" && (
          <>
            <div className="teacher-page-intro"><div><span className="teacher-overline">YOUR K9 APP</span><h2>Settings</h2><p>Everything you need for a reliable classroom session.</p></div></div>
            <article className="teacher-card teacher-settings-card">
              <span className="teacher-settings-icon"><ToolIcon name="glasses" /></span>
              <div><h3>Camera and glasses</h3><p>{connected ? `${source ?? "Glasses"} is connected and ready.` : "Connect glasses or choose the phone camera."}</p><button onClick={onConnections}>Manage devices →</button></div>
            </article>
            <article className="teacher-card teacher-settings-card">
              <span className="teacher-settings-icon"><ToolIcon name="Activity" /></span>
              <div><h3>School connection</h3><p>{serverStatus}</p><button onClick={onConnections}>Connection settings →</button></div>
            </article>
            <article className="teacher-card teacher-settings-card">
              <span className="teacher-settings-icon"><ToolIcon name="Students" /></span>
              <div><h3>Your account</h3><p>Signed in as {auth.teacher_name}</p><button className="teacher-signout" onClick={onSignOut}>Sign out</button></div>
            </article>
            <p className="teacher-muted">K9 saves unsent photos on this device until the school server accepts them. Check Papers for upload status.</p>
          </>
        )}
      </main>
    </section>
  );
}
