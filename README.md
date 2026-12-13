# cc-studio

**Write, compile and run C and C++ in your browser, with a live console.** Your program prints a prompt,
waits while you type, and carries on, like a real terminal. Code is compiled and run in throwaway,
locked-down Docker containers.

![cc-studio running a two-file C program that asks for input](docs/screenshot.png)

- Works with **no accounts and no database**: your files live in your browser's localStorage.
- Add **Postgres** and you also get accounts, files saved to the cloud, teachers and classes, GitHub push and
  pull, and an admin dashboard. Every one of those is optional.
- A small Node server runs each program in its own sandbox and streams the input and output over a WebSocket.
- Built to be shown to other people: it can serve a classroom of about 200 at once on a modest VPS.

## Contents

[Features](#features) · [Quick start](#quick-start) · [Using the app](#using-the-app) ·
[Accounts, classes and GitHub](#accounts-classes-and-github) · [Admin dashboard](#admin-dashboard) ·
[Configuration](#configuration) · [How it works](#how-it-works) · [Security](#security-model-and-limits) ·
[Capacity](#capacity) · [Deployment](#deployment) · [HTTP API](#http-api) · [WebSocket protocol](#websocket-protocol) ·
[Project layout](#project-layout) · [Development](#development) · [Credits](#credits)

## Features

**Editor and files**
- Monaco editor (the editor from VS Code) with C, C++ and Markdown highlighting, in dark or light, four accent colors.
- A file explorer: new file, upload, download, delete, nested folders. Several files per program,
  headers included. File types: `.c .cpp .cc .cxx .h .hpp .hh .hxx .txt .md`.
- **Only the open file's folder is built.** Open `src/main.c` and the `.c` files under `src/` are compiled
  and linked; `src-2/` can have its own `main.c` and be run on its own. Files in other folders are still
  available to `#include`.
- **Format** button (`Shift+Alt+F`): the real `clang-format`, compiled to WebAssembly and run in your
  browser, so nothing is sent anywhere. Choose LLVM, Google, GNU, Chromium, Mozilla, WebKit or Microsoft style.
  One undo step reverts it.
- **Auto indent** on or off, and an **indent size** of 2, 4 or 8 spaces.

**Running**
- A real interactive console: output appears as it is printed (even a prompt with no newline), and what you
  type goes to the program's stdin. `Ctrl+C` stops it, `Ctrl+D` ends the input.
- Compiler warnings and errors (`-Wall`) are parsed into a **Diagnostics** tab and drawn inline in the editor.
  The console stays clean: a build with warnings prints nothing from the compiler, a failed build prints
  just its errors.

![Diagnostics: an error with a friendly hint, and a warning drawn inline in the editor](docs/screenshot-diagnostics.png)

**Friendly mode** (on by default, in Settings)
- A plain-English hint under common compiler and linker errors (*"You forgot a semicolon. Classic."*) and a
  note after crashes and limits (a segfault, a division by zero, a runaway loop).
- A quip on the empty console, a few easter eggs in the stdin box, and a build counter and streak in the
  bottom bar. Turn it off for the raw output.

**Comfort**
- **Resizable columns:** drag the dividers between Files, the editor and the console panel. Double-click a
  divider to reset it; the arrow keys work too. The editor never gets narrower than 280 px, and your widths
  are remembered.
- Collapsible sidebar and panel (they shrink to a slim rail), and a separate font size and text color for
  the console.
- Works on a phone-sized screen; if the editor library can't load, a plain textarea takes over.

**With a database (optional)**
- Log in with email and password, a username, or GitHub, and your files follow you to any device.
- Teachers and students: classes with a join code, starter code, shared programs, a roster, and a read-only
  view of a student's work.
- Push and pull one GitHub repository from the editor, and see its recent commits in a **Git** tab.
- An admin dashboard for the super admin.

## Quick start

You need **Node.js 20+** and **Docker**.

```bash
git clone https://github.com/hhsonet/cc-studio.git
cd cc-studio

docker pull gcc:13                  # the compiler image the sandboxes use
sudo usermod -aG docker "$USER"     # let your user run docker, then log out and back in

npm install
npm start
```

Open <http://localhost:3000>. The log should say `Runner ready (Docker image gcc:13)`. Press **Compile**.

If Docker isn't usable, the app still starts, but **Compile** answers "The code runner failed to start" or
"Interactive mode is not available". Run `docker image inspect gcc:13` as the same user to check.

> Being in the `docker` group is equivalent to root access for that user. Run cc-studio as a dedicated,
> unprivileged user on a machine that has nothing else valuable on it.

That is the whole setup for the no-accounts version. To turn on accounts and the rest, see
[Accounts, classes and GitHub](#accounts-classes-and-github).

## Using the app

| Key | Does |
|-----|------|
| `Ctrl/Cmd + Enter` | Compile and run |
| `Shift + Alt + F` | Format the open file |
| `Enter` (in `stdin ›`) | Send a line of input |
| `Ctrl + C` (in `stdin ›`) | Stop the running program |
| `Ctrl + D` (in `stdin ›`) | End of input (EOF) |
| `↑` / `↓` (in `stdin ›`) | Earlier inputs |
| `←` / `→` (on a column divider) | Resize it (`Shift` for bigger steps) |
| `Esc` | Close a menu |

Input typed before the program has started is delivered as soon as it does.

**Console commands** (type them at `stdin ›` while no program is running; a running program always
receives exactly what you type):

| Command | Does |
|---------|------|
| `about` (also `sonet`, `hhs`, `hasan sonet`) | Shows the author card |
| `ls` | Lists your files |
| `clear` | Clears the console |
| `help` | Lists these, plus a few jokes (`sudo`, `whoami`, `make coffee`, ...) |

**Settings** (the avatar at the bottom of the sidebar): theme, accent color, editor font size, auto indent,
indent size, format style and Friendly mode. The **Aa** button in the console sets its own font size and
text color. Changing a setting never rewrites code you already wrote.

## Accounts, classes and GitHub

Everything in this section needs a Postgres database. Without `DATABASE_URL` the app runs exactly as before
and none of these buttons appear.

### Turn it on

```bash
# a database for cc-studio (any recent Postgres works; this one is local to the machine)
docker run -d --name cc-studio-db --restart unless-stopped \
  -e POSTGRES_USER=ccstudio -e POSTGRES_PASSWORD='choose-a-password' -e POSTGRES_DB=ccstudio \
  -p 127.0.0.1:5433:5432 -v cc-studio-pgdata:/var/lib/postgresql/data postgres:16

openssl rand -base64 32             # a key for encrypting stored secrets (GitHub tokens)
```

Put these in `.env`, then start the app. The tables are created on start-up.

```ini
DATABASE_URL=postgres://ccstudio:choose-a-password@127.0.0.1:5433/ccstudio
TOKEN_ENCRYPTION_KEY=<the output of openssl rand -base64 32>
```

Create the first account, the **super admin** (the password comes from the environment so it never lands in
shell history or `ps`):

```bash
ADMIN_PASSWORD='a-long-password' node scripts/create-superadmin.js admin
```

Run it again for the same username to reset that account's password.

### Accounts

- **Sign up** with an email and a password of at least 8 characters. **Log in** with the email or a username.
- Passwords are hashed with scrypt. A login is a random token in an `httpOnly`, `SameSite=Lax` cookie (30 days);
  only its SHA-256 is stored.
- **Cloud files:** while you are logged in, your files are saved to your account a moment after you stop
  typing and loaded on any device. One workspace per account: up to 500 files, 64 KB per file, 20 MB in total.
  If your browser and your account differ at login, you choose which wins.
- **Profile:** your details, change password, and your GitHub connection.

### Roles

| Role | Can |
|------|-----|
| **Student** (everyone starts here) | Join classes, copy the starter code and shared programs |
| **Teacher** (promoted by the super admin) | Everything above, plus create classes, hand out code, manage the roster and see their students' work |
| **Super admin** | Everything, plus the [admin dashboard](#admin-dashboard) |

### Classes

- A teacher makes a class on the **Classes** page and gets a 7-character **join code**. Students enter the
  code once.
- **Assignments:** save a folder of your own files, then add it as an assignment. A student clicks **Get
  starter code** and gets their own copy in a folder of their files. If that folder already exists they are
  asked before it is replaced. Later changes to your files do not change copies already handed out.
- **Share a program:** the **Share** button in the editor sends the open file to a class in one step.
- **Roster:** reset a student's password (they are signed out everywhere) or remove them from the class.
  Removing a student does not delete their files.
- **View and run a student's code:** the roster opens the student's files in the editor as a **read-only
  copy**. You can run and edit it, but nothing is saved, neither in your browser nor to your account.
- A teacher can only see students who are in one of their own classes.

### Home

`/home` is a signed-in person's overview. A student sees their exams (open now with the time left, coming up, finished with the score when the teacher allows it), the newest assignments and shared programs from all their classes with how far they got (and a button to get the starter code), and their classes. A teacher sees the exams running right now (how many are sitting and have submitted), their other exams and the classes they teach. It reads `GET /api/exams/mine` and `GET /api/classes/recent`.

### Activity

Profile and Home show a GitHub-style contributions grid for the last 15 weeks, with streaks and totals. One contribution is a compile (Run over the WebSocket, counted when the person is signed in), a stretch of saved editing (at most one per 10 minutes), a GitHub push, an exam submission made by the student, or an assignment's starter code copied in. Counts are kept per person per day in `activity_days`, by day in `ACTIVITY_TZ` (default `Asia/Dhaka`); `GET /api/activity` returns your own. Teachers see each student's last 12 weeks as a small strip on the class roster (`GET /api/activity/class/:id`) and can click it for the 15-week grid (`GET /api/activity/:userId`); the super admin can see anyone's. Students never see each other's. Counting started with this feature: earlier activity was not recorded.

### Marks

Each class has a **Marks** tab: the gradebook. Nothing fills in by itself. The teacher adds a column for anything they mark (name and maximum), types marks into the cells (each is saved on leaving it; Enter moves down like a spreadsheet), or imports an exam's results into a new column, and imports it again when they want newer exam marks. Columns can be renamed, moved and deleted, and stay hidden from students until published. The table shows each student's total and percentage and each column's class average, and exports to CSV. Students see their own marks in published columns, with their total. Tables: `mark_columns`, `marks`; API under `/api/marks`.

### Exams

A teacher opens the **Exams** menu (its own page, not part of a class) and writes an exam, and ticks the classes that get it, or none (one exam can go to several sections; results list them together with each student's class; a class can be taken off while none of its students has started): a title, a time limit, an optional opening and closing time, and up to 20 coding questions (C or C++), each with starter code and up to 20 test cases (input on stdin, expected output, optionally hidden from students). Publishing it makes it appear for the class. The editor lists the questions read-only; adding or editing one opens a popup. The question text is **Markdown** (headings, bold, lists, tables, code blocks, links), with a live preview in the editor; line breaks are kept, HTML is shown as typed and pictures appear as links.

On an exam's results page, **Rank list** puts the marked students in order (equal marks: less time from starting to the last change in their code is higher, and the same minutes share a place; only the teacher sees it; its full screen view, for projecting, leaves out student IDs and who left the page), and **Export to Excel** downloads every student's marks per question, total and percent as an `.xlsx` file.

A student clicks **Start exam**. The editor then shows only the exam's files: a folder named from the exam's random code and the student's ID (`exam-483920-2021001`, or the username when there is no ID) with one file per question inside (`Q1.c`, `Q2.cpp`, ...), with GitHub and sharing off, a question panel with the examples and a **Check the examples** button, and a clock. The server fixes the deadline (the time limit, or the closing time if that comes first); answers are saved every couple of seconds and the server submits and marks them itself if the time runs out. An exam is open on **one device at a time**: opening it on another device takes it over and the earlier one is closed at once (it shows a message and can save nothing more). Moving to a different device or network is logged and flagged; signing in again in the same place is not. Students may submit as often as they like until the time is up: every submission is kept for the teacher, and only the last one counts and is marked. Pasting, dropping or copying text in the editor is blocked, and those attempts, and time spent away from the page, are logged for the teacher (a deterrent, not a lock: a student can still use another device).

**Sets, entry codes and guests.** An exam has one or more **sets** (papers, such as A and B). Each question belongs to one set or to all of them. Ticking *Students enter a 4-digit exam code* gives every set its own code. The teacher presses **Open entry** on the exam (for N minutes, then it closes by itself) and reads the codes out or prints one on each paper; typing a code starts the exam in that code's set, so the papers can be handed out at random. While entry is open, every page shows a banner with **Enter code**, signed in or not (`GET /api/exams/open` names no class and no code). Someone with no account also gives a name, student ID and section and sits as a **guest**: a temporary account (`users.guest`) that can use the exam routes and nothing else, shown with a *guest* badge because what they typed is not verified. A second entry with the same ID is refused until the teacher presses **Let back in** (so typing a classmate's ID cannot take their sitting). Entry is limited to 150 tries per address per 10 minutes. Each set may carry an optional **PDF** of the printed paper (up to 10 MB, checked to be a PDF), which students in that set open from the exam bar. Results, marking, flags and similarity work per set; students are marked out of their own set's questions. An exam without codes works as before (one set, class members just press Start). Tables: `exam_sets`, plus `set_id` on questions and sittings.

Marking runs each test in the same Docker sandbox as Run. Output must match exactly, ignoring spaces at the end of a line and blank lines at the end. A student gets partial credit: each test has a weight (1 unless changed), and the points are shared by the weight of the tests passed. A question can also **allow extra text before the answer**: the last lines printed must then be the expected lines, each with at most a prompt or a label in front (`Enter n: 30`, `Sum = 30`); text after the answer still fails, a number cannot be part of a longer one or the end of a list, and an answer in words must follow `:`, `=`, `?` or `>`, so `Not Prime` is not `Prime`. Both are part of the question, so they are fixed once a student has started. When reviewing a sitting, the teacher has quick mark buttons (0 to 100%) and **Save and next student**. The teacher sees every student's code, per-test results and the page log, can overrule any mark, mark again, or give a student more time. **Check similarity** compares every pair of answers to the same question (`lib/similarity.js`: comments, spacing and names ignored, starter code and lines most of the class wrote left out) and shows the pairs that look alike side by side, with the shared lines highlighted. While a student writes, each answer is saved as a snapshot every 10 seconds (at once after a jump of 150+ characters), and their compiles of exam files are logged, so the teacher can **replay** how each answer was written: step by step (Back / Next, or the arrow keys on the slider) or played at 0.25× to 16×, with the lines each step added in green and the ones it removed in red. **Unusual activity** is flagged per student (`lib/examflags.js`, a reason to look closer, never proof): code that appeared all at once (pasting is blocked, so it was not typed), typing faster than people type, a burst of code right after time away, a long answer never compiled, answers very alike to a classmate's, long time away, paste attempts, a phone or several devices or networks, and full marks far faster than the class. Each sitting also keeps the student's IP and device (phone, tablet or computer, with OS and browser, read from the User-Agent: a hint, not proof) at start and submit, and every distinct IP and device seen. Tables: `exams`, `exam_questions`, `exam_attempts`.

### GitHub

Link one repository to your profile, then push and pull it from the editor.

- **Pull** (one click in the top bar) brings the repository's source, header, text and Markdown files into a
  folder with the repository's name. Files with the same name are replaced by the repository's version, without asking (the Console lists
  each file that was overwritten); files that only exist in cc-studio are kept.
- **Push** commits that folder to the repository's default branch as one commit, with your message. Only the
  repository's own folder is ever pushed.
- The **Git** tab next to Console lists the repository's last 20 commits, and every push or pull also writes
  a line in the Console.
- **Sign in with GitHub:** "Continue with GitHub" in the login dialog. It asks GitHub only for your public
  profile. A new GitHub user gets a student account named after their GitHub username (with a suffix if the
  name is taken); it never merges into an existing account by name or email. A GitHub account is tied to one
  cc-studio account by its numeric id, and a password account becomes reachable through GitHub only after it
  has connected that GitHub account in its profile.
- Connecting for push and pull asks for the `public_repo` permission (public repositories). Set
  `GITHUB_SCOPE=repo`, or choose it on the admin page, to allow private repositories too.

**Setting up GitHub** (once, by the super admin):

1. At <https://github.com/settings/applications/new> create an **OAuth App** (not a GitHub App: a GitHub App's
   token cannot create repositories and has to be installed on every repository). Set the homepage URL to
   your public address and the **Authorization callback URL** to
   `https://<your address>/api/github/oauth/callback`.
2. Tick **Enable Device Flow** if you want the typed-code fallback, and **Generate a new client secret**.
3. Open the [admin dashboard](#admin-dashboard) → **GitHub settings**, enter the public address, Client ID and
   client secret, and click **Save**. It applies right away, with no restart.

With a client secret, users get GitHub's normal **Authorize** page. Without one, GitHub login falls back to
typing a short code on github.com. Stored GitHub tokens are encrypted with `TOKEN_ENCRYPTION_KEY`; if you
change that key, everyone has to connect GitHub again.

## Connect your own Claude (MCP)

Teachers and super admins can let their own Claude write and run their exams and look over their classes. No Anthropic API key is needed and cc-studio never calls Anthropic: it is an MCP server that Claude calls.

1. On the profile page, under **Claude access**, create a token: full control, or **read only** (no changes and no entry codes). Your password is asked again (accounts without one must have signed in within 10 minutes). The token is shown once, with the command to run. In claude.ai, add `https://your.site/mcp` as a custom connector with the token as a bearer token.
2. Run that command where you use Claude Code: `claude mcp add --scope user --transport http cc-studio https://your.site/mcp --header "Authorization: Bearer ccs_..."`.
3. Ask, for example, "make a two-set draft exam on arrays" or "who failed question 2?".

Claude can list and read exams, create drafts, edit settings and questions, publish, open entry, and read results and submitted code. For classes it can list them, read their students, activity and marks sheet, and give an exam to chosen classes. It cannot delete exams, create or change classes, change marks or manage people. Students appear by name and ID; email addresses, IP addresses and devices are never sent. Tokens last 90 days, only their hash is stored, and a new password ends them. Questions lock once a student starts, as on the web, and a sitting exam cannot be unpublished or changed through Claude.

Submitted code is written by students and Claude reads it, so keep Claude Code's permission prompts on for `set_published`, `set_entry`, `set_exam_classes` and the editing tools. If the exam is open in your browser while Claude edits it, reload before saving.

## Admin dashboard

`/admin.html`, for the super admin only. It shares a sidebar and top bar with the Classes and Profile pages,
and the account menu has a Light and Dark switch.

| Page | What it does |
|------|--------------|
| **Overview** | Accounts, classes, assignments, signed-in sessions, database size, the newest accounts, and what needs attention (for example GitHub not set up) |
| **Users** | Search and filter everyone; change a role between student and teacher; reset a password; delete an account. Super admin accounts are protected. **Profile** opens a read-only page for one person: their details, activity grid, the classes they teach or joined, and their exams with scores |
| **All classes** | Every class on the server with its teacher, size and join code; delete any class |
| **GitHub settings** | The public address, Client ID, client secret (stored encrypted, never shown again) and permission. A button asks GitHub whether it knows the Client ID |

## Configuration

Copy `.env.example` to `.env`, or set the variables in the environment. All are optional.

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `3000` | Port the server listens on (a reverse proxy such as Caddy forwards to it) |
| `HOST` | `127.0.0.1` | Address it listens on: this computer only, so nobody on the network can skip the proxy or tunnel. Set `0.0.0.0` only if the proxy runs on another machine, or to let a local network open the app directly |
| `MAX_DEVICES` | `2` | How many devices a student may be signed in on at once; signing in on one more signs the oldest out. `0` means no limit. Teachers and admins are never limited. Signing in again in the same browser replaces its old sign-in, so it counts once |
| `ALLOWED_NETS` | (anyone) | With `HOST=0.0.0.0`: a comma-separated list of addresses or ranges (`10.100.110.0/24, 192.168.1.20`) that may connect. This computer is always allowed; every other address is dropped before it is read. A bad entry stops the server from starting |
| `RUNNER_IMAGE` | `gcc:13` | Docker image used to compile and run code. It must already be pulled |
| `TRUST_PROXY` | on | The per-IP limits and secure cookies believe `X-Forwarded-For` and `X-Forwarded-Proto` when the connection comes from loopback (a reverse proxy on the same host). Set to `false` if nothing is in front of the app |
| `MAX_SESSIONS` | `200` | Programs alive at once. Most are just waiting for input, about 15 MB each |
| `MAX_COMPILES` | cores - 1 | Container starts and compiles running at once; the rest wait in line |
| `RUNS_PER_MINUTE` | `60` | Runs per IP per minute (generous, because a classroom can share one IP) |
| `CONNS_PER_IP` | `30` | Simultaneous WebSocket connections per IP |
| `DATABASE_URL` | unset | Postgres connection string. Unset means no accounts, classes, GitHub or admin pages |
| `TOKEN_ENCRYPTION_KEY` | unset | 32 random bytes in base64 (`openssl rand -base64 32`). Encrypts stored secrets. Required for GitHub, and it must stay in `.env` |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `PUBLIC_URL`, `GITHUB_SCOPE` | unset, `public_repo` | **Defaults only.** The admin page saves the same values in the database, and what is saved there wins. `PUBLIC_URL` is where GitHub sends users back, for example `https://cc.example.com` |

To change the author name and link shown by the credit and the `about` card, edit the `AUTHOR` constant at
the top of `public/app.js`.

## How it works

```
browser ──HTTPS / WSS──▶ reverse proxy (Caddy) ──▶ Node + Express (:3000) ──docker run──▶ gcc container
   │                                                  │  static files, /api, /ws/run           (one per run)
   │                                                  └──▶ Postgres (optional): accounts, files, classes
   └─ without a database, files and settings stay in localStorage
```

1. The page sends the project's files and the open file to `/ws/run`.
2. The server validates them (names, sizes, language), writes them to a fresh temp directory and starts
   **one container**.
3. Inside it, a short shell wrapper compiles with `gcc` or `g++`, prints a marker on stderr, and then
   `exec`s the program under `stdbuf` so its output is unbuffered (a prompt with no newline still appears).
   The server uses the markers to tell compiler output from the program's own output.
4. Your input is written to the program's stdin; output and the final exit status stream back.
5. When the run ends, or the tab closes, the container is killed and the temp directory deleted.

Compiler flags: `gcc -std=gnu17 -Wall -O1` for C (plus `-lm`), `g++ -std=gnu++20 -Wall -O1 -pthread` for C++ (plus `-lm`), with
the project root and the open file's folder on the include path.

Running code never touches the database: the files for a run are sent over the WebSocket, whether or not you
are logged in.

**Database tables** (created on start-up): `users`, `sessions`, `workspaces` (one JSON document of files per
user), `classes`, `class_members`, `assignments` (assignments and shared programs), `github_links` (encrypted
token and the linked repository) and `app_settings` (admin settings, secrets encrypted).

## Security model and limits

Every run happens in a container with:

| Protection | Setting |
|------------|---------|
| Network | none (`--network none`) |
| Privileges | all capabilities dropped, `no-new-privileges`, non-root user (`65534`) |
| Filesystem | read-only root; your source mounted read-only; a 64 MB tmpfs for the binary |
| Resources | 384 MB memory (no swap), 1 CPU, 64 processes, 256 open files |
| CPU time | 10 s of CPU (waiting for your input costs nothing) |
| Wall clock | 5 minutes per run, 60 s without any input or output |
| Output | 1 MB, then the program is stopped |

Server side: one origin only (WebSocket upgrades from other sites are refused), a strict
Content-Security-Policy, size and name validation (`..`, absolute paths and odd characters are rejected;
at most 200 files and 64 KB in total), per-IP run and connection limits, and a global cap on live programs.
The page needs `'wasm-unsafe-eval'` in its CSP for the in-browser formatter; ordinary `eval()` stays blocked.

**Accounts and secrets** (when the database is on):
- Passwords: scrypt with a random salt. Sessions: a random token in an `httpOnly` cookie, stored only as a hash.
  Logging in does the same work for an unknown email, so response time doesn't reveal which emails exist.
- State-changing requests must come from this site (`Origin` check on top of `SameSite=Lax`), and anything
  with a body must be JSON. Login, sign-up, GitHub and password-reset endpoints are rate limited.
- GitHub tokens and the GitHub client secret are encrypted at rest (AES-256-GCM). The web sign-in flow uses a
  random one-time `state` kept in a cookie, and the client secret is never sent to the browser.
- Teachers can read only the workspaces of students in their own classes; admin routes check the role on
  every request; a super admin account cannot be deleted or demoted from the UI.
- Admin-saved settings never return the secret, only whether one is set.

Docker isolation is not as battle-tested as a dedicated judge such as isolate or Judge0. Keep Docker and the
kernel up to date, and don't run anything else valuable as the same user.

## Capacity

Measured on an 8-core, 16 GB VM with a real Docker daemon:

- A program waiting at an input prompt costs about **15 MB** and no CPU, so 200 live sessions use roughly 3 GB.
- Starting a container and compiling is the expensive part. The host sustains about **4 new runs per
  second** (load average near 7 of 8 cores); raising `MAX_COMPILES` beyond cores - 1 does not help.
- 200 users each pressing Run once, spread over a minute: every run succeeded, median time to first output
  1.2 s, slowest 3.9 s.
- 200 users pressing Run in the *same second*: every run succeeded, but they queue (median wait about 25 s,
  slowest about 50 s).

For sustained load above roughly 4 runs per second, use a bigger machine or a second instance. The account
features are light by comparison: a cloud save is one small JSON write.

## Deployment

**Keep it running.** `deploy/cc-studio.service` runs the server as a systemd user service that starts at boot and restarts within seconds if it stops (needs `loginctl enable-linger <user>` once). `deploy/cc-studio-backup.timer` runs `scripts/backup-db.sh` every night: a compressed `pg_dump` in `~/backups/cc-studio/`, kept 14 days. Install both with:

```sh
cp deploy/cc-studio.service deploy/cc-studio-backup.* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now cc-studio.service cc-studio-backup.timer
```

After changing server code, `systemctl --user restart cc-studio`. Restore a backup into an empty database with `gunzip -c FILE.sql.gz | docker exec -i cc-studio-db psql -U ccstudio -d ccstudio`.

On the server: put the app in `/opt/cc-studio`, run `npm ci --omit=dev`, create `.env`, make sure the service
user is in the `docker` group and has pulled the image (`docker pull gcc:13`). For accounts, also run Postgres
and set `DATABASE_URL` and `TOKEN_ENCRYPTION_KEY` (see [Turn it on](#turn-it-on)).

**pm2**

```bash
sudo npm install -g pm2
cd /opt/cc-studio
pm2 start server.js --name cc-studio
pm2 save
pm2 startup        # run the command it prints, so the app restarts on boot
```

**systemd** (`/etc/systemd/system/cc-studio.service`)

```ini
[Unit]
Description=cc-studio
After=network.target docker.service
Requires=docker.service

[Service]
WorkingDirectory=/opt/cc-studio
ExecStart=/usr/bin/node server.js
EnvironmentFile=/opt/cc-studio/.env
Restart=on-failure
User=ccstudio
SupplementaryGroups=docker
NoNewPrivileges=true
PrivateTmp=false
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

`LimitNOFILE` is for about 200 sessions, each holding several pipes and sockets. `PrivateTmp` stays off
because each run's source is written to a temp directory that Docker must be able to mount.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cc-studio
journalctl -u cc-studio -f
```

**Caddy** (`/etc/caddy/Caddyfile`; Caddy fetches the HTTPS certificate itself and proxies WebSockets with no
extra configuration)

```caddyfile
code.example.com {
    encode zstd gzip
    reverse_proxy localhost:3000
}
```

Over plain HTTP (for example `http://<ip>:3000`) everything works too; the app turns off the
`upgrade-insecure-requests` CSP directive so the CSS and scripts still load.

**Behind a proxy with accounts:** keep `TRUST_PROXY` on so cookies are marked `Secure` and per-IP limits see
real addresses, and set the **public address** on the admin page (or `PUBLIC_URL`) so GitHub sign-in sends
users back to the right place. The GitHub OAuth App's callback URL must match it. Back up the database
(`pg_dump`) and keep `TOKEN_ENCRYPTION_KEY` with the backup, because the stored GitHub tokens cannot be read
without it.

## HTTP API

JSON over HTTP, under `/api`, only when `DATABASE_URL` is set. Everything except sign-up, login, the
`/api/me` check and the GitHub sign-in routes needs a logged-in cookie.

| Area | Routes |
|------|--------|
| Account | `POST /signup`, `/login`, `/logout`, `/password` · `GET /me` · `GET`/`PUT /workspace` |
| Classes | `GET`/`POST /classes` · `POST /classes/join` · `GET`/`DELETE /classes/:id` · `/classes/:id/students/:uid` (remove, reset password, read workspace) · `/classes/:id/assignments` (add, delete, start) · `POST /classes/:id/shares` · `DELETE /classes/:id/membership` (leave) |
| GitHub | `GET /github/status`, `/repos`, `/commits` · `PUT`/`DELETE /github/repo` · `DELETE /github` (disconnect) · `POST /github/export`, `/import` · connect: `/github/device/start`, `/github/device/poll`, `/github/oauth/connect` · sign in: `/github/login/status`, `/github/login/start`, `/github/login/poll`, `/github/oauth/login`, `/github/oauth/callback` |
| Admin (super admin) | `GET /admin/stats`, `/admin/users`, `/admin/users/:id`, `/admin/classes` · `PUT /admin/users/:id/role` · `POST /admin/users/:id/password` · `DELETE /admin/users/:id`, `/admin/classes/:id` · `GET`/`PUT /admin/settings/github` · `POST /admin/settings/github/check` |

## WebSocket protocol

Endpoint: `/ws/run`, JSON text messages.

Client to server:

| Message | Meaning |
|---------|---------|
| `{type:"run", language:"c"\|"cpp", files:[{path, content}], entry}` | Start a run. `entry` is the open file; only the sources in its folder are compiled. `source_code` is accepted instead of `files` for a single main file |
| `{type:"input", data}` | Text for the program's stdin (at most 4 KB per message, 64 KB per run) |
| `{type:"eof"}` | Close stdin |
| `{type:"kill"}` | Stop the program |

Server to client:

| Message | Meaning |
|---------|---------|
| `{type:"compile", text, ok}` | Compiler output. `ok:false`: the build failed and nothing runs. `ok:true`: warnings only |
| `{type:"started"}` | The program is running |
| `{type:"out", stream, data}` | stdout or stderr text |
| `{type:"exit", code, signal, reason, ms}` | The run ended. `reason` is one of `compile_error`, `timeout`, `idle`, `cpu_limit`, `memory_limit`, `output_limit`, `killed`, or empty |
| `{type:"error", code, message}` | `code` is `invalid`, `rate_limited`, `busy`, `unavailable` or `internal` |

Limits on `files`: at most 20, 64 KB in total; paths are relative, use `A-Za-z0-9_.-/`, and end in `.c`,
`.cpp`, `.cc`, `.cxx`, `.h`, `.hpp`, `.hh`, `.hxx`, `.txt` or `.md`.

## Project layout

```
server.js             Express app: security headers, static files, /api routers; starts the HTTP and WebSocket servers
lib/interactive.js    /ws/run: protocol, per-IP limits, origin check, session cap
lib/runner.js         Docker runner: one container per run, limits, markers, signals
lib/validate.js       Request validation and the "which files to compile" rule
lib/db.js             Postgres connection and the table definitions
lib/auth.js           Sign-up, login, sessions, password change, cloud workspace; shared guards
lib/classes.js        Classes, assignments, shared programs, roster
lib/exams.js          Exams: authoring, sitting, submit/time-up, marks (/api/exams)
lib/examgrade.js      Runs a student's program against an exam's test cases
lib/similarity.js     Finds exam answers that look alike
lib/github.js         GitHub connect, sign-in (device and web flow), push, pull, history
lib/settings.js       Run-time settings saved by an admin (GitHub app values), and their routes
lib/admin.js          Admin dashboard API: stats, users, classes
lib/crypto.js         AES-256-GCM for stored secrets
scripts/create-superadmin.js    Create or reset the super admin account
public/
  index.html          The editor page
  app.js              Editor, files, panels, console, settings, running
  account.js          Login dialog, cloud save, Share, teacher view
  github.js           Pull and Push buttons, the Git tab
  resize.js           Draggable column dividers
  friendly.js         Friendly mode: error hints, crash notes, quips, easter eggs, build stats
  format-config.js    The clang-format settings used by the Format button
  shell.js, shell.css, theme.js   The sidebar and top bar shared by the pages below, and the saved theme
  profile.*  classes.*  admin.*   The Profile, Classes and Admin pages
  style.css, fonts.css, fonts/    Look and self-hosted fonts
  vendor/clang-format/            clang-format compiled to WebAssembly (unmodified)
tests/                node:test suite
docs/                 Screenshots used in this README
```

There is no build step: the files in `public/` are served as they are. Monaco is loaded from jsDelivr.

## Development

```bash
npm install
npm test          # runs the whole suite
npm start         # PORT=3100 npm start to use another port
```

The tests for running code need **neither Docker nor the compiler image**: they use a fake runner for the
WebSocket protocol and a fake `docker` executable to exercise the real runner's process handling (compile
errors, crashes, kill, idle and output limits, the compile queue). They also load the same WebAssembly
formatter as the browser, and check validation, the Friendly-mode table, the column-resize maths and the
server's headers.

The account, class, GitHub and admin tests run against a real Postgres: with `DATABASE_URL` set (to a role that
may create databases) each suite creates a throwaway database, runs, and drops it, so your data is never
touched. Without `DATABASE_URL` those suites are skipped. GitHub is replaced by an in-memory fake, so no test
talks to the network.

To check the real thing end to end, start the app with Docker access and run a program in the browser.

## Credits

- [Monaco Editor](https://github.com/microsoft/monaco-editor) (MIT), loaded from jsDelivr.
- [clang-format](https://clang.llvm.org/docs/ClangFormat.html) from LLVM (Apache-2.0 with LLVM exceptions),
  as WebAssembly via [`@wasm-fmt/clang-format`](https://github.com/wasm-fmt/clang-format) (MIT). Both license
  texts are in `public/vendor/clang-format/`.
- [IBM Plex Sans](https://github.com/IBM/plex) and [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono)
  (SIL Open Font License 1.1), self-hosted; license texts in `public/fonts/`.
- The visual design follows a "C Compiler" design made in Claude Design.
- The compiler is `gcc`, from the official [`gcc` Docker image](https://hub.docker.com/_/gcc).

Built by [hhsonet](https://github.com/hhsonet).

## License

[MIT](LICENSE), Copyright (c) 2026 hhsonet.

The third-party pieces keep their own licenses, and their license texts are included next to the files they
cover: `public/fonts/IBM-Plex-OFL.txt`, `public/fonts/JetBrains-Mono-OFL.txt`,
`public/vendor/clang-format/LICENSE` (the WebAssembly wrapper, MIT) and
`public/vendor/clang-format/LLVM-LICENSE.txt` (clang-format itself, Apache-2.0 with LLVM exceptions).
