import { checkMarks } from "../lib/check-marks";
import { ensureLearningPacks } from "../lib/learning-packs";
import express, { Router, type Request, type Response } from "express";
import multer from "multer";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pool } from "@workspace/db";
import { requireAuth } from "../lib/auth";
import { FaceGalleryError, enrollStudentFace } from "../lib/face-gallery";
import {
  enqueueVisionAnalysis,
  enqueueVisionAnalysisSafe,
  ensureVisionQueueTables,
  getVisionRequest,
  type VisionAnalysisRequest,
} from "../lib/vision-queue";
import {
  LOOKUP_MAX_AGE_MS,
  ensureLensCaptureTable,
  findLensCapture,
  lockLensCapture,
  parseCaptureAgeMs,
  parseCaptureId,
  recordLensCapture,
} from "../lib/lens-capture";
import { getMergedProfile } from "../lib/learning-profile";
import {
  generateCuratedNotesForPaper,
  generateRetestForPaper,
} from "../lib/student-development";
import { logger } from "../lib/logger";
import { ingestGradedPaper, studentSkillProfile } from "../lib/skill-engine";
import { recordCameraMarkedPaper } from "../lib/exam-vision";
import { getClassExamGaps } from "../lib/exam-summary";
import {
  announceResult,
  ensureResultsTables,
  findClassStudent,
  getExam,
  ordinal,
  recordExamResult,
  studentStanding,
  type ExamRow,
} from "../lib/results";

const router = Router();

// Mentra uploads a photo as multipart form-data to a webhook, so this one
// route needs a multipart parser. Memory storage with the same 6 MB ceiling
// the raw-frame route uses: the bytes go straight to the frame directory and
// are never held beyond the request.
const lensPhotoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024 } });

// Teacher-lens is a staff surface — the teacher wearing the phone/glasses
// authenticates as themselves, not as a shared kiosk. That way every
// graded_papers row is attributed to a real teacher for audit.
const requireTeacher = requireAuth(["teacher", "admin", "super_admin"]);

let tablesReady: Promise<void> | null = null;
function ensureTables(): Promise<void> {
  if (!tablesReady) {
    tablesReady = (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS k9_curriculum (
        teacher INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        cohort TEXT NOT NULL, subject TEXT NOT NULL, topic TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('Planned','Taught','Revisit','Mastered')),
        changed TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY(teacher,cohort,subject,topic))`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS teacher_lens_sessions (
          id SERIAL PRIMARY KEY,
          teacher_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          mode TEXT NOT NULL DEFAULT 'marking',
          device TEXT,
          started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          ended_at TIMESTAMPTZ,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb
        )
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS teacher_lens_sessions_teacher_idx
          ON teacher_lens_sessions (teacher_user_id, started_at)
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS graded_papers (
          id SERIAL PRIMARY KEY,
          session_id INTEGER REFERENCES teacher_lens_sessions(id) ON DELETE SET NULL,
          teacher_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          student_code TEXT NOT NULL,
          class_id INTEGER,
          subject TEXT,
          assessment_title TEXT,
          total_questions INTEGER NOT NULL DEFAULT 0,
          correct_count INTEGER NOT NULL DEFAULT 0,
          incorrect_count INTEGER NOT NULL DEFAULT 0,
          score_percent INTEGER,
          graded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          paper_image_key TEXT,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb
        )
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS graded_papers_student_time_idx
          ON graded_papers (student_code, graded_at)
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS graded_paper_items (
          id SERIAL PRIMARY KEY,
          paper_id INTEGER NOT NULL REFERENCES graded_papers(id) ON DELETE CASCADE,
          question_number INTEGER,
          question_text TEXT,
          question_topic TEXT,
          student_answer TEXT,
          expected_answer TEXT,
          is_correct BOOLEAN NOT NULL,
          marks_awarded INTEGER,
          marks_possible INTEGER,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb
        )
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS graded_paper_items_paper_idx
          ON graded_paper_items (paper_id)
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS graded_paper_items_topic_correct_idx
          ON graded_paper_items (question_topic, is_correct)
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS teacher_lens_whispers (
          id SERIAL PRIMARY KEY,
          session_id INTEGER REFERENCES teacher_lens_sessions(id) ON DELETE CASCADE,
          teacher_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          text TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 5,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          played_at TIMESTAMPTZ
        )
      `);
      // One row per camera-read paper a decision has been made about. The
      // primary key is what makes a confirmation happen once: a second
      // confirmation of the same reading cannot insert, so it cannot record.
      //
      // ai_reading is what K9 believed before anyone checked (the name and
      // code it read, and its confidences where the model gave any). It is
      // never edited. confirmed_student_code and teacher_user_id are what a
      // person decided. Keeping them apart is the point: how often teachers
      // agree with the reading is only measurable if the reading survives.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS teacher_lens_reviews (
          request_id BIGINT PRIMARY KEY,
          teacher_user_id INTEGER,
          decision TEXT NOT NULL CHECK (decision IN ('confirmed', 'dismissed', 'auto_recorded')),
          graded_paper_id INTEGER,
          confirmed_student_code TEXT,
          ai_reading JSONB NOT NULL DEFAULT '{}'::jsonb,
          decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
    })().catch((err) => {
      tablesReady = null;
      throw err;
    });
  }
  return tablesReady;
}

function text(value: unknown, max = 500): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

function positiveInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Marks for an exam result: the teacher's total when given, otherwise the
 * per-question marks scaled to the exam total, otherwise the share of correct answers.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function marksForExam(totalMarks: number, items: any[], correct: number, marksObtained: number | null): number | null {
  if (marksObtained !== null) return marksObtained;
  if (items.length === 0) return null;
  const possible = items.map((it) => Number(it.marks_possible));
  if (possible.every((p) => Number.isFinite(p) && p > 0)) {
    const awarded = items.reduce((sum: number, it) => {
      const given = Number(it.marks_awarded);
      return sum + (Number.isFinite(given) ? given : it.is_correct ? Number(it.marks_possible) : 0);
    }, 0);
    const possibleTotal = possible.reduce((sum, p) => sum + p, 0);
    return Math.round((awarded / possibleTotal) * totalMarks * 10) / 10;
  }
  return Math.round((correct / items.length) * totalMarks * 10) / 10;
}

async function enqueueWhisper(args: {
  sessionId: number | null;
  teacherUserId: number | null;
  text: string;
  priority?: number;
}): Promise<void> {
  const priority = Math.max(1, Math.min(10, args.priority ?? 5));
  await pool.query(
    `INSERT INTO teacher_lens_whispers (session_id, teacher_user_id, text, priority)
     VALUES ($1, $2, $3, $4)`,
    [args.sessionId, args.teacherUserId, args.text, priority],
  );
}

/**
 * POST /v1/teacher-lens/session
 * Start a new lens session. Body: { mode: "marking" | "lookup" | "ambient", device?: string }
 */
router.post("/v1/teacher-lens/session", requireTeacher, async (req, res) => {
  await ensureTables();
  // The lens calls its marking mode "mark" everywhere else (x-lens-mode), and
  // sent that here too, which was refused: a lens opened straight into marking
  // never got a session.
  const requested = text(req.body?.mode, 40) ?? "marking";
  const mode = requested === "mark" ? "marking" : requested;
  if (!["marking", "lookup", "ambient"].includes(mode)) {
    res.status(400).json({ error: "invalid mode" });
    return;
  }
  const device = text(req.body?.device, 100);
  const rows = await pool.query(
    `INSERT INTO teacher_lens_sessions (teacher_user_id, mode, device)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [req.auth?.user_id ?? null, mode, device],
  );
  res.status(201).json({ session: rows.rows[0] });
});

router.post("/v1/teacher-lens/session/:id/end", requireTeacher, async (req, res) => {
  await ensureTables();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: "invalid session id" });
    return;
  }
  const rows = await pool.query(
    `UPDATE teacher_lens_sessions
     SET ended_at = NOW()
     WHERE id = $1 AND teacher_user_id = $2 AND ended_at IS NULL
     RETURNING *`,
    [id, req.auth?.user_id ?? null],
  );
  if (!rows.rows[0]) {
    res.status(404).json({ error: "session_not_found_or_already_ended" });
    return;
  }
  res.json({ session: rows.rows[0] });
});

/** What K9 read about whose paper this is, exactly as the worker returned it. */
function aiReading(request: VisionAnalysisRequest): Record<string, unknown> {
  const response = request.response ?? {};
  const pick = (key: string) => (response[key] === undefined ? null : response[key]);
  return {
    student_code: pick("student_code"),
    student_name: pick("student_name"),
    // Null means the model gave no confidence at all, which is not the same
    // as a low one and must not be shown as either.
    student_confidence: pick("student_confidence"),
    profile_attachment_confidence: pick("profile_attachment_confidence"),
    total_marks_awarded: pick("total_marks_awarded"),
    model: pick("model"),
    note: pick("note"),
  };
}

/** A camera-read paper this teacher may review: theirs, or any for an admin. */
async function reviewableRequest(req: Request, id: number | null): Promise<VisionAnalysisRequest | null> {
  const request = id ? await getVisionRequest(id) : null;
  if (!request || request.reason !== "lens:mark_paper") return null;
  const mine = request.requested_by === (req.auth?.user_id ?? null) || req.auth?.role !== "teacher";
  return mine ? request : null;
}

/**
 * GET /v1/teacher-lens/reviews
 * Papers K9 has read that nobody has decided about yet. A reading is never a
 * result: it becomes one only when the teacher picks the student and saves
 * (POST /v1/teacher-lens/paper-graded with lens_request_id), or is set aside
 * (POST /v1/teacher-lens/frame/:id/dismiss).
 */
router.get("/v1/teacher-lens/reviews", requireTeacher, async (req, res) => {
  await ensureTables();
  await ensureVisionQueueTables();
  const { rows } = await pool.query(
    `SELECT r.id, r.context, r.response, r.created_at, r.completed_at
     FROM vision_analysis_requests r
     LEFT JOIN teacher_lens_reviews v ON v.request_id = r.id
     WHERE r.reason = 'lens:mark_paper' AND r.status = 'completed'
       AND v.request_id IS NULL
       AND ($1::int IS NULL OR r.requested_by = $1)
       AND jsonb_typeof(r.response->'items') = 'array'
       AND jsonb_array_length(r.response->'items') > 0
     ORDER BY r.created_at DESC
     LIMIT 50`,
    [req.auth?.role === "teacher" ? req.auth.user_id : null],
  );
  res.json({
    reviews: rows.map((row) => {
      const context = (row.context ?? {}) as Record<string, unknown>;
      const response = (row.response ?? {}) as Record<string, unknown>;
      return {
        request_id: Number(row.id),
        captured_at: typeof context["captured_at"] === "string" ? context["captured_at"] : new Date(row.created_at).toISOString(),
        read_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        exam_id: positiveInt(context["exam_id"]),
        has_image: typeof context["image_key"] === "string",
        questions: Array.isArray(response["items"]) ? response["items"].length : 0,
        // Shown to the teacher as what K9 read, never used to pick a student.
        ai: {
          student_code: response["student_code"] ?? null,
          student_name: response["student_name"] ?? null,
          student_confidence: response["student_confidence"] ?? null,
        },
      };
    }),
  });
});

/**
 * GET /v1/teacher-lens/frame/:id/image
 * The photograph behind a reading, so the teacher checks the paper itself and
 * not only what K9 says is on it.
 */
router.get("/v1/teacher-lens/frame/:id/image", requireTeacher, async (req, res) => {
  const request = await reviewableRequest(req, positiveInt(req.params.id));
  const key = request ? text(request.context?.["image_key"], 300) : null;
  if (!key) {
    res.status(404).json({ error: "lens_image_not_found" });
    return;
  }
  const framesDir = resolve(process.env["KOBEAI_LENS_FRAMES_DIR"] ?? "/var/lib/kobeai/lens-frames");
  const file = resolve(framesDir, key);
  if (!file.startsWith(framesDir + sep)) {
    res.status(404).json({ error: "lens_image_not_found" });
    return;
  }
  try {
    const bytes = await readFile(file);
    res.set("content-type", "image/jpeg").set("cache-control", "private, no-store").send(bytes);
  } catch {
    res.status(404).json({ error: "lens_image_not_found" });
  }
});

/**
 * POST /v1/teacher-lens/frame/:id/dismiss
 * Set a reading aside without recording anything: a blurred frame, a second
 * photograph of a paper already saved, the wrong sheet.
 */
router.post("/v1/teacher-lens/frame/:id/dismiss", requireTeacher, async (req, res) => {
  await ensureTables();
  const request = await reviewableRequest(req, positiveInt(req.params.id));
  if (!request) {
    res.status(404).json({ error: "lens_request_not_found" });
    return;
  }
  await pool.query(
    `INSERT INTO teacher_lens_reviews (request_id, teacher_user_id, decision, ai_reading)
     VALUES ($1, $2, 'dismissed', $3::jsonb)
     ON CONFLICT (request_id) DO NOTHING`,
    [request.id, req.auth?.user_id ?? null, JSON.stringify(aiReading(request))],
  );
  const { rows } = await pool.query(`SELECT decision FROM teacher_lens_reviews WHERE request_id = $1`, [request.id]);
  res.json({ request_id: request.id, decision: rows[0]?.decision ?? null });
});

/** The reply for a reading that was already decided: what was saved then. */
async function alreadyReviewed(requestId: number): Promise<Record<string, unknown> | null> {
  const { rows } = await pool.query(`SELECT * FROM teacher_lens_reviews WHERE request_id = $1`, [requestId]);
  const review = rows[0];
  if (!review) return null;
  const paper = review.graded_paper_id
    ? (await pool.query(`SELECT * FROM graded_papers WHERE id = $1`, [review.graded_paper_id])).rows[0] ?? null
    : null;
  const result = review.graded_paper_id
    ? (await pool.query(`SELECT * FROM exam_results WHERE graded_paper_id = $1`, [review.graded_paper_id])).rows[0] ?? null
    : null;
  return {
    duplicate: true,
    decision: review.decision,
    confirmed_student_code: review.confirmed_student_code,
    paper,
    summary: paper
      ? { total: paper.total_questions, correct: paper.correct_count, incorrect: paper.incorrect_count, score_percent: paper.score_percent }
      : null,
    result: result ? { ...result, marks: Number(result.marks), percent: Number(result.percent) } : null,
  };
}

/**
 * POST /v1/teacher-lens/paper-graded
 * Ingest one graded paper. Body:
 *   {
 *     session_id?: number,
 *     student_code: string,
 *     subject?: string,
 *     assessment_title?: string,
 *     items: [
 *       {
 *         question_number?: number,
 *         question_text?: string,
 *         question_topic?: string,
 *         student_answer?: string,
 *         expected_answer?: string,
 *         is_correct: boolean,
 *         marks_awarded?: number,
 *         marks_possible?: number,
 *         // When a scan proposed a mark before the teacher confirmed it,
 *         // send what it proposed here. The TEACHER'S is_correct and
 *         // marks_awarded above are what get recorded — always — and any
 *         // difference is written to marking_feedback so the gap between
 *         // what K9 reads and what teachers accept stays measurable.
 *         metadata?: { ai_is_correct?: boolean, ai_marks_awarded?: number }
 *       }, ...
 *     ],
 *     paper_image_key?: string,
 *     metadata?: object,
 *     // Saving a paper K9 read from a photograph: the id of that reading.
 *     // The student_code above is then the teacher's confirmation of whose
 *     // paper it is. K9's own reading of the name is kept alongside, never
 *     // used in its place, and the reading can be saved only once — a second
 *     // save answers 200 { duplicate: true } with what the first recorded.
 *     lens_request_id?: number
 *   }
 *
 * Client can call this from the phone with structured input (either the
 * teacher marked in-app OR a vision worker OCR'd the paper). In both
 * cases the DB shape is identical.
 */
router.post("/v1/teacher-lens/paper-graded", requireTeacher, async (req, res) => {
  await ensureTables();
  const body = req.body ?? {};
  const studentCode = text(body.student_code, 100);
  if (!studentCode) {
    res.status(400).json({ error: "student_code required" });
    return;
  }
  const lensRequestId = positiveInt(body.lens_request_id);
  let reading: VisionAnalysisRequest | null = null;
  if (body.lens_request_id !== undefined && body.lens_request_id !== null) {
    reading = await reviewableRequest(req, lensRequestId);
    if (!reading || reading.status !== "completed") {
      res.status(404).json({ error: "lens_request_not_found" });
      return;
    }
    const earlier = await alreadyReviewed(reading.id);
    if (earlier) {
      res.status(200).json(earlier);
      return;
    }
  }
  const examId = positiveInt(body.exam_id);
  const marksObtained =
    body.marks_obtained === undefined || body.marks_obtained === null || body.marks_obtained === ""
      ? null
      : Number(body.marks_obtained);
  if (marksObtained !== null && (!Number.isFinite(marksObtained) || marksObtained < 0)) {
    res.status(400).json({ error: "marks_obtained must be a number of marks, 0 or more" });
    return;
  }
  if (marksObtained !== null && examId === null) {
    res.status(400).json({ error: "marks_obtained needs an exam_id" });
    return;
  }
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0 && marksObtained === null) {
    res.status(400).json({ error: "send items, or marks_obtained with an exam_id" });
    return;
  }
  if (items.length > 200) {
    res.status(413).json({ error: "too many items (max 200)" });
    return;
  }

  // Marking against an exam set up in the dashboard records the student's
  // result live: report card and scoreboards update immediately.
  let exam: ExamRow | null = null;
  let student: { id: number; name: string; student_code: string } | null = null;
  if (examId !== null) {
    await ensureResultsTables();
    exam = await getExam(examId);
    if (!exam) {
      res.status(404).json({ error: "exam_not_found" });
      return;
    }
    if (exam.status !== "open") {
      res.status(409).json({ error: "exam_closed", detail: "Reopen the exam in the dashboard to record more results." });
      return;
    }
    student = await findClassStudent(exam.class_id, studentCode);
    if (!student) {
      res.status(400).json({ error: "student_not_in_exam_class", detail: `${studentCode} is not in ${exam.class_name ?? "this exam's class"}.` });
      return;
    }
  }

  const sessionId = positiveInt(body.session_id);
  const subject = text(body.subject, 200) ?? exam?.subject ?? null;
  const assessment = text(body.assessment_title, 300) ?? exam?.title ?? null;
  // For a camera reading the photograph and its time come from the reading
  // itself, not from whatever the client says they were.
  const paperImage = reading ? text(reading.context?.["image_key"], 300) : text(body.paper_image_key, 300);
  const capturedAt = reading && typeof reading.context?.["captured_at"] === "string" ? String(reading.context["captured_at"]) : null;
  const review = reading
    ? {
        lens_request_id: reading.id,
        capture_id: reading.context?.["capture_id"] ?? null,
        // What K9 believed, untouched.
        ai: aiReading(reading),
        // What a person decided, and who.
        confirmed_student_code: studentCode,
        confirmed_by: req.auth?.user_id ?? null,
        confirmed_at: new Date().toISOString(),
      }
    : null;

  let correct = 0;
  let incorrect = 0;
  for (const it of items) {
    if (typeof it?.is_correct !== "boolean") {
      res.status(400).json({ error: "each item needs is_correct boolean" });
      return;
    }
    if (it.is_correct) correct += 1;
    else incorrect += 1;
  }
  const conflict = checkMarks(items, marksObtained, exam?.total_marks);
  if (conflict) {
    res.status(400).json({ error: "check_marks", detail: conflict });
    return;
  }
  const total = items.length;
  const examMarks = exam ? marksForExam(exam.total_marks, items, correct, marksObtained) : null;
  if (exam && examMarks !== null && examMarks > exam.total_marks) {
    res.status(400).json({ error: "marks_exceed_total", detail: `${examMarks} is more than the exam's ${exam.total_marks} marks.` });
    return;
  }
  const score =
    total > 0
      ? Math.round((correct / total) * 100)
      : exam && examMarks !== null
        ? Math.round((examMarks / exam.total_marks) * 100)
        : null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (reading && review) {
      // Claim the reading before recording anything. Two confirmations sent
      // at once both reach this line; the second waits on the first's row,
      // then finds it and stops, so one paper and one result exist.
      const claimed = await client.query(
        `INSERT INTO teacher_lens_reviews (request_id, teacher_user_id, decision, confirmed_student_code, ai_reading)
         VALUES ($1, $2, 'confirmed', $3, $4::jsonb)
         ON CONFLICT (request_id) DO NOTHING
         RETURNING request_id`,
        [reading.id, req.auth?.user_id ?? null, studentCode, JSON.stringify(review.ai)],
      );
      if (claimed.rows.length === 0) {
        await client.query("ROLLBACK");
        res.status(200).json((await alreadyReviewed(reading.id)) ?? { duplicate: true });
        return;
      }
    }
    const paper = await client.query(
      `INSERT INTO graded_papers (
         session_id, teacher_user_id, student_code, class_id, subject,
         assessment_title, total_questions, correct_count, incorrect_count,
         score_percent, paper_image_key, metadata, graded_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, COALESCE($13::timestamptz, NOW()))
       RETURNING *`,
      [
        sessionId,
        req.auth?.user_id ?? null,
        studentCode,
        exam?.class_id ?? null,
        subject,
        assessment,
        total,
        correct,
        incorrect,
        score,
        paperImage,
        JSON.stringify({
          ...(body.metadata && typeof body.metadata === "object" ? body.metadata : {}),
          ...(exam ? { exam_id: exam.id } : {}),
          ...(review ? { source: "glasses_camera_reviewed", review } : {}),
        }),
        capturedAt,
      ],
    );
    const paperId = Number(paper.rows[0].id);
    if (reading) {
      await client.query(`UPDATE teacher_lens_reviews SET graded_paper_id = $2 WHERE request_id = $1`, [reading.id, paperId]);
    }
    for (const it of items) {
      await client.query(
        `INSERT INTO graded_paper_items (
           paper_id, question_number, question_text, question_topic,
           student_answer, expected_answer, is_correct,
           marks_awarded, marks_possible, metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
        [
          paperId,
          Number.isFinite(Number(it.question_number)) ? Number(it.question_number) : null,
          text(it.question_text, 800),
          text(it.question_topic, 200),
          text(it.student_answer, 800),
          text(it.expected_answer, 800),
          !!it.is_correct,
          Number.isFinite(Number(it.marks_awarded)) ? Number(it.marks_awarded) : null,
          Number.isFinite(Number(it.marks_possible)) ? Number(it.marks_possible) : null,
          JSON.stringify(it.metadata && typeof it.metadata === "object" ? it.metadata : {}),
        ],
      );
    }
    let recorded: Awaited<ReturnType<typeof recordExamResult>> | null = null;
    if (exam && student && examMarks !== null) {
      recorded = await recordExamResult(client, {
        examId: exam.id,
        studentId: student.id,
        marks: examMarks,
        source: "lens",
        gradedPaperId: paperId,
        recordedBy: req.auth?.user_id ?? null,
      });
    }
    await client.query("COMMIT");

    // Fold the teacher's marking into the student's skill profile. This is
    // the whole point of the marking path: K9 did not mark anything, it read
    // what the teacher already decided and turned it into a per-skill
    // picture. Best effort — a school with no model, or a question the
    // taxonomy cannot place, must never cost the teacher their paper.
    const skills = await ingestGradedPaper(paperId).catch((err) => {
      logger.warn({ err, paperId }, "skill ingest failed; the paper is still recorded");
      return null;
    });

    let standing: Awaited<ReturnType<typeof studentStanding>> = null;
    if (recorded && exam && student) {
      announceResult(recorded.exam, student, { marks: recorded.result.marks, percent: recorded.result.percent });
      standing = await studentStanding(exam.class_id, exam.term_id, student.id, exam.subject).catch(() => null);
    }

    // Whisper the result back through the earbud. Best effort.
    const shortSummary =
      recorded && exam && student
        ? `${student.name}: ${recorded.result.marks} of ${exam.total_marks} in ${exam.subject}` +
          (standing ? `, grade ${standing.school_grade}, ${ordinal(standing.subject_position)} of ${standing.subject_out_of}` : "")
        : total > 0
          ? `${studentCode}: ${correct} out of ${total} — ${score}%`
          : `${studentCode}: no items captured`;
    await enqueueWhisper({
      sessionId,
      teacherUserId: req.auth?.user_id ?? null,
      text: shortSummary,
      priority: 6,
    }).catch(() => undefined);

    // If more than a couple wrong on the same topic, ask Youtu-VL / Qwen
    // to suggest a remediation. Fire-and-forget onto the intelligence path.
    const wrongTopics = new Map<string, number>();
    for (const it of items) {
      if (it.is_correct) continue;
      const topic = text(it.question_topic, 200);
      if (!topic) continue;
      wrongTopics.set(topic, (wrongTopics.get(topic) ?? 0) + 1);
    }
    for (const [topic, count] of wrongTopics) {
      if (count >= 2) {
        enqueueVisionAnalysisSafe({
          studentCode,
          question: `Student ${studentCode} got ${count} questions wrong on ${topic}. Recommend a 3-step remediation plan for their teacher (KobeAI Qwen worker will complete this).`,
          reason: "auto:paper_grading_pattern",
          priority: 5,
          context: { topic, wrong_count: count, subject, assessment },
        });
      }
    }

    // Kick the student-development pipeline. Both steps are best-effort:
    // a failure here doesn't take down the paper submission itself, since
    // the raw graded_papers row is already committed.
    let notesGenerated = 0;
    let retest: { retest_id: number; items: number } | null = null;
    try {
      notesGenerated = await generateCuratedNotesForPaper(paperId);
    } catch (e) {
      logger.warn(
        { err: e instanceof Error ? e.message : String(e), paperId },
        "curated-notes generation skipped",
      );
    }
    try {
      retest = await generateRetestForPaper(paperId);
    } catch (e) {
      logger.warn(
        { err: e instanceof Error ? e.message : String(e), paperId },
        "retest generation skipped",
      );
    }

    // Follow-up whisper so the teacher hears what was generated
    // ("3 notes ready, 6-question retest queued").
    if (notesGenerated > 0 || retest) {
      const parts: string[] = [];
      if (notesGenerated > 0) parts.push(`${notesGenerated} curated note${notesGenerated === 1 ? "" : "s"} ready`);
      if (retest) parts.push(`retest ${retest.items} question${retest.items === 1 ? "" : "s"} queued`);
      await enqueueWhisper({
        sessionId,
        teacherUserId: req.auth?.user_id ?? null,
        text: `For ${studentCode}: ${parts.join(", ")}.`,
        priority: 4,
      }).catch(() => undefined);
    }

    res.status(201).json({
      paper: paper.rows[0],
      summary: { total, correct, incorrect, score_percent: score },
      result: recorded ? { ...recorded.result, exam: recorded.exam, standing } : null,
      curated_notes_generated: notesGenerated,
      retest,
      // What the teacher's marking told K9 about this student's skills.
      // `disagreements` counts the questions where a vision pass had proposed
      // a different mark — the teacher's stands, and the gap is recorded.
      skills,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    logger.error({ err }, "teacher-lens paper-graded transaction failed");
    res.status(500).json({ error: "insert_failed" });
  } finally {
    client.release();
  }
});

/** The short spoken brief for a student and the data behind it; null for an unknown student. */
async function studentBrief(studentCode: string) {
  const profile = await getMergedProfile(studentCode);
  if (!profile) return null;

  // Recent grading — the teacher wants "how did they do last time".
  const recent = await pool.query(
    `SELECT assessment_title, subject, score_percent, graded_at
     FROM graded_papers
     WHERE student_code = $1
     ORDER BY graded_at DESC
     LIMIT 3`,
    [studentCode],
  );

  // Prefer the skill engine's own names: "Balancing equations" is something a
  // teacher can act on in the next thirty seconds, where a free-form OCR
  // topic string often is not. Falls back to the rolled-up topics when the
  // student has no marked papers yet.
  const skillProfile = await studentSkillProfile(studentCode).catch(() => null);
  const prioritySkills = (skillProfile?.priority ?? []).slice(0, 3).map((s) => s.name);
  const weakBits = (prioritySkills.length > 0 ? prioritySkills : profile.topics_weak.slice(0, 3)).join(", ");
  const strongBits = profile.topics_strong.slice(0, 3).join(", ");
  const lastScore = recent.rows[0]?.score_percent ?? null;
  const lastSubject = recent.rows[0]?.subject ?? null;

  const parts: string[] = [];
  parts.push(`${profile.student_name ?? studentCode}.`);
  if (lastScore != null && lastSubject) parts.push(`Last ${lastSubject}: ${lastScore} percent.`);
  if (weakBits) parts.push(`Weak in ${weakBits}.`);
  if (strongBits && !weakBits) parts.push(`Strong in ${strongBits}.`);

  return {
    student_code: studentCode,
    student_name: profile.student_name,
    whisper: parts.join(" "),
    profile: {
      topics_strong: profile.topics_strong,
      topics_weak: profile.topics_weak,
      attendance_rate: profile.attendance_rate,
      questions_asked_count: profile.questions_asked_count,
    },
    recent_papers: recent.rows,
  };
}

/**
 * POST /v1/teacher-lens/lookup
 * The teacher picked a student (or the worker recognised their face). Returns a
 * short brief and whispers it unless `quiet` — the worker's match has already
 * been whispered.
 * Body: { student_code: string, session_id?: number, quiet?: boolean }
 */
router.post("/v1/teacher-lens/lookup", requireTeacher, async (req, res) => {
  await ensureTables();
  const studentCode = text(req.body?.student_code, 100);
  if (!studentCode) {
    res.status(400).json({ error: "student_code required" });
    return;
  }
  const sessionId = Number.isFinite(Number(req.body?.session_id))
    ? Number(req.body.session_id)
    : null;

  const brief = await studentBrief(studentCode);
  if (!brief) {
    res.status(404).json({ error: "student_not_found" });
    return;
  }

  if (req.body?.quiet !== true) {
    await enqueueWhisper({
      sessionId,
      teacherUserId: req.auth?.user_id ?? null,
      text: brief.whisper,
      priority: 3,
    });
  }

  res.json(brief);
});

/**
 * Speaks a finished lens request back to the teacher: the recognised
 * student's brief, or how many answers the brain read from a paper.
 */
export async function onLensRequestCompleted(request: VisionAnalysisRequest): Promise<void> {
  await ensureTables();
  const context = request.context ?? {};
  const response = request.response ?? {};
  const sessionId = positiveInt(context["lens_session_id"]);
  const say = (whisper: string, priority: number) =>
    enqueueWhisper({ sessionId, teacherUserId: request.requested_by, text: whisper, priority });

  if (request.reason === "lens:lookup") {
    const code = typeof response["student_code"] === "string" ? response["student_code"] : null;
    const brief = request.status === "completed" && code ? await studentBrief(code) : null;
    if (brief) {
      await say(brief.whisper, 3);
      return;
    }
    const hint = typeof response["hint"] === "string" ? response["hint"] : "Pick them from the list.";
    await say(`I couldn't recognise that student. ${hint}`, 4);
    return;
  }

  if (request.reason === "lens:mark_paper") {
    if (request.status !== "completed") {
      await say("K9 could not read this frame. Keep marking normally.", 5);
      return;
    }
    const rows = response["items"];
    if (!Array.isArray(rows) || !rows.length ||
        rows.some(item => typeof item?.is_correct !== "boolean") ||
        checkMarks(rows, response["total_marks_awarded"] as number | null, context["total_marks"] as number | undefined)) {
      await say("Check this paper in the review queue.", 4);
      return;
    }
    try {
      const result = await recordCameraMarkedPaper({
        response,
        context,
        teacherUserId: request.requested_by,
      });
      if (result.status === "recorded") {
        await pool
          .query(
            `INSERT INTO teacher_lens_reviews (request_id, teacher_user_id, decision, graded_paper_id, confirmed_student_code, ai_reading)
             VALUES ($1, NULL, 'auto_recorded', $2, NULL, $3::jsonb) ON CONFLICT (request_id) DO NOTHING`,
            [request.id, result.paperId ?? null, JSON.stringify(aiReading(request))],
          )
          .catch(() => undefined);
        await say(`Recorded ${result.studentCode ?? "student"} exam marking.`, 6);
      } else if (result.status === "needs_confirmation") {
        await say("K9 found the paper but needs student confirmation before saving it permanently.", 3);
      }
    } catch (err) {
      logger.warn({ err, requestId: request.id }, "camera exam marking ingestion failed");
      await say("K9 read the paper but could not save the marking. The teacher's mark is unchanged.", 4);
    }
  }
}

/**
 * GET /v1/teacher-lens/frame/:id
 * The lens polls its own frame request: { status, kind, response }.
 */
router.get("/v1/teacher-lens/frame/:id", requireTeacher, async (req, res) => {
  const id = positiveInt(req.params.id);
  const request = id ? await getVisionRequest(id) : null;
  const visible =
    request?.reason?.startsWith("lens:") &&
    (request.requested_by === (req.auth?.user_id ?? null) || req.auth?.role !== "teacher");
  if (!request || !visible) {
    res.status(404).json({ error: "lens_request_not_found" });
    return;
  }
  res.json({ id: request.id, status: request.status, kind: request.reason?.slice("lens:".length), response: request.response });
});

/**
 * POST /v1/teacher-lens/enroll-face
 * Remembers a student's face from a frame the lens already uploaded, so the
 * next lookup recognises them. Body: { student_code, image_key }
 */
router.post("/v1/teacher-lens/enroll-face", requireTeacher, async (req, res) => {
  const studentCode = text(req.body?.student_code, 100);
  const imageKey = text(req.body?.image_key, 200);
  if (!studentCode || !imageKey || !/^\d{4}-\d{2}-\d{2}[\\/][\w.-]+\.(jpe?g|png)$/i.test(imageKey)) {
    res.status(400).json({ error: "student_code and the lens image_key are required" });
    return;
  }
  const framesDir = resolve(process.env["KOBEAI_LENS_FRAMES_DIR"] ?? "/var/lib/kobeai/lens-frames");
  const file = resolve(framesDir, imageKey);
  if (!file.startsWith(framesDir + sep)) {
    res.status(400).json({ error: "invalid image_key" });
    return;
  }
  let image: Buffer;
  try {
    image = await readFile(file);
  } catch {
    res.status(404).json({ error: "lens frame not found" });
    return;
  }
  try {
    res.status(201).json(await enrollStudentFace(studentCode, image, { source: "lens", createdBy: req.auth?.user_id ?? null }));
  } catch (err) {
    if (err instanceof FaceGalleryError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    throw err;
  }
});

/**
 * GET /v1/teacher-lens/whisper/next
 * The lens app long-polls this (or plain polls it every ~1s). Server
 * atomically claims the next pending whisper for this session and marks
 * it "played". Returns 204 when the queue is empty.
 */
router.get("/v1/teacher-lens/whisper/next", requireTeacher, async (req, res) => {
  await ensureTables();
  const sessionId = Number.isFinite(Number(req.query["session_id"]))
    ? Number(req.query["session_id"])
    : null;
  const teacherId = req.auth?.user_id ?? null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const picked = await client.query(
      `SELECT id FROM teacher_lens_whispers
       WHERE status = 'pending'
         AND ($1::int IS NULL OR session_id = $1)
         AND ($2::int IS NULL OR teacher_user_id = $2)
       ORDER BY priority ASC, created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
      [sessionId, teacherId],
    );
    if (picked.rows.length === 0) {
      await client.query("COMMIT");
      res.status(204).end();
      return;
    }
    const updated = await client.query(
      `UPDATE teacher_lens_whispers
       SET status = 'played', played_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [picked.rows[0].id],
    );
    await client.query("COMMIT");
    res.json({ whisper: updated.rows[0] });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    logger.error({ err }, "teacher-lens whisper claim failed");
    res.status(500).json({ error: "claim_failed" });
  } finally {
    client.release();
  }
});

/**
 * GET /v1/teacher-lens/student/:studentCode/summary
 * A more detailed brief the teacher's phone can render on-screen while
 * the whisper plays. Not queued — one-shot HTTP.
 */
router.get(
  "/v1/teacher-lens/student/:studentCode/summary",
  requireTeacher,
  async (req: Request, res: Response) => {
    const studentCode = text(req.params.studentCode, 100);
    if (!studentCode) {
      res.status(400).json({ error: "student_code required" });
      return;
    }
    const profile = await getMergedProfile(studentCode);
    if (!profile) {
      res.status(404).json({ error: "student_not_found" });
      return;
    }
    const recent = await pool.query(
      `SELECT id, assessment_title, subject, score_percent, correct_count,
              incorrect_count, total_questions, graded_at
       FROM graded_papers
       WHERE student_code = $1
       ORDER BY graded_at DESC
       LIMIT 5`,
      [studentCode],
    );
    const wrongTopics = await pool.query(
      `SELECT i.question_topic, COUNT(*)::int AS wrong_count
       FROM graded_paper_items i
       INNER JOIN graded_papers p ON p.id = i.paper_id
       WHERE p.student_code = $1
         AND i.is_correct = FALSE
         AND i.question_topic IS NOT NULL
       GROUP BY i.question_topic
       ORDER BY wrong_count DESC
       LIMIT 5`,
      [studentCode],
    );
    const followUp = await pool.query(
      `WITH attempts AS (
        SELECT p.id,p.subject,i.question_topic AS topic,p.graded_at,
          COUNT(*)::int AS attempted,COUNT(*) FILTER(WHERE i.is_correct)::int AS correct
        FROM graded_paper_items i JOIN graded_papers p ON p.id=i.paper_id
        WHERE p.student_code=$1 AND NULLIF(TRIM(i.question_topic),'') IS NOT NULL
        GROUP BY p.id,p.subject,i.question_topic,p.graded_at
      ), timeline AS (
        SELECT *,ROW_NUMBER() OVER (PARTITION BY subject,topic ORDER BY graded_at DESC,id DESC) AS rn
        FROM attempts
      )
      SELECT a.subject,a.topic,a.attempted,a.correct,b.attempted AS previous_attempted,b.correct AS previous_correct
      FROM timeline a JOIN timeline b ON a.subject IS NOT DISTINCT FROM b.subject AND a.topic=b.topic
      WHERE a.rn=1 AND b.rn=2 ORDER BY a.graded_at DESC LIMIT 10`,[studentCode]);
    res.json({
      profile,
      follow_up:followUp.rows,
      recent_papers: recent.rows,
      recurring_weak_topics: wrongTopics.rows,
    });
  },
);

/**
 * GET /v1/teacher/exams/:examId/knowledge-gaps
 * Class-wide analysis generated from actual marked answers.
 */
router.get("/v1/teacher/exams/:examId/knowledge-gaps", requireTeacher, async (req, res) => {
  const examId = positiveInt(req.params.examId);
  if (!examId) {
    res.status(400).json({ error: "invalid exam id" });
    return;
  }
  res.json({ exam_id: examId, gaps: await getClassExamGaps(examId) });
});

/**
 * GET /v1/teacher-lens/student/:studentCode/exam-summary
 * Returns the quick learning pack after marking is complete.
 */
router.get("/v1/teacher-lens/student/:studentCode/exam-summary", requireTeacher, async (req, res) => {
  const studentCode = text(req.params.studentCode, 100);
  const examId = positiveInt(req.query.exam_id);
  const subject = text(req.query.subject, 200);
  if (!studentCode || !examId || !subject) {
    res.status(400).json({ error: "student_code, exam_id and subject required" });
    return;
  }
  await ensureLearningPacks();
  const result = await pool.query(
    `SELECT p.id,u.student_code,e.subject,p.exam_id AS source_exam_id,p.sides AS page_count,
       FALSE AS split_layout,p.content,p.status,p.created_at AS generated_at
       FROM learning_packs p JOIN users u ON u.id=p.student_id JOIN result_exams e ON e.id=p.exam_id
       JOIN classes c ON c.id=e.class_id WHERE u.student_code=$1 AND e.subject=$2 AND p.exam_id=$3
       AND p.kind='quick' AND (c.teacher_id=$4 OR $5::boolean)`,
    [studentCode, subject, examId,req.auth!.user_id,['admin','super_admin'].includes(req.auth!.role)],
  );
  if (!result.rows[0]) {
    res.status(404).json({ error: "exam_summary_not_ready" });
    return;
  }
  res.json({ summary: result.rows[0] });
});

/**
 * The shared frame-ingest path. Every way a photo can reach K9 — the Teacher
 * Lens PWA posting raw JPEG, or Mentra glasses uploading to the webhook below
 * — lands here, so there is exactly one place that writes a frame, enqueues
 * the vision question and whispers back.
 */
type LensIngest =
  | { status: "created"; request: VisionAnalysisRequest; image_key: string | null }
  /** An earlier attempt at this same capture already produced a request. */
  | { status: "duplicate"; requestId: number; image_key: string | null }
  /** Another attempt at this same capture is being ingested right now. */
  | { status: "busy" }
  | { status: "error"; error: string };

async function ingestLensFrame(args: {
  bytes: Buffer;
  sceneQuestion?: string;
  mode: string;
  sessionId: number | null;
  examId: number | null;
  teacherUserId: number | null;
  /** The phone's name for this photograph; makes the upload idempotent. */
  captureId?: string | null;
  /** How long ago the phone took it. Null when the client did not say. */
  captureAgeMs?: number | null;
}): Promise<LensIngest> {
  await ensureTables();
  await ensureVisionQueueTables();
  const kind = args.sceneQuestion ? "scene" : args.mode === "mark" ? "mark_paper" : "lookup";
  // The exam picked on the mark sheet tells the brain the subject and total.
  // It travels with the frame, so a frame replayed from the phone's queue is
  // read against the exam it was captured for, not whichever is selected now.
  const exam = kind === "mark_paper" && args.examId ? await getExam(args.examId).catch(() => null) : null;
  const capturedAt = new Date(Date.now() - (args.captureAgeMs ?? 0));

  const framesDir = resolve(process.env["KOBEAI_LENS_FRAMES_DIR"] ?? "/var/lib/kobeai/lens-frames");
  const today = new Date().toISOString().slice(0, 10);
  const dayDir = join(framesDir, today);
  try {
    await mkdir(dayDir, { recursive: true });
  } catch (err) {
    // Directory creation can fail on read-only sandboxes — still enqueue
    // the request with a null image path so the worker sees the event.
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), dayDir },
      "lens frame dir mkdir failed; enqueueing without image",
    );
  }
  // A capture with an id always lands in the same file, so an attempt that
  // died after writing it is overwritten by the retry rather than orphaned.
  const stamp = args.captureId ?? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const filename = `${stamp}.${kind}.jpg`;
  const saveFrame = async (): Promise<string | null> => {
    try {
      await writeFile(join(dayDir, filename), args.bytes);
      return join(today, filename);
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "lens frame write failed");
      return null;
    }
  };

  // Enqueue the appropriate vision question. Priority 3 (higher than
  // the auto-enqueued wrong_location questions from presence).
  const question = args.sceneQuestion ?? (
    kind === "mark_paper"
      ? `You are K9 Exam Vision. The teacher NEVER reads the question or answer aloud. Use ONLY the camera image. Identify the exam paper and student, read the printed question number/text, read the student's written answer, identify the teacher's visible marks/ticks/corrections and marks awarded/possible. Return JSON with student_code, student_confidence, profile_attachment_confidence (separate threshold; do not permanently attach below 0.90), paper_fingerprint, page_number, paper_complete, and items[]. Each item: question_number, question_text, question_topic, student_answer, expected_answer if visible/known, is_correct only when visually justified, marks_awarded, marks_possible, marking_confidence. NEVER invent a teacher mark. If a mark is not visible, leave marks_awarded null. The teacher's mark is authoritative; K9 analysis must not overwrite it.`
      : "Face-recognise the closest / largest face in this frame and return the matched student_code + confidence. Return JSON.");
  const enqueue = (key: string | null, db?: Parameters<typeof enqueueVisionAnalysis>[1]) =>
    enqueueVisionAnalysis(
      {
        question,
        // The marking instruction above is longer than the 500 characters an
        // API caller is allowed. Without this every marking frame was refused
        // with question_required_max_500_chars and the route answered 500.
        maxQuestionChars: 2000,
        reason: `lens:${kind}`,
        requestedBy: args.teacherUserId,
        priority: 3,
        context: {
          image_key: key,
          image_bytes: args.bytes.length,
          lens_session_id: args.sessionId,
          lens_mode: args.mode,
          captured_at: capturedAt.toISOString(),
          ...(args.captureId ? { capture_id: args.captureId } : {}),
          ...(exam ? { exam_id: exam.id, subject: exam.subject, total_marks: exam.total_marks } : {}),
        },
      },
      db,
    );

  let request: VisionAnalysisRequest;
  let key: string | null;
  if (args.captureId && args.teacherUserId !== null) {
    await ensureLensCaptureTable();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Held until COMMIT/ROLLBACK, or until this connection dies. A retry
      // that arrives while this attempt is still working is turned away
      // however long that takes; there is no timeout after which it is
      // allowed to start a second ingestion.
      if (!(await lockLensCapture(client, args.teacherUserId, args.captureId))) {
        await client.query("ROLLBACK");
        return { status: "busy" };
      }
      const earlier = await findLensCapture(client, args.teacherUserId, args.captureId);
      if (earlier) {
        await client.query("ROLLBACK");
        return { status: "duplicate", requestId: earlier.requestId, image_key: earlier.imageKey };
      }
      key = await saveFrame();
      if (!key) throw new Error("frame_storage_failed");
      request = await enqueue(key, client);
      await recordLensCapture(client, args.teacherUserId, args.captureId, { requestId: request.id, imageKey: key });
      // After this the capture is done for good; before it, nothing happened.
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      return { status: "error", error: err instanceof Error ? err.message : "enqueue_failed" };
    } finally {
      client.release();
    }
  } else {
    key = await saveFrame();
    if (!key) return { status: "error", error: "frame_storage_failed" };
    try {
      request = await enqueue(key);
    } catch (err) {
      return { status: "error", error: err instanceof Error ? err.message : "enqueue_failed" };
    }
  }

  // A lookup whispers immediately so the teacher knows the frame landed; the
  // worker's real answer replaces it. Marking does not. Continuous camera
  // marking posts a frame every 2.5 seconds, so a per-frame "Paper sent to
  // Kobe" became a stream of noise in the teacher's ear over a paper they
  // were still writing on. onLensRequestCompleted speaks the marking result
  // once the brain has actually read the page, which is the only point at
  // which there is anything worth saying.
  //
  // Only the attempt that created the request reaches this line, so a retried
  // lookup is whispered once.
  if (kind === "lookup") {
    await enqueueWhisper({
      sessionId: args.sessionId,
      teacherUserId: args.teacherUserId,
      text: "Looking that student up.",
      priority: 7,
    }).catch(() => undefined);
  }

  return { status: "created", request, image_key: key };
}

/**
 * POST /v1/teacher-lens/frame
 * Accepts a raw JPEG frame from the lens client. Saves it to
 * KOBEAI_LENS_FRAMES_DIR (default /var/lib/kobeai/lens-frames), enqueues
 * a vision-analysis request that a Youtu-VL / SCRFD worker drains, and
 * returns immediately with the storage key + queue id. The client then
 * polls /v1/vision/analyze/pending... via the worker path OR (simpler)
 * awaits a whisper on /whisper/next once the worker completes.
 *
 * The body is raw octet-stream — capped at 6 MB so a lens client
 * can't fill the frame directory. The route uses its own body parser
 * because the app-level express.json() would otherwise reject non-JSON.
 */
router.post(
  ["/v1/teacher-lens/frame", "/v1/teacher-lens/scene"],
  express.raw({ type: ["image/jpeg", "image/png", "application/octet-stream"], limit: "6mb" }),
  requireTeacher,
  async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length < 512) {
      res.status(400).json({ error: "empty or too-small image body" });
      return;
    }
    // positiveInt, not Number(): the lens sends an empty header until its
    // session has started, and Number("") is 0 — a session that does not exist.
    const sessionId = positiveInt(req.header("x-lens-session-id"));
    const mode = req.path.endsWith("/scene") ? "scene" : text(req.header("x-lens-mode"), 40) ?? "lookup";
    let sceneQuestion: string | undefined;
    if (mode === "scene") {
      try { sceneQuestion = decodeURIComponent(req.header("x-lens-question") ?? "").trim(); }
      catch { sceneQuestion = ""; }
      if (!sceneQuestion || sceneQuestion.length > 350) {
        res.status(400).json({ error: "invalid_visual_question" });
        return;
      }
    }
    // The lens retries a stored frame until the server accepts it, so the same
    // photograph can arrive more than once. x-lens-capture-id names it; a
    // repeat is answered with the first attempt's result instead of being read
    // (and, when marking, counted) a second time. See lib/lens-capture.ts.
    const captureId = parseCaptureId(req.header("x-lens-capture-id"));
    const captureAgeMs = parseCaptureAgeMs(req.header("x-lens-capture-age-ms"));
    if (captureId === "invalid" || captureAgeMs === "invalid") {
      res.status(400).json({ error: captureId === "invalid" ? "invalid_capture_id" : "invalid_capture_age" });
      return;
    }
    const teacherUserId = req.auth?.user_id ?? null;
    if (mode !== "mark" && captureAgeMs !== null && captureAgeMs > LOOKUP_MAX_AGE_MS) {
      // Checked before the duplicate lookup on purpose: a lookup that did go
      // through in time and is only now being retried has nothing left to say
      // either. Nothing is stored, enqueued or whispered.
      res.status(410).json({ error: "lookup_expired" });
      return;
    }
    const out = await ingestLensFrame({
      bytes: req.body,
      sceneQuestion,
      mode,
      sessionId,
      examId: mode === "mark" ? positiveInt(req.header("x-lens-exam-id")) : null,
      teacherUserId,
      captureId,
      captureAgeMs,
    });
    if (out.status === "busy") {
      res.status(409).set("retry-after", "5").json({ error: "capture_in_progress" });
      return;
    }
    if (out.status === "duplicate") {
      const request = await getVisionRequest(out.requestId).catch(() => null);
      res.status(200).json({ request: request ?? { id: out.requestId }, image_key: out.image_key, duplicate: true });
      return;
    }
    if (out.status === "error") {
      res.status(500).json({ error: out.error });
      return;
    }
    res.status(202).json({ request: out.request, image_key: out.image_key });
  },
);

/**
 * POST /v1/teacher-lens/mentra/photo
 * The webhook Mentra glasses upload a photo to.
 *
 * MentraOS's Bluetooth SDK does not hand the app photo bytes: `requestPhoto()`
 * takes a `webhookUrl` and an optional bearer `authToken`, and the JPEG is
 * POSTed there as multipart form-data with a `photo` file and a `requestId`.
 * The call resolves only once that upload has succeeded.
 *
 * That turns out to suit K9 exactly. Point the webhook at THIS endpoint on the
 * school's own server and the photo goes glasses → teacher's phone → school
 * LAN, and never near a vendor cloud — the same promise the rest of K9 makes.
 * The auth token is the teacher's ordinary JWT, so the frame is attributed to
 * the person wearing the glasses like any other lens frame.
 *
 * Mentra keeps `requestId` as the correlation key, so it is echoed back
 * alongside K9's own queue id.
 */
router.post(
  "/v1/teacher-lens/mentra/photo",
  requireTeacher,
  lensPhotoUpload.single("photo"),
  async (req, res) => {
    const file = (req as Request & { file?: { buffer: Buffer } }).file;
    if (!file?.buffer || file.buffer.length < 512) {
      res.status(400).json({ error: "no photo in the upload" });
      return;
    }
    // Mentra sends its own requestId in the form body; the mode and session
    // ride along as fields the shell sets when it calls requestPhoto().
    const body = (req.body ?? {}) as Record<string, unknown>;
    const mentraRequestId = text(body["requestId"], 120);
    const mode = text(body["mode"], 40) ?? "lookup";
    const sessionId = Number(body["sessionId"]);
    const out = await ingestLensFrame({
      bytes: file.buffer,
      mode,
      sessionId: Number.isFinite(sessionId) ? sessionId : null,
      examId: mode === "mark" ? positiveInt(body["examId"]) : null,
      teacherUserId: req.auth?.user_id ?? null,
    });
    if (out.status !== "created") {
      res.status(500).json({ error: out.status === "error" ? out.error : "enqueue_failed" });
      return;
    }
    logger.info(
      { mentraRequestId, mode, bytes: file.buffer.length },
      "mentra glasses photo received",
    );
    // The SDK reads the webhook's JSON back as photo metadata, so give it the
    // fields it understands plus K9's own ids.
    res.status(202).json({
      requestId: mentraRequestId,
      contentType: "image/jpeg",
      fileSizeBytes: file.buffer.length,
      image_key: out.image_key,
      request: out.request,
    });
  },
);

// Each school runs its own K9 database. Staff see only their own work.
// School leaders get aggregate counts, without names or individual responses.
router.get("/v1/teacher-lens/planning", requireTeacher, async (req,res)=>{
  await ensureTables();
  const teacher = req.auth?.user_id;
  const school = req.query["scope"] === "school";
  if (school && !["admin","super_admin"].includes(req.auth?.role ?? "")) {
    res.status(403).json({error:"school_admin_only"});
    return;
  }
  const topics = await pool.query(
    school ? `SELECT cohort,subject,stage,COUNT(*)::int AS entries
      FROM k9_curriculum GROUP BY cohort,subject,stage ORDER BY cohort,subject,stage`
    : `SELECT cohort,subject,topic,stage FROM k9_curriculum WHERE teacher=$1 ORDER BY changed DESC`,
    school ? [] : [teacher]);
  const gaps = await pool.query(`
    SELECT COALESCE(p.subject,'General') AS subject, p.class_id, c.name AS class_name, i.question_topic AS topic,
      COUNT(DISTINCT p.student_code)::int AS seen,
      COUNT(DISTINCT p.student_code) FILTER(WHERE NOT i.is_correct)::int AS support,
      COUNT(DISTINCT p.id)::int AS papers
    FROM graded_papers p JOIN graded_paper_items i ON i.paper_id=p.id
    LEFT JOIN classes c ON c.id=p.class_id
    WHERE ($1::boolean OR p.teacher_user_id=$2) AND p.graded_at>=NOW()-INTERVAL '30 days'
      AND NULLIF(TRIM(i.question_topic),'') IS NOT NULL
    GROUP BY p.subject,p.class_id,c.name,i.question_topic
    HAVING NOT $1::boolean OR COUNT(DISTINCT p.student_code)>=5
    ORDER BY support DESC,seen DESC LIMIT 50`,[school,teacher]);
  res.json({topics:topics.rows,gaps:gaps.rows,canViewSchool:["admin","super_admin"].includes(req.auth?.role ?? "")});
});

router.post("/v1/teacher-lens/planning", requireTeacher, async(req,res)=>{
  const cohort=text(req.body?.cohort,80), subject=text(req.body?.subject,80);
  const topic=text(req.body?.topic,160), stage=text(req.body?.stage,30);
  if(!cohort || !subject || !topic || !stage || !["Planned","Taught","Revisit","Mastered"].includes(stage)){
    res.status(400).json({error:"invalid_topic"}); return;
  }
  await ensureTables();
  await pool.query(`INSERT INTO k9_curriculum(teacher,cohort,subject,topic,stage)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (teacher,cohort,subject,topic)
    DO UPDATE SET stage=EXCLUDED.stage,changed=NOW()`,[req.auth?.user_id,cohort,subject,topic,stage]);
  res.json({saved:true});
});

// Page through the teacher's own records without copying photos into local history.
router.get("/v1/teacher-lens/history",requireTeacher,async(req,res)=>{
  await ensureTables();
  await ensureVisionQueueTables();
  const before=positiveInt(req.query["before"]);
  const {rows}=await pool.query(`
    SELECT r.id, r.created_at, r.status, v.decision, p.assessment_title, p.score_percent
    FROM vision_analysis_requests r
    LEFT JOIN teacher_lens_reviews v ON v.request_id=r.id
    LEFT JOIN graded_papers p ON p.id=v.graded_paper_id
    WHERE r.reason='lens:mark_paper' AND r.requested_by=$1
      AND ($2::bigint IS NULL OR r.id<$2)
    ORDER BY r.id DESC LIMIT 26`,[req.auth?.user_id,before]);
  res.set("Cache-Control","no-store").json({entries:rows.slice(0,25),more:rows.length>25});
});

export default router;
