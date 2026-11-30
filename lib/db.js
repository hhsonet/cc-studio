'use strict';

const { Pool } = require('pg');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON users (lower(email));

-- Added after the first release: usernames (no '@'), roles, and accounts without an email.
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
-- Asked at sign-up: the person's real name (required there) and their student id (optional).
ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS student_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'student';
ALTER TABLE users ALTER COLUMN role SET DEFAULT 'student';
UPDATE users SET role = 'student' WHERE role = 'user';
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON users (lower(username));
-- The GitHub account (numeric id, which never changes) that may sign in as this user.
ALTER TABLE users ADD COLUMN IF NOT EXISTS github_id BIGINT;
CREATE UNIQUE INDEX IF NOT EXISTS users_github_id ON users (github_id) WHERE github_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);

-- One cloud workspace per user: { files, open, collapsed } as a single JSON document.
CREATE TABLE IF NOT EXISTS workspaces (
  user_id    BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data       JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Classes: a teacher owns a class, students join with its code.
CREATE TABLE IF NOT EXISTS classes (
  id         BIGSERIAL PRIMARY KEY,
  teacher_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  code       TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS classes_teacher ON classes (teacher_id);

CREATE TABLE IF NOT EXISTS class_members (
  class_id  BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (class_id, user_id)
);
CREATE INDEX IF NOT EXISTS class_members_user ON class_members (user_id);

-- Starter code a teacher hands out: { relative/path.c: text }.
CREATE TABLE IF NOT EXISTS assignments (
  id         BIGSERIAL PRIMARY KEY,
  class_id   BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  folder     TEXT NOT NULL,
  files      JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assignments_class ON assignments (class_id);
-- 'assignment' (a folder of starter files) or 'shared' (one program the teacher sent from the editor).
ALTER TABLE assignments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'assignment';

-- A user's linked GitHub account, and the one repository they work with (repo). The OAuth token is stored encrypted (see lib/github.js).
CREATE TABLE IF NOT EXISTS github_links (
  user_id      BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  github_login TEXT NOT NULL,
  token_enc    TEXT NOT NULL,
  scope        TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE github_links ADD COLUMN IF NOT EXISTS repo TEXT;

-- Exams: a teacher sets coding questions for a class; students sit them once, against a clock the server keeps.
CREATE TABLE IF NOT EXISTS exams (
  id           BIGSERIAL PRIMARY KEY,
  class_id     BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title        TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  duration_min INT NOT NULL,
  opens_at     TIMESTAMPTZ,
  closes_at    TIMESTAMPTZ,
  published    BOOLEAN NOT NULL DEFAULT false,
  show_scores  BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exams_class ON exams (class_id);
-- A random code for each exam ("exam-483920"): the first part of the folder a student's answers are in.
ALTER TABLE exams ADD COLUMN IF NOT EXISTS code TEXT;
DO $$ DECLARE r RECORD; c TEXT; BEGIN
  FOR r IN SELECT id FROM exams WHERE code IS NULL LOOP
    LOOP
      c := 'exam-' || lpad((100000 + floor(random() * 900000))::int::text, 6, '0');
      EXIT WHEN NOT EXISTS (SELECT 1 FROM exams WHERE code = c);
    END LOOP;
    UPDATE exams SET code = c WHERE id = r.id;
  END LOOP;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS exams_code ON exams (code);

-- One coding task. tests: [{ input, expected, hidden }]; the student sees the visible ones as examples.
CREATE TABLE IF NOT EXISTS exam_questions (
  id         BIGSERIAL PRIMARY KEY,
  exam_id    BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  position   INT NOT NULL,
  title      TEXT NOT NULL,
  prompt     TEXT NOT NULL DEFAULT '',
  language   TEXT NOT NULL DEFAULT 'c',
  points     INT NOT NULL DEFAULT 10,
  starter    TEXT NOT NULL DEFAULT '',
  tests      JSONB NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS exam_questions_exam ON exam_questions (exam_id, position);

-- One sitting per student. answers: { questionId: code }. events: what the page saw (away, paste, ...).
-- grades: { questionId: { passed, total, points, compile, results } } is what the test cases gave (rewritten on every
-- regrade); adjust: { questionId: { points, note } } is the teacher's own mark, which wins over it and is never overwritten.
CREATE TABLE IF NOT EXISTS exam_attempts (
  id           BIGSERIAL PRIMARY KEY,
  exam_id      BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  deadline_at  TIMESTAMPTZ NOT NULL,
  submitted_at TIMESTAMPTZ,
  auto_submitted BOOLEAN NOT NULL DEFAULT false,
  answers      JSONB NOT NULL DEFAULT '{}',
  events       JSONB NOT NULL DEFAULT '[]',
  grades       JSONB NOT NULL DEFAULT '{}',
  adjust       JSONB NOT NULL DEFAULT '{}',
  grading     TEXT NOT NULL DEFAULT 'none',
  UNIQUE (exam_id, user_id)
);
CREATE INDEX IF NOT EXISTS exam_attempts_user ON exam_attempts (user_id);
-- Where the student sat it from: the IP that started it, the IP that submitted it (none when the time ran out),
-- and every distinct IP seen while it was open: [{ ip, at }] (first time seen).
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS start_ip TEXT;
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS submit_ip TEXT;
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS ips JSONB NOT NULL DEFAULT '[]';
-- A student may submit as often as they like until the time is up; the last submission is the one that counts.
-- answers is the working copy (saved as they type), final_answers what was last submitted (and is marked),
-- submissions every submission: [{ at, ip, auto, answers }]. submitted_at is the time of the last one.
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS final_answers JSONB;
-- The device (from the browser's User-Agent: "Phone · Android · Chrome") at start and at the submission that counts, and
-- every distinct device seen: [{ label, ua, ip, at }].
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS start_device TEXT;
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS submit_device TEXT;
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS devices JSONB NOT NULL DEFAULT '[]';
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS submissions JSONB NOT NULL DEFAULT '[]';
-- One device at a time: the sign-in (hash of its session token) that holds the sitting, and the device and IP it came from.
-- Opening the exam on another device takes it over; the earlier one is refused from then on.
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS session_hash TEXT;
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS session_device TEXT;
ALTER TABLE exam_attempts ADD COLUMN IF NOT EXISTS session_ip TEXT;
UPDATE exam_attempts SET final_answers = answers,
  submissions = jsonb_build_array(jsonb_build_object('at', submitted_at, 'ip', submit_ip, 'auto', auto_submitted, 'answers', answers))
  WHERE submitted_at IS NOT NULL AND final_answers IS NULL;

-- How each exam answer grew while it was written: a copy every few seconds while the student types (lib/exams.js),
-- for the teacher's replay and for spotting code that appeared all at once.
CREATE TABLE IF NOT EXISTS exam_snapshots (
  id          BIGSERIAL PRIMARY KEY,
  attempt_id  BIGINT NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE,
  question_id BIGINT NOT NULL,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  code        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS exam_snapshots_attempt ON exam_snapshots (attempt_id, question_id, at);

-- The classes an exam is given to (one exam can go to several sections of the same teacher). exams.class_id is
-- always one of them: the exam's home class, which decides who owns it.
CREATE TABLE IF NOT EXISTS exam_classes (
  exam_id  BIGINT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  class_id BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  PRIMARY KEY (exam_id, class_id)
);
CREATE INDEX IF NOT EXISTS exam_classes_class ON exam_classes (class_id);
INSERT INTO exam_classes (exam_id, class_id) SELECT id, class_id FROM exams ON CONFLICT DO NOTHING;

-- What each person did each day (lib/activity.js), for the contributions grid. day is in ACTIVITY_TZ (Bangladesh time).
CREATE TABLE IF NOT EXISTS activity_days (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day     DATE NOT NULL,
  runs    INT NOT NULL DEFAULT 0,
  edits   INT NOT NULL DEFAULT 0,
  pushes  INT NOT NULL DEFAULT 0,
  submits INT NOT NULL DEFAULT 0,
  starts  INT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- Marks (the class gradebook). The teacher adds the columns and fills them in, by hand or by importing an exam's
-- results once (source records which exam; nothing updates by itself). Students see only published columns.
CREATE TABLE IF NOT EXISTS mark_columns (
  id         BIGSERIAL PRIMARY KEY,
  class_id   BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  max_points NUMERIC(8,2) NOT NULL,
  position   INT NOT NULL DEFAULT 0,
  published  BOOLEAN NOT NULL DEFAULT false,
  source     JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mark_columns_class ON mark_columns (class_id, position);
CREATE TABLE IF NOT EXISTS marks (
  column_id  BIGINT NOT NULL REFERENCES mark_columns(id) ON DELETE CASCADE,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  points     NUMERIC(8,2),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (column_id, user_id)
);

-- Settings an admin changes at run time (the GitHub app's Client ID, secret, public address). Secrets are encrypted.
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  secret     BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL
);
`;

/** Connect to Postgres and make sure the tables exist. `query` is pool.query. */
async function createDb(connectionString) {
  const pool = new Pool({ connectionString, max: 10 });
  // A dropped idle connection must not crash the process.
  pool.on('error', (err) => console.error('Postgres pool error:', err.message));
  await pool.query(SCHEMA);
  return { pool, query: (text, params) => pool.query(text, params), close: () => pool.end() };
}

module.exports = { createDb };