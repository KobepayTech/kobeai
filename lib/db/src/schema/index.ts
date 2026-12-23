import {
  pgTable,
  text,
  serial,
  timestamp,
  integer,
  uniqueIndex,
  primaryKey,
  boolean,
  jsonb,
  index,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * Core identity table. Covers students, teachers, and admins by `role`.
 * - Students: `student_code` is set (e.g. "TEST001") and `password_hash` is null
 *   when the legacy demo PIN flow handles auth.
 * - Teachers / admins: `email` + `password_hash` set.
 */
export const usersTable = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    role: text("role").notNull(), // "student" | "teacher" | "admin" | "parent"
    name: text("name").notNull(),
    student_code: text("student_code"),
    email: text("email"),
    password_hash: text("password_hash"),
    grade: text("grade"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    student_code_idx: uniqueIndex("users_student_code_idx").on(t.student_code),
    email_idx: uniqueIndex("users_email_idx").on(t.email),
  }),
);

export type User = typeof usersTable.$inferSelect;
export type InsertUser = typeof usersTable.$inferInsert;

export const classesTable = pgTable("classes", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(), // e.g. "Form 1A"
  grade: text("grade").notNull(), // e.g. "Form 1"
  teacher_id: integer("teacher_id").references(() => usersTable.id),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

export type Class = typeof classesTable.$inferSelect;

/** Many-to-many: students enrolled in classes. */
export const classMembershipsTable = pgTable(
  "class_memberships",
  {
    class_id: integer("class_id")
      .notNull()
      .references(() => classesTable.id, { onDelete: "cascade" }),
    student_id: integer("student_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.class_id, t.student_id] }) }),
);

/**
 * A document uploaded by a teacher, stored in object storage.
 * `object_path` is the canonical /objects/<id> path returned by the upload flow.
 */
export const documentsTable = pgTable("documents", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  subject: text("subject").notNull().default("General"),
  pages: integer("pages").notNull().default(1),
  size_bytes: integer("size_bytes").notNull().default(0),
  content_type: text("content_type").notNull().default("application/pdf"),
  object_path: text("object_path").notNull(),
  uploaded_by: integer("uploaded_by").references(() => usersTable.id),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

export type Document = typeof documentsTable.$inferSelect;

/** Many-to-many: which class can see which document. */
export const documentAssignmentsTable = pgTable(
  "document_assignments",
  {
    document_id: integer("document_id")
      .notNull()
      .references(() => documentsTable.id, { onDelete: "cascade" }),
    class_id: integer("class_id")
      .notNull()
      .references(() => classesTable.id, { onDelete: "cascade" }),
    assigned_at: timestamp("assigned_at").defaultNow().notNull(),
    // Optional scheduling window. Student-facing document lists (parent app)
    // only show the document when (now >= scheduled_at OR null) AND
    // (now < expires_at OR null). Lets teachers queue homework in advance and
    // auto-retire stale worksheets without manual cleanup.
    scheduled_at: timestamp("scheduled_at"),
    expires_at: timestamp("expires_at"),
  },
  (t) => ({ pk: primaryKey({ columns: [t.document_id, t.class_id] }) }),
);

/**
 * Persistent record of every print job. The in-memory `print_store` keeps
 * the live job state (queued / printing / done) for the print-agent flow, but
 * it evicts entries after JOB_TTL_MS. This table (`print_jobs`, defined below)
 * is the long-term audit log so parents can see history and bursars can spot
 * abuse.
 */

/**
 * Aggregated learning profile per student — the "brain" surface for the K9
 * school-AI experience. Values are AI-suggested but every field can be
 * overridden or cleared by a teacher via the /v1/staff/learning-profile
 * endpoints. The nightly rollup writes to `computed_*` shadow fields and the
 * teacher's overrides live in `override_*` fields; the served view merges
 * them, giving human corrections precedence.
 *
 * We deliberately keep the schema flat + JSONB-y instead of exploding every
 * signal into its own table — this is a slowly-changing summary, not an
 * event log. The upstream events (attendance, quizzes, questions) already
 * live in their own tables and remain the source of truth.
 */
export const studentLearningProfileTable = pgTable("student_learning_profile", {
  student_code: text("student_code").primaryKey(),
  student_user_id: integer("student_user_id").references(() => usersTable.id, {
    onDelete: "cascade",
  }),
  // Static / low-cadence facts. Birthday drives K9 birthday automation.
  birthday: text("birthday"), // "MM-DD" — year-agnostic for classroom celebrations
  // Rolled-up learning signals (nightly cron). `topics_*` are string arrays.
  computed_topics_strong: jsonb("computed_topics_strong")
    .notNull()
    .default(sql`'[]'::jsonb`),
  computed_topics_weak: jsonb("computed_topics_weak")
    .notNull()
    .default(sql`'[]'::jsonb`),
  computed_questions_asked_count: integer("computed_questions_asked_count")
    .notNull()
    .default(0),
  computed_achievements: jsonb("computed_achievements")
    .notNull()
    .default(sql`'[]'::jsonb`),
  computed_attendance_rate: integer("computed_attendance_rate"), // 0-100
  // Concrete remediation suggestions mined from paper-marking (topic +
  // example misconception). Shape: [{ topic, urgency, evidence }].
  computed_remediations: jsonb("computed_remediations")
    .notNull()
    .default(sql`'[]'::jsonb`),
  // Teacher overrides — the merged view prefers these when non-null.
  override_topics_strong: jsonb("override_topics_strong"),
  override_topics_weak: jsonb("override_topics_weak"),
  override_achievements: jsonb("override_achievements"),
  override_notes: text("override_notes"),
  updated_by: integer("updated_by"), // teacher user id of the last edit
  computed_at: timestamp("computed_at"),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});
export type StudentLearningProfile =
  typeof studentLearningProfileTable.$inferSelect;

/**
 * One row per (student, calendar day) when a birthday is detected. Seeded
 * by the daily birthday-ensure job. Teachers approve or dismiss; when
 * approved, the classroom kiosk polls `/v1/classroom/celebrations/pending`
 * and marks it as `played` once the celebration has been shown.
 */
export const birthdayCelebrationsTable = pgTable(
  "birthday_celebrations",
  {
    id: serial("id").primaryKey(),
    student_code: text("student_code").notNull(),
    // Calendar date the celebration is FOR — in the school timezone.
    celebration_date: text("celebration_date").notNull(), // "YYYY-MM-DD"
    status: text("status").notNull().default("pending"), // pending | approved | dismissed | played
    approved_by: integer("approved_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    approved_at: timestamp("approved_at"),
    played_at: timestamp("played_at"),
    // Which classroom TV played it, when the kiosk claims a celebration.
    played_by_kiosk: text("played_by_kiosk"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    student_date_uk: uniqueIndex("birthday_celebrations_student_date_uk").on(
      t.student_code,
      t.celebration_date,
    ),
    date_idx: index("birthday_celebrations_date_idx").on(t.celebration_date),
  }),
);
export type BirthdayCelebration = typeof birthdayCelebrationsTable.$inferSelect;

/**
 * Captured signals from classroom microphone sessions. The voice gateway
 * (services/kobevoice + routes/voice.ts) posts a batch of parsed insights
 * here at the end of each listening window. student_code is nullable —
 * when speaker attribution isn't reliable, the insight stays class-level
 * ("Several Form 2A students struggled with acceleration").
 *
 * These are inputs to the learning-profile rollup and to the classroom
 * TV client. They are NEVER used to change grades or discipline students
 * automatically — teachers see them, teachers act on them.
 */
export const classroomDiscussionInsightsTable = pgTable(
  "classroom_discussion_insights",
  {
    id: serial("id").primaryKey(),
    class_id: integer("class_id").references(() => classesTable.id, {
      onDelete: "set null",
    }),
    student_code: text("student_code"),
    subject: text("subject"),
    period_id: integer("period_id"),
    // "question" | "answer" | "misunderstanding" | "theme"
    insight_type: text("insight_type").notNull(),
    text: text("text").notNull(),
    // 0..1 speaker-attribution confidence; > threshold means we're willing
    // to store this at student level rather than class level.
    attribution_confidence: integer("attribution_confidence"),
    source_kiosk: text("source_kiosk"),
    captured_at: timestamp("captured_at").notNull().defaultNow(),
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    class_time_idx: index("classroom_insights_class_time_idx").on(
      t.class_id,
      t.captured_at,
    ),
    student_time_idx: index("classroom_insights_student_time_idx").on(
      t.student_code,
      t.captured_at,
    ),
    subject_idx: index("classroom_insights_subject_idx").on(t.subject),
  }),
);
export type ClassroomDiscussionInsight =
  typeof classroomDiscussionInsightsTable.$inferSelect;

/**
 * Teacher-lens sessions. The teacher taps "start" on the lens app when
 * they're about to mark papers or walk around the class. The session
 * groups paper-graded events + whisper queue + vision-frame requests so
 * we can attribute them all back to one teacher + one moment.
 */
export const teacherLensSessionsTable = pgTable(
  "teacher_lens_sessions",
  {
    id: serial("id").primaryKey(),
    teacher_user_id: integer("teacher_user_id").references(
      () => usersTable.id,
      {
        onDelete: "set null",
      },
    ),
    // "marking" | "lookup" | "ambient"
    mode: text("mode").notNull().default("marking"),
    device: text("device"), // "android-phone" | "xreal-glasses" | "browser" | ...
    started_at: timestamp("started_at").notNull().defaultNow(),
    ended_at: timestamp("ended_at"),
    metadata: jsonb("metadata")
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => ({
    teacher_idx: index("teacher_lens_sessions_teacher_idx").on(
      t.teacher_user_id,
      t.started_at,
    ),
  }),
);
export type TeacherLensSession = typeof teacherLensSessionsTable.$inferSelect;

/**
 * One row per marked exam / homework paper the teacher processed through
 * the lens. The paper-graded ingest endpoint accepts the whole payload in
 * one shot (envelope + per-question items) so a stack of marked papers
 * becomes a stack of graded_papers rows — with the individual questions
 * living in graded_paper_items.
 */
export const gradedPapersTable = pgTable(
  "graded_papers",
  {
    id: serial("id").primaryKey(),
    session_id: integer("session_id").references(
      () => teacherLensSessionsTable.id,
      {
        onDelete: "set null",
      },
    ),
    teacher_user_id: integer("teacher_user_id").references(
      () => usersTable.id,
      {
        onDelete: "set null",
      },
    ),
    student_code: text("student_code").notNull(),
    class_id: integer("class_id").references(() => classesTable.id, {
      onDelete: "set null",
    }),
    subject: text("subject"),
    // The paper's own title / assignment name if the teacher wrote one at
    // the top and the OCR pass caught it.
    assessment_title: text("assessment_title"),
    total_questions: integer("total_questions").notNull().default(0),
    correct_count: integer("correct_count").notNull().default(0),
    incorrect_count: integer("incorrect_count").notNull().default(0),
    score_percent: integer("score_percent"), // 0..100
    graded_at: timestamp("graded_at").notNull().defaultNow(),
    // Optional image reference in object storage if the lens saved the
    // paper for review.
    paper_image_key: text("paper_image_key"),
    // Free-form OCR/AI extraction metadata (model version, confidence).
    metadata: jsonb("metadata")
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => ({
    student_time_idx: index("graded_papers_student_time_idx").on(
      t.student_code,
      t.graded_at,
    ),
    subject_idx: index("graded_papers_subject_idx").on(t.subject, t.graded_at),
  }),
);
export type GradedPaper = typeof gradedPapersTable.$inferSelect;

/**
 * One row per question on a graded paper. This is the primary feed into
 * the "concrete misconception" side of the learning profile — patterns
 * like "student consistently gets multiplication basics wrong" fall out
 * of aggregating on question_topic + is_correct.
 */
export const gradedPaperItemsTable = pgTable(
  "graded_paper_items",
  {
    id: serial("id").primaryKey(),
    paper_id: integer("paper_id")
      .notNull()
      .references(() => gradedPapersTable.id, { onDelete: "cascade" }),
    question_number: integer("question_number"),
    question_text: text("question_text"),
    // Free-form categorisation the OCR/AI pass may or may not fill in
    // (e.g. "multiplication basics", "cell biology definitions").
    question_topic: text("question_topic"),
    student_answer: text("student_answer"),
    expected_answer: text("expected_answer"),
    is_correct: boolean("is_correct").notNull(),
    marks_awarded: integer("marks_awarded"),
    marks_possible: integer("marks_possible"),
    metadata: jsonb("metadata")
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (t) => ({
    paper_idx: index("graded_paper_items_paper_idx").on(t.paper_id),
    topic_correct_idx: index("graded_paper_items_topic_correct_idx").on(
      t.question_topic,
      t.is_correct,
    ),
  }),
);
export type GradedPaperItem = typeof gradedPaperItemsTable.$inferSelect;

/**
 * Outgoing whisper queue — messages the teacher-lens client polls and
 * plays through the paired earbud via TTS. Kept minimal on purpose: text
 * only, kiosk claims one at a time with SKIP LOCKED to avoid two lenses
 * on the same session double-playing.
 */
export const teacherLensWhispersTable = pgTable(
  "teacher_lens_whispers",
  {
    id: serial("id").primaryKey(),
    session_id: integer("session_id").references(
      () => teacherLensSessionsTable.id,
      {
        onDelete: "cascade",
      },
    ),
    teacher_user_id: integer("teacher_user_id").references(
      () => usersTable.id,
      {
        onDelete: "set null",
      },
    ),
    text: text("text").notNull(),
    priority: integer("priority").notNull().default(5), // 1 = urgent, 10 = idle
    status: text("status").notNull().default("pending"), // pending | played | dismissed
    created_at: timestamp("created_at").notNull().defaultNow(),
    played_at: timestamp("played_at"),
  },
  (t) => ({
    session_status_idx: index("teacher_lens_whispers_session_status_idx").on(
      t.session_id,
      t.status,
      t.priority,
    ),
  }),
);
export type TeacherLensWhisper = typeof teacherLensWhispersTable.$inferSelect;

/**
 * Curated notes per student. Every time a paper is graded, for each
 * distinct wrong-answer topic we generate a short expansion the
 * student can read: "here's what you got wrong, here's the fuller
 * answer, here's an example". The generator today is rule-based; the
 * `body_markdown` will later be produced by an on-prem Qwen worker
 * with the same shape.
 */
export const studentCuratedNotesTable = pgTable(
  "student_curated_notes",
  {
    id: serial("id").primaryKey(),
    student_code: text("student_code").notNull(),
    source_paper_id: integer("source_paper_id").references(
      () => gradedPapersTable.id,
      {
        onDelete: "cascade",
      },
    ),
    subject: text("subject"),
    topic: text("topic").notNull(),
    // The bit that was wrong — for context when the student reads it.
    student_answer: text("student_answer"),
    // The teacher-provided or AI-suggested ideal answer.
    ideal_answer: text("ideal_answer"),
    // The main explanation, markdown, one page or less.
    body_markdown: text("body_markdown").notNull(),
    // Which model / rule wrote this — helps track regressions.
    generator: text("generator").notNull().default("rule-based-v1"),
    // A teacher can flag "this note isn't accurate" and it's hidden until fixed.
    status: text("status").notNull().default("published"), // published | flagged | archived
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    student_time_idx: index("student_curated_notes_student_time_idx").on(
      t.student_code,
      t.created_at,
    ),
    topic_idx: index("student_curated_notes_topic_idx").on(t.topic),
  }),
);
export type StudentCuratedNote = typeof studentCuratedNotesTable.$inferSelect;

/**
 * Adaptive retests. When a graded paper is ingested, the server builds a
 * follow-up test using only the wrong topics. The teacher schedules and
 * administers it — usually paper-based — and later feeds the results
 * back through `POST /v1/teacher-lens/paper-graded` referencing this
 * retest session so the improvement is tracked.
 */
export const retestSessionsTable = pgTable(
  "retest_sessions",
  {
    id: serial("id").primaryKey(),
    student_code: text("student_code").notNull(),
    source_paper_id: integer("source_paper_id").references(
      () => gradedPapersTable.id,
      {
        onDelete: "set null",
      },
    ),
    subject: text("subject"),
    // "wrong-only" (v1), "difficulty-band" (end-of-term), "mixed" (hybrid).
    strategy: text("strategy").notNull().default("wrong-only"),
    // Difficulty band 1..5. Advances when the student passes at the
    // current level; end-of-term exams draw from the student's current
    // level, not the classroom baseline.
    difficulty_level: integer("difficulty_level").notNull().default(1),
    // pending | administered | passed | failed | archived
    status: text("status").notNull().default("pending"),
    generated_at: timestamp("generated_at").notNull().defaultNow(),
    administered_at: timestamp("administered_at"),
    result_paper_id: integer("result_paper_id"),
    score_percent: integer("score_percent"),
  },
  (t) => ({
    student_idx: index("retest_sessions_student_idx").on(
      t.student_code,
      t.status,
    ),
  }),
);
export type RetestSession = typeof retestSessionsTable.$inferSelect;

export const retestItemsTable = pgTable(
  "retest_items",
  {
    id: serial("id").primaryKey(),
    session_id: integer("session_id")
      .notNull()
      .references(() => retestSessionsTable.id, { onDelete: "cascade" }),
    topic: text("topic").notNull(),
    question_text: text("question_text").notNull(),
    expected_answer: text("expected_answer"),
    // If the item was authored by a real Qwen worker, this is set — helps
    // us later score which topics the generator handles well.
    generator: text("generator").notNull().default("rule-based-v1"),
    difficulty_level: integer("difficulty_level").notNull().default(1),
  },
  (t) => ({
    session_idx: index("retest_items_session_idx").on(t.session_id),
  }),
);
export type RetestItem = typeof retestItemsTable.$inferSelect;

/**
 * Behavior observations during prep time / free periods. Cameras
 * remain, audio-eavesdrop drops off (per the K9 design). The Youtu-VL
 * worker emits observation rows via POST /v1/behavior/event; the
 * weekly lesson-plan generator reads them to tailor advice per student.
 * Category is a bounded enum so the UI can render without guessing.
 */
export const studentBehaviorObservationsTable = pgTable(
  "student_behavior_observations",
  {
    id: serial("id").primaryKey(),
    student_code: text("student_code").notNull(),
    camera_id: text("camera_id"),
    // FK to campus_zones is intentionally omitted — that table is
    // maintained via raw SQL in presence-monitor.ts, not Drizzle.
    zone_id: integer("zone_id"),
    // "attentive" | "reading" | "writing" | "sleeping" | "idle" |
    // "collaborating" | "drawing" | "restless" | "distracted"
    category: text("category").notNull(),
    // 0..100 — how confident the vision worker is about this classification.
    confidence: integer("confidence").notNull().default(70),
    // Short human-readable description ("appeared to be reading a textbook").
    description: text("description"),
    // The lesson context, if we know it (period_id + subject).
    period_id: integer("period_id"),
    subject: text("subject"),
    // Free-form generator metadata (model version, frame refs).
    metadata: jsonb("metadata")
      .notNull()
      .default(sql`'{}'::jsonb`),
    captured_at: timestamp("captured_at").notNull().defaultNow(),
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    student_time_idx: index("student_behavior_student_time_idx").on(
      t.student_code,
      t.captured_at,
    ),
    category_idx: index("student_behavior_category_idx").on(t.category),
  }),
);
export type StudentBehaviorObservation =
  typeof studentBehaviorObservationsTable.$inferSelect;

/**
 * Personalized lesson plan the teacher can print. Weekly cadence —
 * generated by aggregating the student's learning profile,
 * curated notes, behavior observations, and open retests.
 */
export const personalizedLessonPlansTable = pgTable(
  "personalized_lesson_plans",
  {
    id: serial("id").primaryKey(),
    student_code: text("student_code").notNull(),
    week_start: text("week_start").notNull(), // "YYYY-MM-DD" Monday
    // Bullet list, markdown; sections are ["focus", "practice", "watch_out"].
    plan_markdown: text("plan_markdown").notNull(),
    // Data snapshot the plan was built from — reproducible + auditable.
    snapshot: jsonb("snapshot")
      .notNull()
      .default(sql`'{}'::jsonb`),
    generator: text("generator").notNull().default("rule-based-v1"),
    generated_at: timestamp("generated_at").notNull().defaultNow(),
    generated_by: integer("generated_by"),
  },
  (t) => ({
    week_student_uk: uniqueIndex(
      "personalized_lesson_plans_week_student_uk",
    ).on(t.week_start, t.student_code),
  }),
);
export type PersonalizedLessonPlan =
  typeof personalizedLessonPlansTable.$inferSelect;

/**
 * Auto-authored question bank. Every time a wrong-answer topic appears
 * on graded_paper_items and doesn't have enough questions in the bank,
 * a rule-based generator (later swapped for a Qwen worker) adds 3–5
 * new questions on that topic at increasing difficulty. Feeds the
 * retest builder + gives teachers a pool they can reuse.
 */
export const generatedQuestionsTable = pgTable(
  "generated_questions",
  {
    id: serial("id").primaryKey(),
    topic: text("topic").notNull(),
    subject: text("subject"),
    difficulty_level: integer("difficulty_level").notNull().default(1),
    question_text: text("question_text").notNull(),
    expected_answer: text("expected_answer"),
    generator: text("generator").notNull().default("rule-based-v1"),
    // How many times a teacher has used this question in a real retest —
    // helps demote low-quality autogen entries over time.
    used_count: integer("used_count").notNull().default(0),
    created_at: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => ({
    topic_diff_idx: index("generated_questions_topic_diff_idx").on(
      t.topic,
      t.difficulty_level,
    ),
  }),
);
export type GeneratedQuestion = typeof generatedQuestionsTable.$inferSelect;

/**
 * One row per generated magazine edition. `edition_type = "school"` is the
 * whole-school newsletter (student_code IS NULL); `edition_type = "student"`
 * is the personalised per-child version (student_code set). `week_start`
 * anchors to the ISO Monday in the school TZ so re-runs during the same
 * week update the same row.
 */
export const magazineEditionsTable = pgTable(
  "magazine_editions",
  {
    id: serial("id").primaryKey(),
    edition_type: text("edition_type").notNull(), // "school" | "student"
    student_code: text("student_code"),
    week_start: text("week_start").notNull(), // "YYYY-MM-DD" (Monday)
    // Structured content — arrays of sections the UI can render.
    content: jsonb("content")
      .notNull()
      .default(sql`'{}'::jsonb`),
    generated_at: timestamp("generated_at").notNull().defaultNow(),
    generated_by: integer("generated_by"),
  },
  (t) => ({
    type_week_uk: uniqueIndex("magazine_editions_type_week_student_uk").on(
      t.edition_type,
      t.week_start,
      t.student_code,
    ),
    week_idx: index("magazine_editions_week_idx").on(t.week_start),
    student_idx: index("magazine_editions_student_idx").on(
      t.student_code,
      t.week_start,
    ),
  }),
);
export type MagazineEdition = typeof magazineEditionsTable.$inferSelect;

export const printJobsTable = pgTable("print_jobs", {
  id: serial("id").primaryKey(),
  job_ref: text("job_ref").notNull().unique(),
  // Null for class handouts; set when staff print for one student.
  student_code: text("student_code"),
  student_id: integer("student_id").references(() => usersTable.id, {
    onDelete: "set null",
  }),
  requested_by: integer("requested_by").references(() => usersTable.id, {
    onDelete: "set null",
  }),
  document_id: integer("document_id"),
  document_name: text("document_name").notNull(),
  pages: integer("pages").notNull().default(1),
  copies: integer("copies").notNull().default(1),
  printer_id: text("printer_id").notNull(),
  printer_name: text("printer_name"),
  status: text("status").notNull().default("queued"),
  status_message: text("status_message"),
  created_at: timestamp("created_at").defaultNow().notNull(),
  completed_at: timestamp("completed_at"),
});

// ---------------------------------------------------------------------------
// Multi-tenant control plane: managed by the central server.
//
// In production the central server is a separate deployment that owns
// `tenants`, `student_subscriptions`, and `tenant_usage_snapshots`. Each
// school's local api-server holds a read-only `subscription_cache` populated
// by a periodic sync. For the demo, both live in the same database so the
// sync API can be exercised end-to-end.
// ---------------------------------------------------------------------------

/**
 * One row per school. The `license_key` is the bearer token a school's local
 * api-server uses to authenticate with the central sync API.
 */
export const tenantsTable = pgTable(
  "tenants",
  {
    id: serial("id").primaryKey(),
    slug: text("slug").notNull(), // e.g. "karatu-secondary"
    name: text("name").notNull(),
    region: text("region").notNull().default("Tanzania"),
    plan: text("plan").notNull().default("standard"), // standard | pro | trial
    license_key: text("license_key").notNull(),
    contact_email: text("contact_email"),
    contact_phone: text("contact_phone"),
    active: boolean("active").notNull().default(true),
    students_cap: integer("students_cap").notNull().default(500),
    last_sync_at: timestamp("last_sync_at"),
    last_sync_ip: text("last_sync_ip"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    slug_idx: uniqueIndex("tenants_slug_idx").on(t.slug),
    license_idx: uniqueIndex("tenants_license_idx").on(t.license_key),
  }),
);
export type Tenant = typeof tenantsTable.$inferSelect;

/**
 * Source-of-truth subscription for a single student at a single tenant.
 * Status drives gating of premium features (AI tutor, attendance points).
 *
 *  - `active`  : paid and current
 *  - `grace`   : recently lapsed but still allowed (configurable window)
 *  - `expired` : blocked
 *  - `trial`   : free trial, blocked when `expires_at` passes
 */
export const studentSubscriptionsTable = pgTable(
  "student_subscriptions",
  {
    id: serial("id").primaryKey(),
    tenant_id: integer("tenant_id")
      .notNull()
      .references(() => tenantsTable.id, { onDelete: "cascade" }),
    student_code: text("student_code").notNull(),
    student_name: text("student_name").notNull(),
    plan: text("plan").notNull().default("basic"), // basic | premium | trial
    status: text("status").notNull().default("trial"),
    // K9 is sold per student per YEAR, and collected by the school alongside
    // its own fees — so these two are both needed. `monthly_price_tsh` stays
    // the NORMALISED monthly figure (annual ÷ 12) because every MRR
    // calculation in the operator console reads it; `period_price_tsh` is
    // what is actually charged, once per `billing_period`.
    billing_period: text("billing_period").notNull().default("month"), // 'month' | 'year'
    period_price_tsh: integer("period_price_tsh").notNull().default(0),
    monthly_price_tsh: integer("monthly_price_tsh").notNull().default(0),
    // Where the money came from. 'school' means the school collected the K9
    // fee alongside its own — the normal case — and carries the
    // fee_transactions.id that paid for it, so an activation is always
    // traceable back to a specific payment on the school's own ledger.
    collected_by: text("collected_by"), // 'school' | 'parent_palmpesa' | 'operator'
    collection_reference: text("collection_reference"),
    parent_phone: text("parent_phone"),
    last_payment_at: timestamp("last_payment_at"),
    expires_at: timestamp("expires_at"),
    created_at: timestamp("created_at").defaultNow().notNull(),
    updated_at: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    tenant_student_idx: uniqueIndex("subs_tenant_student_idx").on(
      t.tenant_id,
      t.student_code,
    ),
  }),
);
export type StudentSubscription = typeof studentSubscriptionsTable.$inferSelect;

/**
 * Local read-only cache populated from the central sync API. Lets the school
 * server keep enforcing subscriptions even when central is unreachable.
 */
export const subscriptionCacheTable = pgTable("subscription_cache", {
  student_code: text("student_code").primaryKey(),
  student_name: text("student_name"),
  status: text("status").notNull(),
  plan: text("plan").notNull(),
  billing_period: text("billing_period").notNull().default("month"),
  period_price_tsh: integer("period_price_tsh").notNull().default(0),
  monthly_price_tsh: integer("monthly_price_tsh").notNull().default(0),
  parent_phone: text("parent_phone"),
  expires_at: timestamp("expires_at"),
  synced_at: timestamp("synced_at").defaultNow().notNull(),
});
export type CachedSubscription = typeof subscriptionCacheTable.$inferSelect;

/**
 * Parent-facing school calendar. Staff publish school-wide, boarding,
 * or student-specific events; Mini K9 filters them to linked children.
 */
export const schoolCalendarEventsTable = pgTable(
  "school_calendar_events",
  {
    id: serial("id").primaryKey(),
    title: text("title").notNull(),
    description: text("description"),
    event_type: text("event_type").notNull().default("school"),
    starts_at: timestamp("starts_at", { withTimezone: true }).notNull(),
    ends_at: timestamp("ends_at", { withTimezone: true }),
    location: text("location"),
    audience: text("audience").notNull().default("all"),
    student_code: text("student_code"),
    created_by: integer("created_by").references(() => usersTable.id, { onDelete: "set null" }),
    created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    start_idx: index("school_calendar_events_start_idx").on(t.starts_at),
    student_idx: index("school_calendar_events_student_idx").on(t.student_code, t.starts_at),
  }),
);
export type SchoolCalendarEvent = typeof schoolCalendarEventsTable.$inferSelect;

export const parentAiCallRequestsTable = pgTable("parent_ai_call_requests", {
  id: serial("id").primaryKey(),
  parent_user_id: integer("parent_user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  student_code: text("student_code"),
  phone: text("phone").notNull(),
  reason: text("reason").notNull(),
  payload: jsonb("payload").notNull().default(sql`'{}'::jsonb`),
  status: text("status").notNull().default("queued"),
  created_at: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  scheduled_for: timestamp("scheduled_for", { withTimezone: true }),
  completed_at: timestamp("completed_at", { withTimezone: true }),
});
export type ParentAiCallRequest = typeof parentAiCallRequestsTable.$inferSelect;

/**
 * Subscription payments collected through verified PalmPesa mobile money.
 * Lives on the central server (the bursar of each school sees the rows for
 * their own tenant_id; central also drives subscription renewal upon success).
 *
 * Lifecycle:
 *   pending  -> STK push has been initiated, waiting on parent PIN
 *   success  -> provider GET verified; subscription extended
 *   failed   -> STK timeout / parent declined / insufficient funds
 */
export const subscriptionPaymentsTable = pgTable("subscription_payments", {
  id: serial("id").primaryKey(),
  tenant_id: integer("tenant_id")
    .notNull()
    .references(() => tenantsTable.id, { onDelete: "cascade" }),
  student_code: text("student_code").notNull(),
  student_name: text("student_name").notNull(),
  plan: text("plan").notNull().default("basic"),
  amount_tsh: integer("amount_tsh").notNull(),
  phone: text("phone").notNull(),
  status: text("status").notNull().default("pending"),
  checkout_request_id: text("checkout_request_id").notNull(),
  provider: text("provider"), // null identifies historical, non-verified payments
  provider_order_id: text("provider_order_id"),
  payer_name: text("payer_name"),
  payer_email: text("payer_email"),
  verified_at: timestamp("verified_at"),
  mpesa_receipt: text("mpesa_receipt"),
  failure_reason: text("failure_reason"),
  initiated_at: timestamp("initiated_at").defaultNow().notNull(),
  completed_at: timestamp("completed_at"),
}, (t) => ({
  palm_order_unique: uniqueIndex("subscription_palm_order_unique").on(t.provider_order_id),
  palm_tx_unique: uniqueIndex("subscription_palm_tx_unique").on(t.checkout_request_id)
    .where(sql`${t.provider} = 'palmpesa'`),
}));
export type SubscriptionPayment = typeof subscriptionPaymentsTable.$inferSelect;

/**
 * Aggregated usage stats pushed by each school's local server. The central
 * dashboard renders these to show MRR, active student counts, AI calls, etc.
 */
export const tenantUsageSnapshotsTable = pgTable("tenant_usage_snapshots", {
  id: serial("id").primaryKey(),
  tenant_id: integer("tenant_id")
    .notNull()
    .references(() => tenantsTable.id, { onDelete: "cascade" }),
  snapshot_at: timestamp("snapshot_at").defaultNow().notNull(),
  students_total: integer("students_total").notNull().default(0),
  students_active_24h: integer("students_active_24h").notNull().default(0),
  ai_questions_24h: integer("ai_questions_24h").notNull().default(0),
  print_jobs_24h: integer("print_jobs_24h").notNull().default(0),
});
export type TenantUsageSnapshot = typeof tenantUsageSnapshotsTable.$inferSelect;

// ---------------------------------------------------------------------------
// Teacher-authored quizzes + per-student attempt history.
//
// Replaces the original hardcoded QUIZZES list in routes/quizzes.ts. The
// route falls back to the legacy hardcoded set when the table is empty so
// existing demos keep working out of the box.
// ---------------------------------------------------------------------------

export const quizzesTable = pgTable(
  "quizzes",
  {
    id: serial("id").primaryKey(),
    title: text("title").notNull(),
    subject: text("subject").notNull(),
    // Optional class scoping: if null, the quiz is globally visible. If set,
    // /v1/quizzes filters to quizzes whose class matches one of the
    // student's enrolled classes.
    class_id: integer("class_id").references(() => classesTable.id, {
      onDelete: "set null",
    }),
    teacher_id: integer("teacher_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    duration_minutes: integer("duration_minutes").notNull().default(15),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    teacher_idx: index("quizzes_teacher_idx").on(t.teacher_id),
    class_idx: index("quizzes_class_idx").on(t.class_id),
  }),
);
export type Quiz = typeof quizzesTable.$inferSelect;

/**
 * One row per question. `options` is a 2..6-element jsonb array of strings.
 * `correct_letter` is "A"|"B"|... matching the option order.
 */
export const quizQuestionsTable = pgTable(
  "quiz_questions",
  {
    id: serial("id").primaryKey(),
    quiz_id: integer("quiz_id")
      .notNull()
      .references(() => quizzesTable.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    options: jsonb("options").$type<string[]>().notNull(),
    correct_letter: text("correct_letter").notNull(),
    points: integer("points").notNull().default(10),
    order_idx: integer("order_idx").notNull().default(0),
  },
  (t) => ({ quiz_idx: index("quiz_questions_quiz_idx").on(t.quiz_id) }),
);
export type QuizQuestion = typeof quizQuestionsTable.$inferSelect;

/**
 * Persistent record of one student's attempt at one quiz. Powers the quiz
 * leaderboard and the teacher's "who attempted what" view. Only the most
 * recent attempt counts toward leaderboard ranking (we MAX(score) per
 * student in the SELECT — a re-take that scored worse doesn't penalize them).
 */
export const quizAttemptsTable = pgTable(
  "quiz_attempts",
  {
    id: serial("id").primaryKey(),
    quiz_id: integer("quiz_id")
      .notNull()
      .references(() => quizzesTable.id, { onDelete: "cascade" }),
    student_code: text("student_code").notNull(),
    student_name: text("student_name").notNull(),
    score: integer("score").notNull(), // 0..100 percent
    points_earned: integer("points_earned").notNull(),
    correct_answers: integer("correct_answers").notNull(),
    total_questions: integer("total_questions").notNull(),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    quiz_idx: index("quiz_attempts_quiz_idx").on(t.quiz_id),
    student_idx: index("quiz_attempts_student_idx").on(t.student_code),
  }),
);
export type QuizAttempt = typeof quizAttemptsTable.$inferSelect;

// ---------------------------------------------------------------------------
// Web Push (VAPID) subscriptions for the parent PWA.
//
// One row per (parent_phone, endpoint). We dedupe on `endpoint` because
// re-installing the PWA generates a new subscription URL but the underlying
// push service may already have an old one — letting both live in parallel
// would double-send the daily digest.
// ---------------------------------------------------------------------------
export const pushSubscriptionsTable = pgTable(
  "push_subscriptions",
  {
    id: serial("id").primaryKey(),
    parent_phone: text("parent_phone").notNull(),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    created_at: timestamp("created_at").defaultNow().notNull(),
    last_sent_at: timestamp("last_sent_at"),
  },
  (t) => ({
    endpoint_idx: uniqueIndex("push_subs_endpoint_idx").on(t.endpoint),
    phone_idx: index("push_subs_phone_idx").on(t.parent_phone),
  }),
);
export type PushSubscription = typeof pushSubscriptionsTable.$inferSelect;

// ---------------------------------------------------------------------------
// Class timetable. Admins/teachers populate one row per period in a class's
// weekly schedule. K9's presence monitor compares camera sightings against it
// to know where each student should be *right now*.
//
// Time-of-day is stored as `start_minute` / `end_minute` (minutes from
// midnight, 0..1439) — keeps comparisons trivial in SQL/JS without dragging
// timezone conversion into Postgres.
//
// `day_of_week`: ISO numbering 1=Mon .. 7=Sun (matches PostgreSQL EXTRACT(ISODOW)).
// ---------------------------------------------------------------------------
export const timetablePeriodsTable = pgTable(
  "timetable_periods",
  {
    id: serial("id").primaryKey(),
    class_id: integer("class_id")
      .notNull()
      .references(() => classesTable.id, { onDelete: "cascade" }),
    day_of_week: integer("day_of_week").notNull(),
    start_minute: integer("start_minute").notNull(),
    end_minute: integer("end_minute").notNull(),
    subject: text("subject").notNull(),
    room: text("room"),
    teacher_name: text("teacher_name"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    class_day_idx: index("timetable_class_day_idx").on(
      t.class_id,
      t.day_of_week,
    ),
  }),
);
export type TimetablePeriod = typeof timetablePeriodsTable.$inferSelect;

// ---------------------------------------------------------------------------
// Exam sessions. A teacher acting as supervisor creates an exam against a
// class. While it is `active`, student clients in that class can read
// /v1/student/exam/active and show a fullscreen countdown until
// `ends_at`. The supervisor can pause (status=paused, remaining_seconds
// captured), resume (recomputes ends_at), add time (pushes ends_at forward
// or grows remaining_seconds when paused), and finish.
//
// Only one non-finished exam per class is allowed (enforced by partial unique
// index on class_id where status != 'finished').
// ---------------------------------------------------------------------------
export const examSessionsTable = pgTable(
  "exam_sessions",
  {
    id: serial("id").primaryKey(),
    class_id: integer("class_id")
      .notNull()
      .references(() => classesTable.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // 'scheduled' | 'active' | 'paused' | 'finished'
    status: text("status").notNull().default("scheduled"),
    supervisor_user_id: integer("supervisor_user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "restrict" }),
    initial_seconds: integer("initial_seconds").notNull(),
    seconds_added: integer("seconds_added").notNull().default(0),
    // Wall-clock deadline while running. Null when scheduled or paused.
    ends_at: timestamp("ends_at"),
    // Captured remaining seconds while paused / scheduled.
    remaining_seconds: integer("remaining_seconds"),
    started_at: timestamp("started_at"),
    finished_at: timestamp("finished_at"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    class_active_idx: uniqueIndex("exam_class_one_open_idx")
      .on(t.class_id)
      .where(sql`status <> 'finished'`),
    class_idx: index("exam_class_idx").on(t.class_id),
  }),
);
export type ExamSession = typeof examSessionsTable.$inferSelect;

// ===========================================================================
// Question market — "education exchange" feature.
//
// Currency is **KP** (KobeAI Points). KP is the in-app reward unit; never
// call it "EduCoin" or "EC" anywhere.
//
// Tables:
//   market_questions  — pool of solvable questions, each with a KP reward.
//   question_locks    — a student "rents" exclusive answering time on a
//                       question (others can see but not answer until it
//                       expires or the locker submits a wrong answer).
//   kp_ledger         — append-only signed-delta history of every KP move.
//   student_kp        — denormalized fast-read balance keyed by user id.
//
// All KP-mutating operations MUST run inside a Drizzle transaction that
// updates both `student_kp.balance` and inserts a `kp_ledger` row, so the
// ledger sum always equals the cached balance.
// ===========================================================================
export const marketQuestionsTable = pgTable(
  "market_questions",
  {
    id: serial("id").primaryKey(),
    subject: text("subject").notNull(), // 'math' | 'physics' | 'coding' | 'geography' | 'history' | ...
    prompt: text("prompt").notNull(),
    choices: jsonb("choices").notNull(), // string[] of 2..6 options
    correct_index: integer("correct_index").notNull(),
    kp_reward: integer("kp_reward").notNull(), // KP awarded to the winning student
    // 'open' (anyone can answer or lock) | 'locked' (only locker can answer)
    // | 'won' (someone correctly answered) | 'expired' (no winner before expires_at)
    status: text("status").notNull().default("open"),
    won_by_user_id: integer("won_by_user_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    won_at: timestamp("won_at"),
    released_at: timestamp("released_at").defaultNow().notNull(),
    expires_at: timestamp("expires_at"), // null = no global deadline
    created_at: timestamp("created_at").defaultNow().notNull(),

    // --- Market-maker agent provenance -------------------------------------
    // Everything below is written by the question-market agent
    // (artifacts/api-server/src/lib/market-agent.ts). Rows an operator typed
    // by hand keep `source = 'admin'` and leave the rest null.
    topic: text("topic"), // "Newton's laws", "quadratic equations", …
    difficulty: text("difficulty"), // 'easy' | 'medium' | 'hard'
    form_level: text("form_level"), // "Form 1".."Form 6", null = any
    source: text("source").notNull().default("admin"), // 'admin' | 'agent'
    model: text("model"), // model that wrote it, e.g. "k9-qwen3-vl:latest"
    // Which cycle wrote it. Deliberately NOT a foreign key: market_agent_runs
    // is declared after this table and is a pure audit log, so a provenance
    // pointer here must never be able to block a question insert or reorder a
    // fresh-database migration.
    agent_run_id: integer("agent_run_id"),
    explanation: text("explanation"), // shown after a student answers
    // Normalised hash of the prompt, so the agent never mints the same
    // question twice. Null for legacy/admin rows (unique allows many nulls).
    fingerprint: text("fingerprint"),
    // 'approved' goes straight to the floor; 'pending' waits for a human;
    // 'rejected' failed the agent's own verification pass.
    review_status: text("review_status").notNull().default("approved"),
  },
  (t) => ({
    status_idx: index("market_q_status_idx").on(t.status),
    subject_idx: index("market_q_subject_idx").on(t.subject),
    fingerprint_idx: uniqueIndex("market_q_fingerprint_idx").on(t.fingerprint),
    review_idx: index("market_q_review_idx").on(t.review_status),
  }),
);
export type MarketQuestion = typeof marketQuestionsTable.$inferSelect;

export const questionLocksTable = pgTable(
  "question_locks",
  {
    id: serial("id").primaryKey(),
    question_id: integer("question_id")
      .notNull()
      .references(() => marketQuestionsTable.id, { onDelete: "cascade" }),
    student_id: integer("student_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    kp_cost: integer("kp_cost").notNull(),
    expires_at: timestamp("expires_at").notNull(),
    // Set when the lock is no longer in force: lock expired, locker submitted
    // a wrong answer, or someone (locker or other) won. While null AND
    // expires_at > now, this lock is "active".
    released_at: timestamp("released_at"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    // At most one active (released_at IS NULL) lock per question.
    one_active_per_q: uniqueIndex("question_lock_one_active_idx")
      .on(t.question_id)
      .where(sql`released_at IS NULL`),
    student_idx: index("question_lock_student_idx").on(t.student_id),
  }),
);
export type QuestionLock = typeof questionLocksTable.$inferSelect;

export const kpLedgerTable = pgTable(
  "kp_ledger",
  {
    id: serial("id").primaryKey(),
    user_id: integer("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    // Signed: positive for awards/grants/refunds, negative for spends.
    delta: integer("delta").notNull(),
    // 'membership_grant' | 'question_won' | 'lock_purchase' | 'lock_refund' | 'admin_adjust'
    reason: text("reason").notNull(),
    question_id: integer("question_id").references(
      () => marketQuestionsTable.id,
      { onDelete: "set null" },
    ),
    balance_after: integer("balance_after").notNull(),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    user_idx: index("kp_ledger_user_idx").on(t.user_id, t.created_at),
  }),
);
export type KpLedgerEntry = typeof kpLedgerTable.$inferSelect;

export const studentKpTable = pgTable("student_kp", {
  user_id: integer("user_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  balance: integer("balance").notNull().default(0),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});
export type StudentKp = typeof studentKpTable.$inferSelect;

// ---------------------------------------------------------------------------
// Pending KP grants — the membership grant runs in the payment-success
// transaction inside the central control plane, where the *subscription*
// row exists but the per-school student `users` row may not have been
// provisioned yet. We can't look up a `user_id` and we can't fail the
// payment over it, so we park the grant here keyed by `student_code` and
// drain it the next time that student touches a KP-aware endpoint
// (currently `GET /v1/student/market/me`).
//
// Each row is at-most-once: when claimed, `claimed_at` and the resulting
// `kp_ledger.id` are set in the same transaction that credits the
// student. Concurrent drain attempts use `WHERE claimed_at IS NULL` as
// the CAS guard.
// ---------------------------------------------------------------------------
export const kpPendingGrantsTable = pgTable(
  "kp_pending_grants",
  {
    id: serial("id").primaryKey(),
    student_code: text("student_code").notNull(),
    delta: integer("delta").notNull(),
    reason: text("reason").notNull(),
    created_at: timestamp("created_at").defaultNow().notNull(),
    claimed_at: timestamp("claimed_at"),
    claimed_ledger_id: integer("claimed_ledger_id").references(
      () => kpLedgerTable.id,
      {
        onDelete: "set null",
      },
    ),
  },
  (t) => ({
    student_unclaimed_idx: index("kp_pending_student_idx")
      .on(t.student_code)
      .where(sql`claimed_at IS NULL`),
  }),
);
export type KpPendingGrant = typeof kpPendingGrantsTable.$inferSelect;

// ===========================================================================
// Parent ↔ Student linking
// ===========================================================================
//
// A parent has its own user row (role="parent") and is linked to one or more
// students via `parent_children`. Linking uses a CLAIM CODE: the school
// issues a globally-unique code shaped like `<school-prefix>-XXXX-XXXX`
// (e.g. "MARI-7K3P-9XQ2"). Parent types or pastes the code, server hashes +
// looks up the row in `claim_codes`, consumes it, and inserts into
// `parent_children`. The school prefix means a parent with kids in 5
// different schools never has collisions and the code is self-describing.
// ---------------------------------------------------------------------------

export const parentChildrenTable = pgTable(
  "parent_children",
  {
    parent_user_id: integer("parent_user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    student_user_id: integer("student_user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    tenant_id: integer("tenant_id").references(() => tenantsTable.id, {
      onDelete: "set null",
    }),
    nickname: text("nickname"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.parent_user_id, t.student_user_id] }),
    parent_idx: index("parent_children_parent_idx").on(t.parent_user_id),
  }),
);
export type ParentChild = typeof parentChildrenTable.$inferSelect;

// Globally unique claim codes. We store ONLY a SHA-256 hash of the code
// (`code_hash`) so a DB dump can't be turned into a list of usable codes;
// `code_prefix` (the school slug part, e.g. "MARI") is kept in plaintext for
// display in the school-side "active codes" admin view. `consumed_by` flips
// from null → parent_user_id when claimed; we keep the row as an audit trail
// instead of deleting it. Per-school regeneration just inserts a new row and
// expires the old one (sets `expires_at` in the past).
export const claimCodesTable = pgTable(
  "claim_codes",
  {
    id: serial("id").primaryKey(),
    code_hash: text("code_hash").notNull(),
    code_prefix: text("code_prefix").notNull(),
    tenant_id: integer("tenant_id")
      .notNull()
      .references(() => tenantsTable.id, { onDelete: "cascade" }),
    student_user_id: integer("student_user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    issued_by: integer("issued_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    consumed_by: integer("consumed_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    consumed_at: timestamp("consumed_at"),
    expires_at: timestamp("expires_at"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    code_hash_idx: uniqueIndex("claim_codes_hash_idx").on(t.code_hash),
    student_idx: index("claim_codes_student_idx").on(t.student_user_id),
  }),
);
export type ClaimCode = typeof claimCodesTable.$inferSelect;

// ===========================================================================
// Stationery ordering
// ===========================================================================
//
// Super-admin owns the master catalog (`stationery_items`); each tenant can
// override `default_price_tsh` via `stationery_school_prices`. Procurement
// happens inside a `stationery_drives` window — only one open drive at a
// time per tenant (enforced by partial unique index). Inside the window,
// each student gets at most one `stationery_orders` row per drive (enforced
// by unique). The order has lines in `stationery_order_items`.
//
// Status machine for stationery_orders:
//   draft -> pending_parent_approval -> approved -> packed
//                                    \-> rejected
//
//   - draft: started by teacher in class, not yet sent to parent
//   - pending_parent_approval: parent gets push, can edit & approve
//   - approved: parent confirmed, total locked, included in compilation
//   - rejected: parent declined; archived but not in compilation
//   - packed: super-admin marked it as packed/shipped
//
// Compilation = SUM(qty) per item across all approved orders, grouped by
// tenant for per-school packing breakdown.
// ---------------------------------------------------------------------------

export const stationeryItemsTable = pgTable(
  "stationery_items",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    category: text("category").notNull().default("Other"),
    default_price_tsh: integer("default_price_tsh").notNull().default(0),
    unit: text("unit").notNull().default("each"), // "each" | "pack" | "ream"
    active: boolean("active").notNull().default(true),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    name_idx: uniqueIndex("stationery_items_name_idx").on(t.name),
  }),
);
export type StationeryItem = typeof stationeryItemsTable.$inferSelect;

export const stationerySchoolPricesTable = pgTable(
  "stationery_school_prices",
  {
    tenant_id: integer("tenant_id")
      .notNull()
      .references(() => tenantsTable.id, { onDelete: "cascade" }),
    item_id: integer("item_id")
      .notNull()
      .references(() => stationeryItemsTable.id, { onDelete: "cascade" }),
    price_tsh: integer("price_tsh").notNull(),
    updated_at: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.tenant_id, t.item_id] }) }),
);

export const stationeryDrivesTable = pgTable(
  "stationery_drives",
  {
    id: serial("id").primaryKey(),
    title: text("title").notNull(),
    description: text("description"),
    opens_at: timestamp("opens_at").defaultNow().notNull(),
    closes_at: timestamp("closes_at").notNull(),
    // open | closed | invoiced
    status: text("status").notNull().default("open"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    open_idx: uniqueIndex("stationery_drives_open_idx")
      .on(t.status)
      .where(sql`status = 'open'`),
  }),
);
export type StationeryDrive = typeof stationeryDrivesTable.$inferSelect;

export const stationeryOrdersTable = pgTable(
  "stationery_orders",
  {
    id: serial("id").primaryKey(),
    drive_id: integer("drive_id")
      .notNull()
      .references(() => stationeryDrivesTable.id, { onDelete: "cascade" }),
    tenant_id: integer("tenant_id")
      .notNull()
      .references(() => tenantsTable.id, { onDelete: "cascade" }),
    student_user_id: integer("student_user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    student_code: text("student_code").notNull(),
    student_name: text("student_name").notNull(),
    class_id: integer("class_id").references(() => classesTable.id, {
      onDelete: "set null",
    }),
    class_name: text("class_name"),
    parent_user_id: integer("parent_user_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    // Who drafted it: "teacher" | "parent"
    placed_by: text("placed_by").notNull().default("parent"),
    // draft | pending_parent_approval | approved | rejected | packed
    status: text("status").notNull().default("draft"),
    total_tsh: integer("total_tsh").notNull().default(0),
    notes: text("notes"),
    submitted_at: timestamp("submitted_at"),
    approved_at: timestamp("approved_at"),
    packed_at: timestamp("packed_at"),
    created_at: timestamp("created_at").defaultNow().notNull(),
    updated_at: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    drive_student_idx: uniqueIndex("stationery_orders_drive_student_idx").on(
      t.drive_id,
      t.student_user_id,
    ),
    tenant_idx: index("stationery_orders_tenant_idx").on(
      t.tenant_id,
      t.drive_id,
    ),
    status_idx: index("stationery_orders_status_idx").on(t.status, t.drive_id),
  }),
);
export type StationeryOrder = typeof stationeryOrdersTable.$inferSelect;

export const stationeryOrderItemsTable = pgTable(
  "stationery_order_items",
  {
    id: serial("id").primaryKey(),
    order_id: integer("order_id")
      .notNull()
      .references(() => stationeryOrdersTable.id, { onDelete: "cascade" }),
    item_id: integer("item_id")
      .notNull()
      .references(() => stationeryItemsTable.id, { onDelete: "restrict" }),
    item_name: text("item_name").notNull(), // snapshot for audit
    qty: integer("qty").notNull(),
    unit_price_tsh: integer("unit_price_tsh").notNull(),
    line_total_tsh: integer("line_total_tsh").notNull(),
  },
  (t) => ({
    order_item_idx: uniqueIndex("stationery_order_items_unique_idx").on(
      t.order_id,
      t.item_id,
    ),
  }),
);
export type StationeryOrderItem = typeof stationeryOrderItemsTable.$inferSelect;

// ===========================================================================
// MINI-APP STORE — developer accounts, mini-apps, installs, purchases.
// Apps are tiny JSON-defined experiences (flashcards, quizzes, readings,
// counters, timers) rendered by the built-in KobeAI mini-app runtime. Devs pay
// for an account and get revenue share when students pay for their apps.
// ===========================================================================

export const developersTable = pgTable(
  "developers",
  {
    id: serial("id").primaryKey(),
    email: text("email").notNull(),
    display_name: text("display_name").notNull(),
    password_hash: text("password_hash").notNull(),
    bio: text("bio"),
    website: text("website"),
    // "none" | "indie" | "studio"
    plan: text("plan").notNull().default("none"),
    // "inactive" | "pending_payment" | "active" | "expired"
    plan_status: text("plan_status").notNull().default("inactive"),
    plan_expires_at: timestamp("plan_expires_at"),
    payout_method: text("payout_method"), // "mpesa" | "bank"
    payout_account: text("payout_account"),
    // Lifetime stats (denormalized for speed)
    total_published_apps: integer("total_published_apps").notNull().default(0),
    total_installs: integer("total_installs").notNull().default(0),
    total_earnings_tsh: integer("total_earnings_tsh").notNull().default(0),
    total_earnings_kp: integer("total_earnings_kp").notNull().default(0),
    unpaid_balance_tsh: integer("unpaid_balance_tsh").notNull().default(0),
    unpaid_balance_kp: integer("unpaid_balance_kp").notNull().default(0),
    banned: boolean("banned").notNull().default(false),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    email_idx: uniqueIndex("developers_email_idx").on(t.email),
  }),
);
export type Developer = typeof developersTable.$inferSelect;

/** Subscription + payout history for developers. */
export const developerPaymentsTable = pgTable("developer_payments", {
  id: serial("id").primaryKey(),
  developer_id: integer("developer_id")
    .notNull()
    .references(() => developersTable.id, { onDelete: "cascade" }),
  // "subscription" (dev pays us) | "payout" (we pay dev)
  kind: text("kind").notNull(),
  plan: text("plan"), // for subscriptions: "indie" | "studio"
  amount_tsh: integer("amount_tsh").notNull(),
  reference: text("reference"), // M-Pesa reference or transaction id
  // "pending" | "verified" | "rejected"
  status: text("status").notNull().default("pending"),
  notes: text("notes"),
  verified_by: integer("verified_by").references(() => usersTable.id),
  verified_at: timestamp("verified_at"),
  created_at: timestamp("created_at").defaultNow().notNull(),
});

export const miniAppsTable = pgTable(
  "mini_apps",
  {
    id: serial("id").primaryKey(),
    developer_id: integer("developer_id")
      .notNull()
      .references(() => developersTable.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    icon: text("icon"), // single emoji or short string
    // "languages" | "math" | "science" | "history" | "wellness" | "fun" | "podcasts" | "other"
    category: text("category").notNull().default("other"),
    // "flashcards" | "quiz" | "reading" | "counter" | "timer"
    type: text("type").notNull(),
    // 0 = free
    price_kp: integer("price_kp").notNull().default(0),
    price_tsh: integer("price_tsh").notNull().default(0),
    // "draft" | "submitted" | "approved" | "rejected" | "removed"
    status: text("status").notNull().default("draft"),
    current_version_id: integer("current_version_id"),
    total_installs: integer("total_installs").notNull().default(0),
    total_completions: integer("total_completions").notNull().default(0),
    rating_sum: integer("rating_sum").notNull().default(0),
    rating_count: integer("rating_count").notNull().default(0),
    rejection_reason: text("rejection_reason"),
    created_at: timestamp("created_at").defaultNow().notNull(),
    updated_at: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    dev_slug_idx: uniqueIndex("mini_apps_dev_slug_idx").on(
      t.developer_id,
      t.slug,
    ),
    cat_status_idx: index("mini_apps_cat_status_idx").on(t.category, t.status),
  }),
);
export type MiniApp = typeof miniAppsTable.$inferSelect;

export const miniAppVersionsTable = pgTable(
  "mini_app_versions",
  {
    id: serial("id").primaryKey(),
    app_id: integer("app_id")
      .notNull()
      .references(() => miniAppsTable.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    manifest: jsonb("manifest").notNull(),
    // "submitted" | "approved" | "rejected"
    status: text("status").notNull().default("submitted"),
    reviewed_by: integer("reviewed_by").references(() => usersTable.id),
    reviewed_at: timestamp("reviewed_at"),
    review_notes: text("review_notes"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    app_version_idx: uniqueIndex("mini_app_versions_unique_idx").on(
      t.app_id,
      t.version,
    ),
  }),
);
export type MiniAppVersion = typeof miniAppVersionsTable.$inferSelect;

export const miniAppInstallsTable = pgTable(
  "mini_app_installs",
  {
    id: serial("id").primaryKey(),
    student_user_id: integer("student_user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    app_id: integer("app_id")
      .notNull()
      .references(() => miniAppsTable.id, { onDelete: "cascade" }),
    version_id: integer("version_id")
      .notNull()
      .references(() => miniAppVersionsTable.id),
    paid: boolean("paid").notNull().default(false),
    installed_at: timestamp("installed_at").defaultNow().notNull(),
    uninstalled_at: timestamp("uninstalled_at"),
  },
  (t) => ({
    unique_idx: uniqueIndex("mini_app_installs_unique_idx").on(
      t.student_user_id,
      t.app_id,
    ),
  }),
);
export type MiniAppInstall = typeof miniAppInstallsTable.$inferSelect;

export const miniAppPurchasesTable = pgTable("mini_app_purchases", {
  id: serial("id").primaryKey(),
  student_user_id: integer("student_user_id")
    .notNull()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  app_id: integer("app_id")
    .notNull()
    .references(() => miniAppsTable.id, { onDelete: "cascade" }),
  developer_id: integer("developer_id")
    .notNull()
    .references(() => developersTable.id),
  price_kp: integer("price_kp").notNull().default(0),
  price_tsh: integer("price_tsh").notNull().default(0),
  dev_share_kp: integer("dev_share_kp").notNull().default(0),
  dev_share_tsh: integer("dev_share_tsh").notNull().default(0),
  platform_share_kp: integer("platform_share_kp").notNull().default(0),
  platform_share_tsh: integer("platform_share_tsh").notNull().default(0),
  paid_at: timestamp("paid_at").defaultNow().notNull(),
});
export type MiniAppPurchase = typeof miniAppPurchasesTable.$inferSelect;

export const miniAppReviewsTable = pgTable(
  "mini_app_reviews",
  {
    id: serial("id").primaryKey(),
    app_id: integer("app_id")
      .notNull()
      .references(() => miniAppsTable.id, { onDelete: "cascade" }),
    student_user_id: integer("student_user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    rating: integer("rating").notNull(), // 1-5
    comment: text("comment"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    one_per_student_idx: uniqueIndex("mini_app_reviews_unique_idx").on(
      t.app_id,
      t.student_user_id,
    ),
  }),
);
export type MiniAppReview = typeof miniAppReviewsTable.$inferSelect;

// =====================================================================
// Ad Exchange — self-serve advertiser portal + cross-surface ad serving
// (parent PWA banners, mini-app interstitials).
// =====================================================================

/**
 * One row per advertiser company. The `balance_tsh` is decremented on every
 * billed event (impression for CPM, click for CPC, period start for flat).
 * `status` lets super-admin freeze a misbehaving advertiser without deleting
 * their history.
 */
export const advertisersTable = pgTable(
  "advertisers",
  {
    id: serial("id").primaryKey(),
    company_name: text("company_name").notNull(),
    contact_email: text("contact_email").notNull(),
    password_hash: text("password_hash").notNull(),
    balance_tsh: integer("balance_tsh").default(0).notNull(),
    status: text("status").default("active").notNull(), // active|suspended
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    email_unique: uniqueIndex("advertisers_email_idx").on(t.contact_email),
  }),
);
export type Advertiser = typeof advertisersTable.$inferSelect;

/**
 * One row per campaign. `pricing_model` decides what `bid_amount_tsh` means:
 *   cpm  — TSh per 1000 impressions (auction floor)
 *   cpc  — TSh per click (auction floor)
 *   flat — TSh per `flat_period_days`, guaranteed placement during window
 *
 * `targeting` is free-form jsonb so we can evolve targeting (region, grade,
 * device, language) without schema churn.
 */
export const adCampaignsTable = pgTable(
  "ad_campaigns",
  {
    id: serial("id").primaryKey(),
    advertiser_id: integer("advertiser_id")
      .notNull()
      .references(() => advertisersTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    pricing_model: text("pricing_model").notNull(), // cpm | cpc | flat
    bid_amount_tsh: integer("bid_amount_tsh").notNull(),
    daily_budget_tsh: integer("daily_budget_tsh").default(0).notNull(),
    total_budget_tsh: integer("total_budget_tsh").default(0).notNull(),
    spent_total_tsh: integer("spent_total_tsh").default(0).notNull(),
    spent_today_tsh: integer("spent_today_tsh").default(0).notNull(),
    spent_today_date: text("spent_today_date"), // ISO date for daily reset
    flat_period_days: integer("flat_period_days").default(7),
    placements: jsonb("placements").notNull(), // string[]
    targeting: jsonb("targeting"), // { age_min, age_max, region, grade, ... }
    starts_at: timestamp("starts_at").defaultNow().notNull(),
    ends_at: timestamp("ends_at"),
    status: text("status").default("draft").notNull(),
    // draft|active|paused|exhausted|ended|rejected
    created_at: timestamp("created_at").defaultNow().notNull(),
    updated_at: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    by_status_idx: index("ad_campaigns_status_idx").on(t.status),
    by_advertiser_idx: index("ad_campaigns_advertiser_idx").on(t.advertiser_id),
  }),
);
export type AdCampaign = typeof adCampaignsTable.$inferSelect;

/**
 * Creatives (the actual rendered units). One campaign can have multiple,
 * one per format (banner image, native title+body, interstitial, etc.).
 * `format` matches placement.allowed_formats so the engine picks the right
 * creative per slot.
 */
export const adCreativesTable = pgTable(
  "ad_creatives",
  {
    id: serial("id").primaryKey(),
    campaign_id: integer("campaign_id")
      .notNull()
      .references(() => adCampaignsTable.id, { onDelete: "cascade" }),
    format: text("format").notNull(),
    // banner|native|interstitial
    title: text("title").notNull(),
    body: text("body"),
    image_url: text("image_url"),
    cta_url: text("cta_url").notNull(),
    cta_label: text("cta_label").default("Learn more").notNull(),
    width: integer("width"),
    height: integer("height"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    by_campaign_idx: index("ad_creatives_campaign_idx").on(t.campaign_id),
  }),
);
export type AdCreative = typeof adCreativesTable.$inferSelect;

/**
 * Static catalog of ad slots the engine knows how to fill. Seeded at boot.
 * `floor_bid_tsh` is the minimum eCPM a campaign must beat to win the slot.
 */
export const adPlacementsTable = pgTable("ad_placements", {
  id: text("id").primaryKey(), // e.g. parent_app_home
  surface: text("surface").notNull(), // parent_app | miniapp
  description: text("description").notNull(),
  allowed_formats: jsonb("allowed_formats").notNull(), // string[]
  floor_bid_tsh: integer("floor_bid_tsh").default(0).notNull(),
  active: boolean("active").default(true).notNull(),
});
export type AdPlacement = typeof adPlacementsTable.$inferSelect;

/**
 * Every served ad creates an impression row. `charged_tsh` is non-zero only
 * for CPM and flat campaigns (clicks for CPC charge on the click event).
 * `user_id` is nullable since some surfaces (e.g. shared displays) may serve
 * pre-login.
 */
export const adImpressionsTable = pgTable(
  "ad_impressions",
  {
    id: serial("id").primaryKey(),
    campaign_id: integer("campaign_id")
      .notNull()
      .references(() => adCampaignsTable.id, { onDelete: "cascade" }),
    creative_id: integer("creative_id")
      .notNull()
      .references(() => adCreativesTable.id, { onDelete: "cascade" }),
    placement_id: text("placement_id").notNull(),
    user_id: integer("user_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    served_at: timestamp("served_at").defaultNow().notNull(),
    confirmed: boolean("confirmed").default(false).notNull(),
    charged_tsh: integer("charged_tsh").default(0).notNull(),
  },
  (t) => ({
    by_campaign_idx: index("ad_impressions_campaign_idx").on(t.campaign_id),
    by_served_idx: index("ad_impressions_served_idx").on(t.served_at),
  }),
);
export type AdImpression = typeof adImpressionsTable.$inferSelect;

export const adClicksTable = pgTable(
  "ad_clicks",
  {
    id: serial("id").primaryKey(),
    impression_id: integer("impression_id")
      .notNull()
      .references(() => adImpressionsTable.id, { onDelete: "cascade" }),
    campaign_id: integer("campaign_id")
      .notNull()
      .references(() => adCampaignsTable.id, { onDelete: "cascade" }),
    clicked_at: timestamp("clicked_at").defaultNow().notNull(),
    charged_tsh: integer("charged_tsh").default(0).notNull(),
  },
  (t) => ({
    by_campaign_idx: index("ad_clicks_campaign_idx").on(t.campaign_id),
  }),
);
export type AdClick = typeof adClicksTable.$inferSelect;

/**
 * Append-only ledger for advertiser money movements. `delta_tsh` positive =
 * topup, negative = ad spend or refund.
 */
export const adLedgerTable = pgTable(
  "ad_ledger",
  {
    id: serial("id").primaryKey(),
    advertiser_id: integer("advertiser_id")
      .notNull()
      .references(() => advertisersTable.id, { onDelete: "cascade" }),
    delta_tsh: integer("delta_tsh").notNull(),
    balance_after: integer("balance_after").notNull(),
    reason: text("reason").notNull(),
    // topup|cpm_impression|cpc_click|flat_period|admin_adjust|refund
    ref_id: integer("ref_id"), // impression_id / click_id / payment id
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    by_advertiser_idx: index("ad_ledger_advertiser_idx").on(t.advertiser_id),
  }),
);
export type AdLedger = typeof adLedgerTable.$inferSelect;

/**
 * Per-user-per-campaign frequency cap counter. Resets daily via the
 * `bucket_date` partition key. Cheap upsert + read on serve.
 */
export const adFrequencyCapsTable = pgTable(
  "ad_frequency_caps",
  {
    user_id: integer("user_id").notNull(),
    campaign_id: integer("campaign_id")
      .notNull()
      .references(() => adCampaignsTable.id, { onDelete: "cascade" }),
    bucket_date: text("bucket_date").notNull(), // ISO date YYYY-MM-DD
    count: integer("count").default(0).notNull(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [t.user_id, t.campaign_id, t.bucket_date],
    }),
  }),
);
export type AdFrequencyCap = typeof adFrequencyCapsTable.$inferSelect;

// ===========================================================================
// Question-market agent
// ===========================================================================
//
// The market is no longer hand-stocked. A K9 agent (see
// artifacts/api-server/src/lib/market-agent.ts) runs a cycle every few
// minutes against the school's own models and:
//
//   1. reads the floor          — how many open questions per subject, how
//                                 fast they are being won, which ones nobody
//                                 has touched;
//   2. reads the school         — weak topics rolled up in
//                                 student_learning_profile, subjects the
//                                 roster actually takes (student_subjects);
//   3. plans                    — how many questions to mint, per subject,
//                                 topic and difficulty;
//   4. writes and verifies      — generates each question, re-solves it in a
//                                 second pass, drops anything the two passes
//                                 disagree on;
//   5. prices                   — kp_reward from difficulty × scarcity;
//   6. sweeps                   — expires stale questions and releases dead
//                                 locks so the floor never silts up.
//
// One row per cycle, so an operator can see exactly what the agent did and
// why — the market spends real KP, so it is never a black box.
// ---------------------------------------------------------------------------
export const marketAgentRunsTable = pgTable(
  "market_agent_runs",
  {
    id: serial("id").primaryKey(),
    // 'schedule' (the in-process timer) | 'manual' (an operator pressed Run)
    // | 'restock' (floor dropped below the per-subject floor mid-cycle)
    trigger: text("trigger").notNull().default("schedule"),
    // 'running' | 'ok' | 'partial' | 'failed'
    status: text("status").notNull().default("running"),
    model: text("model"), // model the generation pass used, null when rule-based
    plan: jsonb("plan"), // [{ subject, topic, difficulty, count, reason }]
    generated: integer("generated").notNull().default(0),
    accepted: integer("accepted").notNull().default(0),
    rejected: integer("rejected").notNull().default(0),
    expired: integer("expired").notNull().default(0),
    locks_released: integer("locks_released").notNull().default(0),
    notes: text("notes"),
    error: text("error"),
    started_at: timestamp("started_at").defaultNow().notNull(),
    finished_at: timestamp("finished_at"),
  },
  (t) => ({
    started_idx: index("market_agent_runs_started_idx").on(t.started_at),
  }),
);
export type MarketAgentRun = typeof marketAgentRunsTable.$inferSelect;

// Operator-tunable knobs for the agent. Singleton row (id = 1) so the
// dashboard can edit it without a deploy; defaults below are what a school
// gets on first boot.
export const marketAgentSettingsTable = pgTable("market_agent_settings", {
  id: integer("id").primaryKey().default(1),
  enabled: boolean("enabled").notNull().default(true),
  // How many open, approved questions the agent tries to keep per subject.
  floor_per_subject: integer("floor_per_subject").notNull().default(6),
  // Hard ceiling on the whole open floor, so a runaway loop can't mint forever.
  max_open_questions: integer("max_open_questions").notNull().default(120),
  // Minutes between scheduled cycles. 0 disables the timer (manual only).
  cycle_minutes: integer("cycle_minutes").notNull().default(15),
  // Questions nobody has won after this many hours get expired by the sweep.
  stale_hours: integer("stale_hours").notNull().default(48),
  // KP band the pricing step is allowed to use.
  reward_min: integer("reward_min").notNull().default(50),
  reward_max: integer("reward_max").notNull().default(1500),
  // When true the agent parks new questions at review_status='pending' and a
  // human approves them before students ever see them.
  human_review: boolean("human_review").notNull().default(false),
  subjects: jsonb("subjects")
    .notNull()
    .default(sql`'[]'::jsonb`), // string[]; empty = derive from the roster
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});
export type MarketAgentSettings = typeof marketAgentSettingsTable.$inferSelect;

// ===========================================================================
// School setup, staff onboarding and paper intake
// ===========================================================================
//
// A school server ships with NO accounts. The person installing it opens the
// dashboard, types the school name and picks a setup password, and that call
// creates the tenant plus the first school administrator. The operator
// (KobepayTech) console is a different thing entirely: it is never part of
// the school install, and only appears when the server was started with
// K9_OPERATOR_SECRET and someone presents it (see routes/setup.ts).
// ---------------------------------------------------------------------------
export const schoolSetupTable = pgTable("school_setup", {
  id: integer("id").primaryKey().default(1),
  school_name: text("school_name").notNull(),
  // Argon/bcrypt hash of the setup password chosen during install. It is the
  // break-glass credential for re-running setup steps, NOT a login.
  setup_password_hash: text("setup_password_hash").notNull(),
  tenant_id: integer("tenant_id").references(() => tenantsTable.id, {
    onDelete: "set null",
  }),
  region: text("region"),
  motto: text("motto"),
  // Set once the install wizard finished. While null the dashboard shows the
  // wizard instead of the app.
  completed_at: timestamp("completed_at"),
  completed_by: integer("completed_by").references(() => usersTable.id, {
    onDelete: "set null",
  }),
  created_at: timestamp("created_at").defaultNow().notNull(),
});
export type SchoolSetup = typeof schoolSetupTable.$inferSelect;

// A QR code a teacher scans with their own phone. Scanning opens the
// personalisation form (name, age band, subjects, nickname, how K9 should
// talk to them); submitting it mints the teacher's account. The token itself
// is never stored — only its SHA-256 hash — so a database dump can't be
// turned into working staff logins.
export const teacherInvitesTable = pgTable(
  "teacher_invites",
  {
    id: serial("id").primaryKey(),
    token_hash: text("token_hash").notNull(),
    label: text("label"), // "Form 2 staff room", printed under the QR
    role: text("role").notNull().default("teacher"), // 'teacher' | 'admin'
    issued_by: integer("issued_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    max_uses: integer("max_uses").notNull().default(1),
    uses: integer("uses").notNull().default(0),
    expires_at: timestamp("expires_at").notNull(),
    revoked_at: timestamp("revoked_at"),
    last_used_at: timestamp("last_used_at"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    token_idx: uniqueIndex("teacher_invites_token_idx").on(t.token_hash),
  }),
);
export type TeacherInvite = typeof teacherInvitesTable.$inferSelect;

// What the teacher chose on the QR form. K9 reads this every time it speaks
// to them: the nickname it calls them, the language it briefs them in, how
// long the whisper should be.
export const staffProfilesTable = pgTable("staff_profiles", {
  user_id: integer("user_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  nickname: text("nickname"), // "Mwalimu Stephen" — what K9 calls them out loud
  age_band: text("age_band"), // '18-24' | '25-34' | '35-44' | '45-54' | '55+'
  language: text("language").notNull().default("sw"), // 'sw' | 'en'
  // How they teach — the agent uses it to pitch explanations and lesson plans.
  teaching_style: text("teaching_style"), // 'examples' | 'drill' | 'discussion' | 'visual'
  subjects: jsonb("subjects")
    .notNull()
    .default(sql`'[]'::jsonb`), // string[]
  classes: jsonb("classes")
    .notNull()
    .default(sql`'[]'::jsonb`), // string[] e.g. ["Form 2A"]
  briefing_length: text("briefing_length").notNull().default("short"), // 'short' | 'normal' | 'detailed'
  voice: text("voice"), // preferred TTS voice id
  // Where they are in the onboarding walk: 'profile' → 'roster' → 'faces'
  // → 'subjects' → 'done'.
  onboarding_step: text("onboarding_step").notNull().default("profile"),
  invite_id: integer("invite_id").references(() => teacherInvitesTable.id, {
    onDelete: "set null",
  }),
  created_at: timestamp("created_at").defaultNow().notNull(),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});
export type StaffProfile = typeof staffProfilesTable.$inferSelect;

// A photo (or scanned page) of a printed class list or subject-option sheet
// that the teacher shot with their phone. The vision model reads it, the
// agent structures it into rows, the teacher checks the preview, then
// commits — which is what actually creates students / subject rows.
//
// Nothing is written into `users` until `committed_at` is set: the OCR pass
// is always a proposal a human approves.
export const paperImportsTable = pgTable(
  "paper_imports",
  {
    id: serial("id").primaryKey(),
    kind: text("kind").notNull(), // 'roster' | 'subjects'
    // 'uploaded' → 'reading' → 'parsed' → 'committed', or 'failed'
    status: text("status").notNull().default("uploaded"),
    uploaded_by: integer("uploaded_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    class_name: text("class_name"), // "Form 2A" — the class the sheet belongs to
    form_level: text("form_level"), // "Form 2"
    page_count: integer("page_count").notNull().default(1),
    ocr_text: text("ocr_text"), // raw text the vision model read back
    // Structured proposal the teacher edits before committing.
    // roster:   [{ name, student_code?, sex?, stream?, confidence }]
    // subjects: [{ name, subjects: string[], confidence }]
    parsed: jsonb("parsed")
      .notNull()
      .default(sql`'[]'::jsonb`),
    model: text("model"),
    error: text("error"),
    created_count: integer("created_count").notNull().default(0),
    updated_count: integer("updated_count").notNull().default(0),
    committed_at: timestamp("committed_at"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    kind_idx: index("paper_imports_kind_idx").on(t.kind, t.status),
  }),
);
export type PaperImport = typeof paperImportsTable.$inferSelect;

// Which subjects a student actually takes. Form 3 splits into science / arts
// streams, so "everyone sits every paper" is wrong from Form 3 up: the
// timetable engine, the exam results view and the market agent all read this
// so a student is never quizzed on a subject they dropped.
export const studentSubjectsTable = pgTable(
  "student_subjects",
  {
    student_id: integer("student_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    subject: text("subject").notNull(),
    // 'manual' (typed by staff) | 'paper' (read off a photographed sheet)
    source: text("source").notNull().default("manual"),
    paper_import_id: integer("paper_import_id").references(
      () => paperImportsTable.id,
      {
        onDelete: "set null",
      },
    ),
    confidence: integer("confidence"), // 0-100, how sure the reader was
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.student_id, t.subject] }),
    subject_idx: index("student_subjects_subject_idx").on(t.subject),
  }),
);
export type StudentSubject = typeof studentSubjectsTable.$inferSelect;

// ===========================================================================
// School fees — the money ledger
// ===========================================================================
//
// `student_kp` is a REWARDS balance. It is not, and must never become, an
// account receivable: one is points a child won answering a physics question,
// the other is shillings the school is owed. They are counted in different
// units, owed to different people, and audited by different rules.
//
// School fees live here instead, on the same discipline the KP ledger already
// follows: `fee_transactions` is append-only and signed, `fee_accounts` is the
// denormalised fast read, and every mutation writes both inside one
// transaction so the sum of the ledger always equals the cached balance. A
// bursar's trust in this is worth more than any feature built on top of it,
// and it is lost the first time two screens disagree.
//
// Sign convention, stated once: a balance is what the student OWES.
//   charge  → delta positive (the school is owed more)
//   payment → delta negative (the debt shrinks)
//   waiver  → delta negative (the school forgives it)
//   reversal→ the opposite sign of whatever it reverses
// Nothing is ever deleted or edited; a mistake is corrected by a reversal,
// so the history of a disputed account is always reconstructable.
// ---------------------------------------------------------------------------

export const feeStructuresTable = pgTable(
  "fee_structures",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(), // "Form 2 — Term 1 2026"
    form_level: text("form_level"), // "Form 2"; null = every student
    term: text("term").notNull(), // "2026-T1"
    // [{ label: "Tuition", amount_tsh: 180000 }, …] — what the parent is shown
    // on the invoice, so "what am I paying for" always has an answer.
    items: jsonb("items")
      .notNull()
      .default(sql`'[]'::jsonb`),
    total_tsh: integer("total_tsh").notNull(), // validated against items on write
    active: boolean("active").notNull().default(true),
    created_by: integer("created_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    term_idx: index("fee_structures_term_idx").on(t.term, t.form_level),
  }),
);
export type FeeStructure = typeof feeStructuresTable.$inferSelect;

export const feeAccountsTable = pgTable("fee_accounts", {
  student_id: integer("student_id")
    .primaryKey()
    .references(() => usersTable.id, { onDelete: "cascade" }),
  charged_tsh: integer("charged_tsh").notNull().default(0),
  paid_tsh: integer("paid_tsh").notNull().default(0),
  waived_tsh: integer("waived_tsh").notNull().default(0),
  // charged - paid - waived. Positive = the student owes it.
  balance_tsh: integer("balance_tsh").notNull().default(0),
  last_transaction_at: timestamp("last_transaction_at"),
  updated_at: timestamp("updated_at").defaultNow().notNull(),
});
export type FeeAccount = typeof feeAccountsTable.$inferSelect;

export const feeTransactionsTable = pgTable(
  "fee_transactions",
  {
    id: serial("id").primaryKey(),
    student_id: integer("student_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // 'charge' | 'payment' | 'waiver' | 'reversal'
    delta_tsh: integer("delta_tsh").notNull(), // signed, see the convention above
    balance_after_tsh: integer("balance_after_tsh").notNull(),
    method: text("method"), // 'mpesa' | 'cash' | 'bank' | 'waiver' | null on charges
    // The M-Pesa receipt, bank slip or cash-book number. For payments this is
    // the anti-double-post key: see the partial unique index below.
    reference: text("reference"),
    term: text("term"),
    fee_structure_id: integer("fee_structure_id").references(
      () => feeStructuresTable.id,
      {
        onDelete: "set null",
      },
    ),
    note: text("note"),
    // When the money actually moved, which is not when we typed it in. A
    // fortnight-old M-Pesa confirmation read off a statement backdates here.
    received_at: timestamp("received_at").defaultNow().notNull(),
    entered_by: integer("entered_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    reverses_id: integer("reverses_id"), // the fee_transactions.id this undoes
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    student_idx: index("fee_tx_student_idx").on(t.student_id, t.created_at),
    term_idx: index("fee_tx_term_idx").on(t.term),
    // One M-Pesa receipt, one payment. The single most important control in
    // this table: a statement photographed twice, or a confirmation the bursar
    // already typed in, cannot be posted again.
    reference_idx: uniqueIndex("fee_tx_reference_idx")
      .on(t.reference)
      .where(sql`kind = 'payment' AND reference IS NOT NULL`),
    // A fee structure is charged to a student at most once, so re-running the
    // term's billing is safe.
    charge_once_idx: uniqueIndex("fee_tx_charge_once_idx")
      .on(t.student_id, t.fee_structure_id)
      .where(sql`kind = 'charge' AND fee_structure_id IS NOT NULL`),
  }),
);
export type FeeTransaction = typeof feeTransactionsTable.$inferSelect;

// How a payment came to be attached to a student. Every posted payment that
// the reconciliation agent proposed carries one of these, so "why is this
// parent's money on this child's account" always has a recorded answer and a
// named human who agreed with it.
export const paymentMatchesTable = pgTable(
  "payment_matches",
  {
    id: serial("id").primaryKey(),
    transaction_id: integer("transaction_id")
      .notNull()
      .references(() => feeTransactionsTable.id, { onDelete: "cascade" }),
    paper_import_id: integer("paper_import_id").references(
      () => paperImportsTable.id,
      {
        onDelete: "set null",
      },
    ),
    // The central `subscription_payments` row, when the money came through
    // M-Pesa via the control plane rather than off a statement.
    central_payment_id: integer("central_payment_id"),
    payer_name: text("payer_name"),
    payer_phone: text("payer_phone"),
    amount_tsh: integer("amount_tsh").notNull(),
    receipt: text("receipt"),
    // 'phone' | 'name' | 'name+amount' | 'manual' — how the candidate was found
    matched_by: text("matched_by").notNull(),
    confidence: integer("confidence"), // 0-100
    reason: text("reason"), // "parent phone +255 7xx xxx 123, exact balance"
    confirmed_by: integer("confirmed_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    confirmed_at: timestamp("confirmed_at"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    tx_idx: index("payment_matches_tx_idx").on(t.transaction_id),
  }),
);
export type PaymentMatch = typeof paymentMatchesTable.$inferSelect;

// ===========================================================================
// Skills — turning a teacher's marking into a learning profile
// ===========================================================================
//
// A score is not a diagnosis. "62% in Chemistry" tells a teacher nothing they
// can act on; "strong on atomic structure, weak on balancing equations and
// the mole concept" tells them what to teach on Tuesday. Two students can sit
// on the same 62% and need completely opposite interventions.
//
// So K9 models SKILLS, not subjects. It does not mark anything: the teacher
// marks exactly as they always have, and K9 reads the marking they already
// did. Every tick, cross, part-mark and correction on a paper is a labelled
// data point about one skill, and the teacher's mark is always the
// authoritative one — where K9's own reading disagreed, the disagreement is
// recorded (marking_feedback) so the gap between what K9 thinks is right and
// what teachers actually accept is measurable rather than assumed.
//
//   marked paper  →  graded_paper_items  (already exists)
//                 →  map each item to a skill
//                 →  classify WHY the mark was lost
//                 →  skill_observations   (append-only evidence)
//                 →  student_skill_mastery (decayed rolling score)
//
// The evidence table is the source of truth; mastery is a cache that can be
// rebuilt from it at any time, exactly like the fee ledger's balances.
// ---------------------------------------------------------------------------

export const skillsTable = pgTable(
  "skills",
  {
    id: serial("id").primaryKey(),
    subject: text("subject").notNull(), // "Mathematics"
    // Stable dotted code, e.g. "MATH.ALG.REARRANGE". Referenced by the
    // mapper's model prompt as a closed vocabulary, so a model can only
    // choose an existing skill and can never invent one.
    code: text("code").notNull(),
    name: text("name").notNull(), // "Algebraic rearrangement"
    strand: text("strand"), // "Algebra" — how the profile groups them
    form_level: text("form_level"), // "Form 2"; null = taught across forms
    syllabus_ref: text("syllabus_ref"), // NECTA topic reference where known
    // Words that identify this skill in a question. The deterministic mapper
    // scores against these; the model only ever sees what they miss.
    keywords: jsonb("keywords")
      .notNull()
      .default(sql`'[]'::jsonb`),
    active: boolean("active").notNull().default(true),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    code_idx: uniqueIndex("skills_code_idx").on(t.subject, t.code),
    subject_idx: index("skills_subject_idx").on(t.subject, t.active),
  }),
);
export type Skill = typeof skillsTable.$inferSelect;

/**
 * One row per marked question, per skill. Append-only: this is the evidence,
 * and `student_skill_mastery` is only a cache computed from it.
 */
export const skillObservationsTable = pgTable(
  "skill_observations",
  {
    id: serial("id").primaryKey(),
    student_id: integer("student_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    skill_id: integer("skill_id").references(() => skillsTable.id, {
      onDelete: "set null",
    }),
    // graded_paper_items.id. Not a foreign key: that table is created by raw
    // SQL at runtime (routes/teacher-lens.ts) as well as declared here, and a
    // constraint across the two definitions would be a boot-order hazard for
    // no benefit — the evidence stands on its own.
    paper_item_id: integer("paper_item_id"),
    paper_id: integer("paper_id"),
    source: text("source").notNull().default("paper"), // 'paper' | 'quiz' | 'retest' | 'manual'
    // 0-100. marks_awarded/marks_possible where the teacher gave part marks,
    // otherwise 100 for a tick and 0 for a cross. Part marks are the whole
    // point: "nearly right" and "no idea" are different diagnoses.
    ratio: integer("ratio").notNull(),
    marks_awarded: integer("marks_awarded"),
    marks_possible: integer("marks_possible"),
    // Why the mark was lost. Null when the answer was fully correct.
    // 'concept' | 'calculation' | 'careless' | 'incomplete' | 'terminology'
    // | 'formula' | 'reasoning' | 'language' | 'unanswered'
    error_type: text("error_type"),
    // 'keyword' | 'model' | 'teacher' | 'topic' — how this item reached this
    // skill, so a bad mapping can be found and the mapper improved.
    mapped_by: text("mapped_by").notNull().default("keyword"),
    map_confidence: integer("map_confidence"), // 0-100
    observed_at: timestamp("observed_at").defaultNow().notNull(),
  },
  (t) => ({
    student_skill_idx: index("skill_obs_student_skill_idx").on(
      t.student_id,
      t.skill_id,
      t.observed_at,
    ),
    skill_idx: index("skill_obs_skill_idx").on(t.skill_id, t.observed_at),
    // One observation per marked question. Re-indexing a paper must not
    // double-count the same tick.
    item_idx: uniqueIndex("skill_obs_item_idx")
      .on(t.paper_item_id)
      .where(sql`paper_item_id IS NOT NULL`),
  }),
);
export type SkillObservation = typeof skillObservationsTable.$inferSelect;

/**
 * The rolling picture, recomputed from `skill_observations` whenever new
 * evidence lands. Every field is derived — drop this table and it rebuilds.
 */
export const studentSkillMasteryTable = pgTable(
  "student_skill_mastery",
  {
    student_id: integer("student_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    skill_id: integer("skill_id")
      .notNull()
      .references(() => skillsTable.id, { onDelete: "cascade" }),
    // 0-100, time-decayed so last term's struggle does not outweigh this
    // week's improvement.
    mastery: integer("mastery").notNull(),
    // 0-100: how much evidence sits behind that number. A 31% off one
    // question is a hint; a 31% off nine is a diagnosis, and the UI must be
    // able to tell a teacher which one they are looking at.
    confidence: integer("confidence").notNull().default(0),
    // Percentage points, recent evidence minus older. Positive = improving.
    trend: integer("trend").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    marks_awarded: integer("marks_awarded").notNull().default(0),
    marks_possible: integer("marks_possible").notNull().default(0),
    // The most common error type on this skill — "they know the concept and
    // keep dropping the arithmetic" is a different lesson from "they have
    // never understood it".
    dominant_error: text("dominant_error"),
    last_seen_at: timestamp("last_seen_at"),
    updated_at: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.student_id, t.skill_id] }),
    skill_idx: index("skill_mastery_skill_idx").on(t.skill_id, t.mastery),
  }),
);
export type StudentSkillMastery = typeof studentSkillMasteryTable.$inferSelect;

/**
 * Teacher authority, made measurable.
 *
 * When the lens or a vision pass proposed a mark and the teacher awarded a
 * different one, the teacher wins — always, without argument. But the
 * disagreement is worth keeping: it is the only honest measure of whether
 * K9's reading of an answer matches what teachers actually accept, and it is
 * what any future auto-marking would have to earn its way past.
 */
export const markingFeedbackTable = pgTable(
  "marking_feedback",
  {
    id: serial("id").primaryKey(),
    paper_item_id: integer("paper_item_id"),
    paper_id: integer("paper_id"),
    student_id: integer("student_id").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    skill_id: integer("skill_id").references(() => skillsTable.id, {
      onDelete: "set null",
    }),
    subject: text("subject"),
    ai_is_correct: boolean("ai_is_correct"),
    ai_marks_awarded: integer("ai_marks_awarded"),
    teacher_is_correct: boolean("teacher_is_correct").notNull(),
    teacher_marks_awarded: integer("teacher_marks_awarded"),
    marks_possible: integer("marks_possible"),
    agreed: boolean("agreed").notNull(),
    question_text: text("question_text"),
    student_answer: text("student_answer"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    agreed_idx: index("marking_feedback_agreed_idx").on(
      t.subject,
      t.agreed,
      t.created_at,
    ),
  }),
);
export type MarkingFeedback = typeof markingFeedbackTable.$inferSelect;

/**
 * Voice enrolment for classroom speaker identification.
 *
 * This is biometric data belonging to children, so the consent columns are
 * NOT NULL rather than advisory: there is no way to write a profile row
 * without recording who authorised it and when. A comment saying "get consent
 * first" is not a control; a NOT NULL column is.
 *
 * What is stored is the embedding, never the recording. Enrolment audio is
 * turned into a vector and discarded in the same request — see
 * `docs/K9_VOICE_IDENTITY.md`. The per-sample rows exist so a profile can be
 * rebuilt or a bad sample dropped without asking a child to record again, and
 * they hold vectors too, not audio.
 *
 * `model` and `model_revision` are part of the identity of a profile: embeddings
 * from different models are not comparable, so a model upgrade must invalidate
 * every profile rather than silently compare across spaces.
 */
export const voiceProfilesTable = pgTable(
  "voice_profiles",
  {
    id: serial("id").primaryKey(),
    student_id: integer("student_id")
      .references(() => usersTable.id, { onDelete: "cascade" })
      .notNull(),
    student_code: text("student_code").notNull(),
    class_id: integer("class_id").references(() => classesTable.id, {
      onDelete: "set null",
    }),
    /** Unit-length centroid of the sample embeddings. */
    embedding: jsonb("embedding").notNull(),
    dims: integer("dims").notNull(),
    sample_count: integer("sample_count").notNull(),
    model: text("model").notNull(),
    model_revision: text("model_revision").notNull(),
    /** Who authorised this child's voice being enrolled, and when. */
    consent_reference: text("consent_reference").notNull(),
    consent_recorded_at: timestamp("consent_recorded_at").notNull(),
    consent_by: text("consent_by").notNull(),
    enrolled_by: integer("enrolled_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    /**
     * Retention is set at enrolment, not bolted on. A profile past this date is
     * deleted by the retention sweep whatever else is happening.
     */
    expires_at: timestamp("expires_at").notNull(),
    /** A school can switch recognition off for one child without deleting them. */
    active: boolean("active").notNull().default(true),
    created_at: timestamp("created_at").defaultNow().notNull(),
    updated_at: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    // One live profile per student per model. Re-enrolment replaces rather than
    // accumulating: two centroids for one child would make identification
    // depend on which row was read first.
    student_model_idx: uniqueIndex("voice_profiles_student_model_idx").on(
      t.student_id,
      t.model,
    ),
    // The hot query is "profiles for the class that is in this room now".
    class_active_idx: index("voice_profiles_class_active_idx").on(
      t.class_id,
      t.active,
    ),
    expiry_idx: index("voice_profiles_expiry_idx").on(t.expires_at),
  }),
);
export type VoiceProfile = typeof voiceProfilesTable.$inferSelect;

/**
 * The individual enrolment utterances behind a profile — as embeddings.
 *
 * Several samples are taken because a child's voice moves with distance,
 * illness, emotion and microphone position, and a centroid built from one
 * close-mic sentence matches nothing said from the back of the room.
 */
export const voiceEnrollmentSamplesTable = pgTable(
  "voice_enrollment_samples",
  {
    id: serial("id").primaryKey(),
    profile_id: integer("profile_id")
      .references(() => voiceProfilesTable.id, { onDelete: "cascade" })
      .notNull(),
    embedding: jsonb("embedding").notNull(),
    /** Seconds of speech this sample carried, for spotting too-short prompts. */
    seconds: integer("seconds"),
    /** Cosine of this sample against the final centroid; outliers are visible. */
    agreement: integer("agreement"),
    prompt: text("prompt"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    profile_idx: index("voice_enrollment_samples_profile_idx").on(t.profile_id),
  }),
);
export type VoiceEnrollmentSample =
  typeof voiceEnrollmentSamplesTable.$inferSelect;

/**
 * Every read, write and deletion of a voice profile.
 *
 * Biometric handling that cannot be audited cannot be shown to be lawful, and a
 * parent asking "what did you do with my child's voice?" deserves an answer
 * that is not "we think nothing". Rows survive the profile they describe —
 * `student_code` is plain text, not a foreign key — because the most important
 * audit entry is the deletion itself.
 */
export const voiceAuditTable = pgTable(
  "voice_audit",
  {
    id: serial("id").primaryKey(),
    student_code: text("student_code").notNull(),
    // "enrolled" | "re_enrolled" | "deactivated" | "deleted" | "expired" | "exported"
    action: text("action").notNull(),
    actor_id: integer("actor_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    actor_role: text("actor_role"),
    detail: text("detail"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    student_idx: index("voice_audit_student_idx").on(
      t.student_code,
      t.created_at,
    ),
    action_idx: index("voice_audit_action_idx").on(t.action, t.created_at),
  }),
);
export type VoiceAudit = typeof voiceAuditTable.$inferSelect;

/**
 * Classroom questions, mapped to the skill they were about.
 *
 * This is deliberately NOT `skill_observations`, and the distinction is the
 * whole design. An observation is a mark a teacher awarded: evidence of what a
 * student can *do*. A question is evidence of what a student is *thinking
 * about*, and the two must never be added together.
 *
 * Feeding questions into mastery would invert the thing it is meant to measure.
 * A confident, curious student asks the most questions; a lost, silent one asks
 * none. Score them by what they asked and the curious child looks weak and the
 * struggling child looks fine — and worse, the class learns that asking is
 * punished. `recomputeMastery()` reads only `skill_observations`, so nothing
 * here can reach a mastery score.
 *
 * What a question does move is *priority*: which topic to reteach, and to whom.
 * "Eleven children asked about negative multiplication this week" is the single
 * most useful line on a teacher's end-of-lesson summary, and it needs no one to
 * be named.
 *
 * `student_id` is nullable on purpose. When voice identification refuses to
 * attribute — which `docs/K9_VOICE_IDENTITY.md` expects to be common — the
 * question is still worth every bit of its class-level value. A question with
 * no name attached is not a failure; guessing the name would be.
 */
export const classroomSkillQuestionsTable = pgTable(
  "classroom_skill_questions",
  {
    id: serial("id").primaryKey(),
    /** Null whenever attribution was refused. The question still counts. */
    student_id: integer("student_id").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    class_id: integer("class_id").references(() => classesTable.id, {
      onDelete: "set null",
    }),
    /** Null when the mapper could not place the question on the syllabus. */
    skill_id: integer("skill_id").references(() => skillsTable.id, {
      onDelete: "set null",
    }),
    subject: text("subject"),
    period_id: integer("period_id"),
    question_text: text("question_text").notNull(),
    // 'classroom_voice' | 'kobe_chat' | 'lens'
    source: text("source").notNull().default("classroom_voice"),
    // 'keyword' | 'model' | 'topic' — how this question reached this skill.
    mapped_by: text("mapped_by"),
    map_confidence: integer("map_confidence"),
    /** 0-100 from the speaker gate, kept so a threshold change can be replayed. */
    attribution_confidence: integer("attribution_confidence"),
    /** The `classroom_discussion_insights` row this came from. */
    insight_id: integer("insight_id"),
    asked_at: timestamp("asked_at").defaultNow().notNull(),
  },
  (t) => ({
    skill_time_idx: index("classroom_questions_skill_time_idx").on(
      t.skill_id,
      t.asked_at,
    ),
    class_time_idx: index("classroom_questions_class_time_idx").on(
      t.class_id,
      t.asked_at,
    ),
    student_time_idx: index("classroom_questions_student_time_idx").on(
      t.student_id,
      t.asked_at,
    ),
    // One question per insight row. Re-running the mapper over a lesson must
    // not make a topic look twice as asked-about as it was.
    insight_idx: uniqueIndex("classroom_questions_insight_idx")
      .on(t.insight_id)
      .where(sql`insight_id IS NOT NULL`),
  }),
);
export type ClassroomSkillQuestion =
  typeof classroomSkillQuestionsTable.$inferSelect;

/**
 * A live lesson in one room: the mode the teacher has KobeAI in, and whether
 * it is currently muted.
 *
 * Separate from `timetable_periods` because the timetable says what *should* be
 * happening and this says what *is*. A teacher who starts late, swaps rooms or
 * mutes KobeAI for five minutes is changing this, not the timetable.
 */
export const classroomSessionsTable = pgTable(
  "classroom_sessions",
  {
    id: serial("id").primaryKey(),
    class_id: integer("class_id")
      .notNull()
      .references(() => classesTable.id, { onDelete: "cascade" }),
    period_id: integer("period_id"),
    subject: text("subject"),
    // 'listen' | 'qa' | 'teacher_assist' | 'quiz' | 'lesson'
    mode: text("mode").notNull().default("listen"),
    /** Silence to the room, never amnesia in the record. */
    muted_until: timestamp("muted_until"),
    kiosk_id: text("kiosk_id"),
    started_at: timestamp("started_at").defaultNow().notNull(),
    ended_at: timestamp("ended_at"),
  },
  (t) => ({
    // One live session per class. A second TV in the same room joining must not
    // create a rival session with its own mode.
    live_idx: uniqueIndex("classroom_sessions_live_idx")
      .on(t.class_id)
      .where(sql`ended_at IS NULL`),
    started_idx: index("classroom_sessions_started_idx").on(t.started_at),
  }),
);
export type ClassroomSession = typeof classroomSessionsTable.$inferSelect;

/**
 * Questions waiting for the room's one loudspeaker.
 *
 * Keyed on `speaker` — the diarizer's per-recording label — and not on a
 * student. `student_code` is attached only when the voice gate was confident,
 * and stays null otherwise, forever. An unidentified child still gets their
 * answer; the card just says "Someone in Form 2A".
 *
 * This is operational state with a lifetime of minutes. The permanent learning
 * record of the same question is `classroom_skill_questions`, written through
 * `POST /v1/classroom/insights`, which survives long after the queue is empty.
 */
export const classroomAnswerQueueTable = pgTable(
  "classroom_answer_queue",
  {
    id: serial("id").primaryKey(),
    session_id: integer("session_id")
      .notNull()
      .references(() => classroomSessionsTable.id, { onDelete: "cascade" }),
    class_id: integer("class_id"),
    /** The diarizer's label, e.g. "SPEAKER_00". Always present. */
    speaker: text("speaker").notNull(),
    /** Null unless identification was accepted. Never a best guess. */
    student_code: text("student_code"),
    attribution_confidence: integer("attribution_confidence"),
    subject: text("subject"),
    /** 'timetable' | 'mentioned' | 'continuation' | 'default' */
    routed_by: text("routed_by"),
    voice: text("voice"),
    transcript: text("transcript").notNull(),
    answer: text("answer"),
    // 'queued' | 'answering' | 'spoken' | 'shown' | 'expired'
    status: text("status").notNull().default("queued"),
    /** False when the mode or a mute means this is screen-only. */
    answer_aloud: boolean("answer_aloud").notNull().default(true),
    created_at: timestamp("created_at").defaultNow().notNull(),
    spoken_at: timestamp("spoken_at"),
  },
  (t) => ({
    session_status_idx: index("answer_queue_session_status_idx").on(
      t.session_id,
      t.status,
      t.created_at,
    ),
    // Round-robin fairness counts how many of a speaker's questions have been
    // spoken this session. That is derived, never stored: a per-row counter
    // drifts the moment one row is updated and its siblings are not.
    speaker_idx: index("answer_queue_speaker_idx").on(
      t.session_id,
      t.speaker,
      t.status,
    ),
    // At most one thing coming out of the loudspeaker per room.
    speaking_idx: uniqueIndex("answer_queue_speaking_idx")
      .on(t.session_id)
      .where(sql`status = 'answering'`),
  }),
);
export type ClassroomAnswerQueueItem =
  typeof classroomAnswerQueueTable.$inferSelect;

/**
 * What a student did on their own tablet.
 *
 * Every interaction is recorded; `moves_mastery` says whether the evidence gate
 * (`lib/evidence.ts`) judged it a measurement. Storing the verdict alongside
 * the event means a later change to the rules can be replayed against what
 * actually happened, rather than silently rewriting history — and it makes the
 * rule auditable: anyone can ask how many hinted answers were ever counted as
 * mastery, and the answer should be none.
 *
 * Attribution needs no gate here. A tablet session is authoritative identity;
 * the child signed in.
 */
export const studentInteractionsTable = pgTable(
  "student_interactions",
  {
    id: serial("id").primaryKey(),
    student_id: integer("student_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** One of lib/evidence.ts EVIDENCE_KINDS. */
    kind: text("kind").notNull(),
    subject: text("subject"),
    skill_id: integer("skill_id").references(() => skillsTable.id, {
      onDelete: "set null",
    }),
    /** Was help given before this attempt? A hinted right answer is not mastery. */
    assisted: boolean("assisted").notNull().default(false),
    correct: boolean("correct"),
    moves_mastery: boolean("moves_mastery").notNull().default(false),
    detail: text("detail"),
    created_at: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => ({
    student_time_idx: index("student_interactions_student_time_idx").on(
      t.student_id,
      t.created_at,
    ),
    // The audit query: which interactions were ever allowed to move mastery.
    moves_idx: index("student_interactions_moves_idx").on(t.moves_mastery, t.created_at),
  }),
);
export type StudentInteraction = typeof studentInteractionsTable.$inferSelect;
