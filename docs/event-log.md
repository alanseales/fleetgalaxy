# Event-log contract

FleetGalaxy renders from an **append-only JSON Lines log**. A watcher tails
`~/.claude/projects/**/*.jsonl` (the Claude Code session transcripts on this
machine) and emits **one JSON object per line** to the log. The visualizer
only ever reads the log; it never reads the transcripts itself.

## Line shape

```json
{"ts": "2026-10-26T14:03:12.418Z",
 "type": "message",
 "from": "Zeus",
 "to": "build-3079",
 "repo": "Orbit",
 "summary": "GO: push dev, box slot is yours",
 "socket": "/tmp/claude-501/zeus.sock",
 "tokens": 1840}
```

| Field     | Type           | Required | Meaning |
| --------- | -------------- | -------- | ------- |
| `ts`      | ISO-8601 string | yes     | When the watcher observed the event (UTC). |
| `type`    | enum           | yes      | One of `message`, `session_seen`, `session_gone`, `needs_input`, `input_cleared`, `runner`, `box`, `surface` (formerly `browser`). |
| `from`    | string         | yes      | Session name that produced the event (the node). |
| `to`      | string         | message only | Recipient session name (the edge's far end). Empty for non-message events. |
| `repo`    | string         | yes      | Repository the `from` session is working in (drives colour). |
| `summary` | string         | yes      | One line of human-readable text: the message gist, or the question a blocked session is asking. |
| `socket`  | string         | yes      | The session's local socket path (its stable identity when names collide). |
| `tokens`  | number         | no       | Tokens spent by the event (a message's size) or, on `session_seen`, the session's running total. |

The live watcher adds three bookkeeping fields to every line: `ts` is written
as **epoch milliseconds** (the transcript's own timestamp when the event came
from one, so a backfilled message keeps its real time), `observedAt` is when
the watcher wrote the line, and `seq` is a per-run counter the page uses to
drop a reconnect's duplicate replay. A `needs_input` also carries `source`
(`registry` or `heuristic`), a `session_seen` carries `born` (epoch ms, so a
reader can tell a pre-existing session from a birth), `lastActivity` (epoch ms
of the session's last transcript growth: a session found at start-up carries
when it last wrote, not when it was found) and `status`. `status` (on
`session_seen` and in `/api/state` `sessions`) is a closed set, never absent
for a subagent:

| `kind`        | `status` values                     | Meaning |
| ------------- | ----------------------------------- | ------- |
| `subagent`    | `busy` \| `idle` \| `parked`        | `parked`: no transcript write for 30 min (counted under the cloud's "+N", never drawn bright; its next write brings it back). `idle`: it reported `teammate_idle`, or has not written for 120 s. `busy`: it wrote within 120 s (it counts toward its cloud's glow). |
| anything else | the registry's raw string: `busy` \| `shell` \| `idle` \| `waiting` | Passed through unchanged; an interactive session never parks on silence. |

## Event types

- **`message`** — `from` sent something to `to`. Rendered as a light ray
  from sender to recipient; width follows `tokens`, colour follows `repo`.
- **`session_seen`** — a session exists / is still alive. First sighting
  creates the node; later sightings refresh its last-active time and token
  total. A session with no `session_seen` for a while dims; one that never
  returns fades out. Two further fields describe how it came to be:
  - `kind`: `interactive` (a Claude Code session Sam started), `subagent`
    (spawned by another session's Agent tool call) or `remote` (a cloud or
    Remote Control session attached to this machine).
  - `parent`: for a `subagent`, the name of the session that spawned it.

  An **in-process teammate** (a subagent whose meta has `taskKind:
  in_process_teammate` and a `teamName`) is alive while it is listed in
  `~/.claude/teams/<teamName>/config.json` `members` and its parent session
  is alive, however long it is silent: membership matches `ListAgents`, and
  `TaskStop` removes a teammate from `members`. Leaving the team, or the
  parent ending, gives `session_gone` with `exited`. An unreadable team
  config reads as not a member. The page parks a subagent with no write for
  30 min (counted under its cloud's "+N" and in the HUD's "idle teammates"
  row, never drawn as a bright star) until its next write.

  ```json
  {"ts": "…", "type": "session_seen", "from": "build-4121", "repo": "Orbit",
   "kind": "subagent", "parent": "Zeus", "summary": "spawned by Zeus",
   "socket": "/tmp/cc-socks/build-4121.sock", "tokens": 0}
  ```

  The first `session_seen` of a top-level session is rendered as a
  **birth**: a protostar that contracts, ignites and settles. A subagent's
  first sighting is an **ejection** from its parent star, with a short
  umbilical ray that fades; subagents then orbit their parent.
- **`session_gone`** — the session ended. `reason` says how:
  - `exited`: it ended normally (the subagent's Agent call completed, or
    the interactive session quit).
  - `killed`: it was stopped from outside (TaskStop on a subagent, a killed
    process).
  - `idle-timeout`: the watcher gave up on a session that had been silent
    past its idle limit.
  - `lost`: the socket vanished with no exit recorded.

  ```json
  {"ts": "…", "type": "session_gone", "from": "build-4121", "repo": "Orbit",
   "reason": "killed", "summary": "TaskStop by Zeus", "socket": "/tmp/cc-socks/build-4121.sock"}
  ```

  Rendered as a **death**: `exited` / `idle-timeout` cool to an ember that
  fades over ~6 s; `killed` is a supernova (flash, one shock ring, a burst of
  sparks, a brief "✕ killed" tag); `lost` flickers and winks out.

  Sources: a subagent's lifetime comes from the Agent tool call that spawned
  it and that call's completion or TaskStop in the **parent's** transcript;
  an interactive session's from its socket appearing and disappearing in
  `/tmp/cc-socks`.
- **`needs_input`** — the session is **blocked on Sam**: a permission prompt
  or a question. `summary` is the prompt text. This must be the loudest thing
  on screen (halo, beacon, alert dock, optional chime).
- **`input_cleared`** — the block was answered. The alert for that session
  is withdrawn.

### Fleet events (ported from ci-cd-monitor)

Two further event types carry the self-hosted runners and the local test
box. They have no `from`/`to` session; the watcher emits them from its own
collectors (see the README's **Runners & Box** section).

```json
{"ts": "…", "type": "runner", "name": "orb-1", "state": "busy",
 "job": "ci / unit #412", "repo": "Orbit", "etaMs": 84000, "from": "build-3079"}
{"ts": "…", "type": "box",
 "lanes": [
   {"lane": 1, "held": true, "holder": "Paul", "purpose": "full gate", "takenAt": "2026-10-26T14:01:02.000Z",
    "via": "owner", "activity": [{"pid": 40021, "tool": "vitest", "detail": "integration", "etime": "02:14"}],
    "stale": "ok"},
   {"lane": 2, "held": false}],
 "lock": {"holder": "Paul", "takenAt": "2026-10-26T14:01:02.000Z", "via": "owner", "purpose": "full gate"},
 "vitest": [{"pid": 40021, "etime": "02:14", "worktree": "cal-3079"}],
 "containers": ["build3079-push-pg"]}
```

- **`runner`** — one self-hosted runner's state. `name` is the runner,
  `state` is `idle` or `busy`, `job` the workflow job it is running, `repo`
  the fleet repo it serves, `etaMs` the remaining time estimated from
  `history.json` (median of past durations for that fleet + job). `from`
  is optional: the session whose push started the job, when the watcher
  can attribute it (the orchestrator's log names pushers); it is what
  lets the UI draw a ray from the session to its runner.
- **`surface`** — a session took or released control of a *surface*:
  anything it drives from outside its own process. A browser tab, an iOS
  simulator, an Xcode build, an Android emulator, a desktop app.

  ```json
  {"ts": "…", "type": "surface", "session": "Teapot", "state": "holding",
   "surface": {"kind": "ios-simulator", "name": "iPhone 17 Pro",
               "detail": "com.teapot.app", "host": "iOS 26.1",
               "id": "3F2A9C1E-5B7D-4E2A-9F10-6C1D2B3A4E5F"}}
  ```

  `session` is the node. `state` is `holding` or `released`. `surface.kind`
  is one of `chrome-extension` (Claude in Chrome, the owner's own logged-in
  Chrome), `playwright`, `devtools` (the chrome-devtools MCP),
  `ios-simulator`, `xcode-build`, `android-emulator`, `desktop-app`.
  `name` is the profile / device / app; `detail` the tab title, build
  scheme or bundle id; `host` the url host or the device OS version; `id`
  the tab id, simulator UDID or emulator serial. The last three are
  optional and follow the latest observation. A `released` event carries
  only `kind` and `name`. Profile `Sam` on `chrome-extension` is the
  **shared** Chrome and is single-occupancy: two sessions `holding` it at
  once is a conflict the UI must raise. Any other surface may have several
  holders (two simulators are fine).

  Transcript sources, by kind:
  - browser kinds: `mcp__claude-in-chrome__*` (`tabs_context` /
    `select_browser` give the profile, `navigate` / `computer` give tab
    id, url and title); the Playwright and chrome-devtools MCP calls
    likewise.
  - `ios-simulator`: Bash calls matching `xcrun simctl (boot|install|launch|io)`,
    `open -a Simulator`, `flutter run -d`, `fastlane`.
  - `xcode-build`: `xcodebuild`, `xcrun xcodebuild`, `swift build`.
  - `android-emulator`: `emulator -avd`, `adb (install|shell am start)`.
  - `desktop-app`: computer-use tools (`mcp__computer-use__*`,
    `mcp__remote-devices__computer_*`); `name` is the app.

  **Previous name:** this event was called `browser` for one release, with
  the shape `{"type":"browser","session","state","browser":{kind,profile,tabId?,url?,title?}}`.
  Readers accept both for one release and map `profile → name`,
  `title → detail`, `url → host` (the url host), `tabId → id`.
- **`box`** — the local test box, which has **any number of lanes**. `laneCount` is how many: the orchestrator's
  sidecar `owner.json` field `lane_count`, re-read every tick, else the highest
  lane file present (at least two). It can go up or down between events;
  `laneCountChanged` (`{from, to, at}`) is the last change, when there was one.
  The directory `/private/tmp/claude-501/vitest.lock` exists permanently;
  lane 1 is the file `owner` in it and lane N is `owner-N`. A lane is free
  when its file is missing, empty or whitespace, and held when it holds
  text: one line, `Name: purpose` (the holder is the part before the first
  colon), or a bare name, or JSON `{name, pid, purpose?}`.
  `lanes` always has one entry per lane, in lane order: `{lane, held: false}`
  for a free lane, otherwise `{lane, held: true, holder, purpose?, takenAt,
  via, ownerPid?, activity, stale, holderNote?}`. `holder` is the claim in
  that lane's file (`via: "owner"`), or `null` with `via: null` when the text
  names nobody readable (or the lane path is a directory or a symlink, which
  is never opened): never a guess. A claimed name is given the registered
  session's own spelling (`zeus` → `Zeus`). `takenAt` is that lane file's
  mtime. `purpose` is present only when it is at most 80 characters of plain
  words, not a path or a command line, and unchanged by the redactor. A
  holder of both lanes has its runs on its first lane only. `stale` is `bad`
  at once when the claiming session is no longer running. `activity` and `stale` are
  that lane's own (see below).
  The top-level `lock` (`null` or `{holder, takenAt, via, purpose?}`),
  `activity`, `stale` and `holderNote` are the one-lock fields from before
  the lanes: they describe the **first held lane**, so a reader that knows
  only them still shows a held box as held. A reader that finds no `lanes`
  (an event written before 2026-11-16) treats `lock` as one unnumbered lane.
  `vitest` lists every `node … vitest`
  process with its elapsed time, the worktree it runs in and the kind of run
  (`unit` | `integration` | `e2e`). `containers` lists the throwaway Postgres
  containers that mark an in-progress pre-push hook. `next` is the queue read
  from the orchestrator log (one session name per entry; parentheticals such
  as `(corpus → 3087 evals)` are dropped before splitting); it is one queue
  for both lanes and never lists a session that holds a lane; `holderElect`
  (the session the log last granted a lane) is present only while a lane is
  free and that session holds none. `activity` lists
  what a lane's holder is running, one entry per run (`{pid, tool, detail, etime}`;
  an eval runner's repeat passes are one entry, MCP tool servers are not runs,
  and `detail` is a runner file name only when it is safe to show, else
  empty). `stale` is `ok`, `warn` (no activity for 3 min, never within 5 min of the
  take) or `bad` (15 min).
  Activity is a holder process running (in its tree, or started in the background
  and carrying its `CLAUDE_PID`), a file changed or a commit landed in
  one of the holder's worktrees (mtimes only; `lastRun.tool` then says
  `editing` or `git commit`), a queued or running GitHub run for the commit
  a CI purpose names (`dev CI for 3837a3147 on the local runners`;
  `lastRun.tool` then says `CI on the local runners`; a lane taken by
  `GitHub Actions run <id>` itself counts while that run is queued or running
  or a `Runner.Worker` runs on this Mac), or the lane's
  `waitingOn`; a lane in env prep or waiting on purpose is never stale.
- **`alert`** — something the orchestrator should act on (`src/watcher/alerts.mjs`), one
  per episode: `kind` is `stale`, `overrun`, `released`, `free-wait`,
  `no-runner`, `disagree`, `push-failed` or `check-red`, with `lane`, `holder`, `repo`, durations in ms, `key` (the
  episode) and `text`; `reminder: true` on the one reminder of a stale lane.
  A stale lane held by a `GitHub Actions run <id>` line (the orchestrator's hand-written
  note of runner load) reads "stale, <orchestrator> to clear", not "HELD by".
  `push-failed` (a push that ended without landing, with no good one of the same
  commit to the same place within 3 min; a retry still going is waited for)
  and `check-red` (a check that went red on a commit pushed to `dev` or `main`
  of a served repo; never one of a cancelled or replaced run) are sent once
  per commit and carry `repo`, `branch`, a 9-character `sha`, and `session` or
  `check`. Also appended to `data/alerts.jsonl`. Never a purpose, a path or a command.
- **`fleet_health`** — runner fleet health per fleet, whenever it changes:
  `fleets` maps a repo fleet's repo, or an org pool's fleet name, to `{fleet,
  online, expected, stale, docker, busy, queued, running, noRunner, down}`. A
  pool's `queued` and `running` add up every repo it serves. The fleets in
  `runnerFleets` are listed, plus any fleet whose labelled runner containers
  are running though the settings do not name it: that one carries `detected:
  true` and is counted from Docker alone. A retired fleet is removed from the
  settings and its containers stopped; its leftover state is never read. An `onDemand` fleet carries `onDemand:
  true`: fewer slots online than expected is normal for it, and it is `down`
  only when runs have waited 5 min with no runner online. `online` / `expected` count slots, not
  registrations: a restarted container registers again under a new suffix while
  GitHub keeps listing the dead one offline for up to a day, and those extra
  registrations are `stale`, never red. `expected` is the fleet's `slots`
  setting, else the slots GitHub has seen. `down` is red: runs queued with no
  runner, or fewer slots online than expected. Events from before `down`
  existed counted every registration; the board reads those against the
  running containers instead.
- **`push`** — a `git push` seen in the process table: `phase` is `start`,
  `step` (a gate stage under it, `step` names the tool) or `end` (`outcome`
  `docked` when the branch it was sent to now has the sha, `turned back` when
  it does not, `unknown` when there is no telling: a tag, a bare URL, or a push
  that ended while the server was down). `dock`, `branch` and `sha` are the
  push's own destination and commit, whatever is checked out where it runs. A
  push still going over a restart keeps its `startedAt`. Each
  carries `pushPid`, `session`, `repo`, `dock`, `branch`, a 9-character
  `sha`, `startedAt`, `approach` (1 + earlier turn-backs) and `steps`.
- **`env`** — one environment lane of one app changed. Lanes are `local`
  (the dev servers on localhost), `staging` and `prod`; apps and the hosts
  that belong to each lane come from `config/envs.json`.

  ```json
  {"ts": "…", "type": "env", "app": "Orbit", "env": "local", "port": 3000,
   "state": "in-use", "holder": "Mike", "via": "dev-server", "host": "localhost:3000", "pid": 41230}
  {"ts": "…", "type": "env", "app": "Orbit", "env": "staging",
   "state": "in-use", "holder": "Paul", "via": "browser", "host": "staging.orbit.example"}
  {"ts": "…", "type": "env", "app": "Orbit", "env": "staging", "state": "frozen", "via": "freeze"}
  {"ts": "…", "type": "env", "app": "Orbit", "env": "staging", "state": "held", "holder": "Mike", "via": "lock"}
  ```

  `state` is `free` | `in-use` | `held` | `frozen`; `via` says which source
  changed: `dev-server` (a process listening on `port`, owned by `holder`
  when the process descends from a Claude Code session or that session ran
  the dev-server command; `free` when it stops), `browser` (a session's
  browser surface is on a host of that lane; `free` with `released: true`
  when it leaves), `lock` (the orchestrator log granted or released the
  shared browser / env lock), `freeze` (`DEV FROZEN` / `DEV UNFROZEN` in the
  orchestrator log). A reader keeps the four sources separately per lane and
  merges them for display; events are emitted on change only.
- **`pace`** — pacing: a session, or the whole fleet (`"*"`), is throttled by
  the orchestrator or parked until a usage window resets.

  ```json
  {"ts": "…", "type": "pace", "session": "*", "state": "throttled",
   "reason": "builders to half pace", "until": "2026-10-27T02:50:00.000Z"}
  {"ts": "…", "type": "pace", "session": "Mike", "state": "hold", "reason": "Mike: hold until reset"}
  ```

  `state` is `throttled` (the orchestrator's decision: still working, at reduced pace),
  `hold` or `stopped` (parked by the quota until `until`), or `normal`
  (recovery). Sources: the orchestrator log's `usage pacing: … action:
  down|up|hold|stop` lines (`down` → throttled until the session-window reset
  named in the line; `stop` / `HARD STOP` / `stop threshold` → stopped until
  the weekly reset; `up` / `hold` → normal), per-session `throttle <name>` and
  `<name>: hold` lines. A usage percentage alone never paces the fleet
  (usage alone never throttles); the usage daemon's reading only feeds the
  HUD quota meter. Emitted on change per scope; a scope that was
  never anything but normal is never announced.
- **`ci`** — the CI line of one repo, counted from GitHub's queued and
  in-progress runs: `{"type":"ci","repo":"Orbit","queued":1,"running":2}`.
  Emitted on change. Readers that predate it skip it (unknown `type`).

## Rules

- Lines are appended, never rewritten. Readers tail from any offset and
  tolerate a partial trailing line.
- Names are display identity; `socket` is the stable identity. Two sessions
  with the same name and different sockets are two nodes.
- Unknown fields are ignored; unknown `type` values are logged and skipped.
- A reader that restarts rebuilds state by replaying the log, so every state
  change is an event (there is no snapshot).

## Known gaps

- **A newborn interactive session's `status` can be absent for its first
  seconds** (seen 2026-10-27 11:06Z): between the registry file appearing and
  its first status write, the registry carries no `status`, so `session_seen`
  and `/api/state` pass `undefined` through and the closed set above does not
  hold for that window. Planned fix (not landed): coalesce a missing registry
  status to `starting` (or `idle`), planned with the orchestrator first.
