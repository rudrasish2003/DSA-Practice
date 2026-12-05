// claude-hook/index.ts
import { createHash as createHash3 } from "node:crypto";
import { appendFileSync, existsSync as existsSync2, mkdirSync, readFileSync as readFileSync2, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// src/db/schema.ts
var MIGRATIONS = [
  {
    version: 1,
    name: "initial",
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        root_path     TEXT NOT NULL UNIQUE,
        name          TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id           INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        opencode_session_id  TEXT NOT NULL,
        agent                TEXT,
        status               TEXT NOT NULL DEFAULT 'active',
        created_at           INTEGER NOT NULL,
        updated_at           INTEGER NOT NULL,
        UNIQUE(project_id, opencode_session_id)
      );

      CREATE TABLE IF NOT EXISTS plans (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id           INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        session_id           INTEGER REFERENCES sessions(id) ON DELETE SET NULL,
        opencode_session_id  TEXT,
        opencode_message_id  TEXT,
        version              INTEGER NOT NULL,
        plan_hash            TEXT NOT NULL,
        title                TEXT,
        content              TEXT NOT NULL,
        status               TEXT NOT NULL DEFAULT 'draft',
        previous_plan_id     INTEGER REFERENCES plans(id) ON DELETE SET NULL,
        created_at           INTEGER NOT NULL,
        updated_at           INTEGER NOT NULL,
        completed_at         INTEGER
      );

      -- Idempotent ingest: one live draft per (project, session).
      CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_draft
        ON plans(project_id, opencode_session_id)
        WHERE status = 'draft' AND opencode_session_id IS NOT NULL;

      -- Completed versions: unique hash per project (duplicate events = no-op).
      CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_hash
        ON plans(project_id, plan_hash)
        WHERE status != 'draft';

      CREATE INDEX IF NOT EXISTS idx_plans_project_version
        ON plans(project_id, version DESC);

      CREATE TABLE IF NOT EXISTS plan_sections (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id    INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        idx        INTEGER NOT NULL,
        heading    TEXT,
        content    TEXT NOT NULL DEFAULT '',
        UNIQUE(plan_id, idx)
      );

      CREATE TABLE IF NOT EXISTS file_impacts (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id     INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        path        TEXT NOT NULL,
        action      TEXT NOT NULL,
        percent     REAL,
        confidence  TEXT NOT NULL,
        basis       TEXT NOT NULL DEFAULT '',
        exists_flag INTEGER NOT NULL DEFAULT 1,
        line_count  INTEGER,
        UNIQUE(plan_id, path)
      );

      -- Append-only. "Current" decision = latest row per (plan_hash, proposal_key, developer_id).
      CREATE TABLE IF NOT EXISTS developer_consents (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id       INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        plan_hash     TEXT NOT NULL,
        proposal_key  TEXT,
        section_id    INTEGER REFERENCES plan_sections(id) ON DELETE SET NULL,
        developer_id  TEXT NOT NULL,
        decision      TEXT NOT NULL,
        understood    INTEGER NOT NULL DEFAULT 0,
        ownership     INTEGER NOT NULL DEFAULT 0,
        notes         TEXT,
        created_at    INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_consents_lookup
        ON developer_consents(plan_hash, proposal_key, created_at DESC);

      CREATE TABLE IF NOT EXISTS build_authorizations (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        plan_id            INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        project_id         INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        plan_hash          TEXT NOT NULL,
        opencode_session_id TEXT,
        developer_id       TEXT NOT NULL,
        status             TEXT NOT NULL DEFAULT 'active',
        authorized_at      INTEGER NOT NULL,
        revoked_at         INTEGER,
        confirmation_text  TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_authz_active
        ON build_authorizations(project_id, status, plan_hash);

      CREATE TABLE IF NOT EXISTS execution_history (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id           INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        plan_id              INTEGER REFERENCES plans(id) ON DELETE SET NULL,
        opencode_session_id  TEXT,
        tool                 TEXT NOT NULL,
        call_id              TEXT,
        verdict              TEXT NOT NULL,
        reason               TEXT,
        created_at           INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_exec_project_time
        ON execution_history(project_id, created_at DESC);

      -- Plugin heartbeat + event cursor for reconnection/recovery.
      CREATE TABLE IF NOT EXISTS integration_status (
        id                 INTEGER PRIMARY KEY CHECK (id = 1),
        plugin_version     TEXT,
        last_heartbeat_at  INTEGER,
        last_event_at      INTEGER,
        updated_at         INTEGER NOT NULL
      );

      INSERT OR IGNORE INTO integration_status (id, updated_at) VALUES (1, 0);
    `
  },
  {
    version: 2,
    name: "plan_source",
    sql: `
      -- Which integration produced the plan row: 'opencode' (default for
      -- pre-existing rows) or 'claude' (Claude Code hooks).
      ALTER TABLE plans ADD COLUMN source TEXT NOT NULL DEFAULT 'opencode';
    `
  },
  {
    version: 3,
    name: "one_consent_per_plan",
    sql: `
      -- Exactly one consent record per plan id.
      -- Older releases inserted a fresh row on every authorize click, so
      -- collapse those to the most recent one before enforcing uniqueness.
      DELETE FROM build_authorizations
      WHERE id NOT IN (SELECT MAX(id) FROM build_authorizations GROUP BY plan_id);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_authz_one_per_plan
        ON build_authorizations(plan_id);

      -- Consent is revocable: the row is never deleted, only flipped between
      -- 'active' and 'revoked', so one row carries the whole audit trail.
      -- resume_sent_at marks when the plugin handed control back to the
      -- OpenCode session (NULL = still owed).
      ALTER TABLE build_authorizations ADD COLUMN resume_sent_at INTEGER;

      CREATE INDEX IF NOT EXISTS idx_authz_plan_status
        ON build_authorizations(plan_id, status);
    `
  },
  {
    version: 4,
    name: "build_mode",
    sql: `
      -- Live Build Mode: one build per approved plan. Consent is already
      -- bound to plan_id, so a build always belongs to that exact plan hash.
      CREATE TABLE IF NOT EXISTS build_sessions (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id         INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        plan_id            INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        plan_version       INTEGER NOT NULL,
        plan_hash          TEXT NOT NULL,
        agent_type         TEXT NOT NULL,
        developer_id       TEXT,
        status             TEXT NOT NULL DEFAULT 'starting',
        started_at         INTEGER NOT NULL,
        completed_at       INTEGER,
        updated_at         INTEGER NOT NULL
      );

      -- At most one build may be live for a plan at a time.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_build_live
        ON build_sessions(plan_id)
        WHERE status IN ('starting', 'in_progress', 'paused');

      CREATE INDEX IF NOT EXISTS idx_build_project_started
        ON build_sessions(project_id, started_at DESC);

      -- Append-only event log. event_id is derived from the occurrence, so a
      -- replay after an extension or agent restart is a no-op rather than a
      -- duplicated event (spec \xA79, \xA713.5).
      CREATE TABLE IF NOT EXISTS build_events (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id           TEXT NOT NULL UNIQUE,
        project_id         INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        build_session_id   INTEGER NOT NULL REFERENCES build_sessions(id) ON DELETE CASCADE,
        plan_id            INTEGER NOT NULL,
        plan_version       INTEGER NOT NULL,
        plan_hash          TEXT NOT NULL,
        agent_type         TEXT NOT NULL,
        event_type         TEXT NOT NULL,
        timestamp          INTEGER NOT NULL,
        correlation_id     TEXT,
        task_key           TEXT,
        tool_name          TEXT,
        file_path          TEXT,
        operation          TEXT,
        status             TEXT,
        metadata           TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_build_events_session_time
        ON build_events(build_session_id, timestamp, id);

      -- One row per file per build: repeated edits bump attempt_count rather
      -- than adding a second row, so the same change is never counted twice
      -- (spec \xA74). status='attempted' until the filesystem verifies it.
      CREATE TABLE IF NOT EXISTS build_file_changes (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        build_session_id   INTEGER NOT NULL REFERENCES build_sessions(id) ON DELETE CASCADE,
        project_id         INTEGER NOT NULL,
        file_path          TEXT NOT NULL,
        operation          TEXT NOT NULL,
        tool_name          TEXT,
        task_key           TEXT,
        proposal_path      TEXT,
        scope_status       TEXT NOT NULL DEFAULT 'uncertain',
        status             TEXT NOT NULL DEFAULT 'attempted',
        before_hash        TEXT,
        after_hash         TEXT,
        diff_ref           TEXT,
        first_seen_at      INTEGER NOT NULL,
        last_seen_at       INTEGER NOT NULL,
        attempt_count      INTEGER NOT NULL DEFAULT 1,
        UNIQUE(build_session_id, file_path)
      );

      CREATE INDEX IF NOT EXISTS idx_build_changes_session
        ON build_file_changes(build_session_id, last_seen_at DESC);
    `
  },
  {
    version: 5,
    name: "build_stop_request",
    sql: `
      -- The extension has no channel into the OpenCode server, exactly like
      -- consent hand-back: the UI writes a stop request here and the plugin
      -- (which does run inside the server) polls it and interrupts the
      -- owning session. Cleared once delivered so a stop is never replayed.
      ALTER TABLE build_sessions ADD COLUMN stop_requested_at INTEGER;
    `
  },
  {
    version: 6,
    name: "central_outbox",
    sql: `
      -- Offline-first queue for the central consent service (spec \xA7"offline
      -- queue": unique event id -> sync -> mark synced only on server
      -- confirmation -> exponential backoff).
      --
      -- Deliberately a table in the *shared* database rather than memory:
      -- the OpenCode plugin and the Claude hooks run in separate processes,
      -- and this is the one channel all of them plus the extension can use.
      -- Rows survive a crash, a restart and an hours-long network outage.
      CREATE TABLE IF NOT EXISTS central_outbox (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        -- Client idempotency key. UNIQUE, so re-enqueueing the same logical
        -- event (a retried consent, a replayed capture) is a no-op.
        event_id        TEXT NOT NULL UNIQUE,
        -- Coarse grouping for filtering/debugging: application.ensure,
        -- project.ensure, plan.capture, consent.record, build.*.
        kind            TEXT NOT NULL,
        -- JSON descriptor, not the final payload: the payload needs central
        -- ids that may not exist yet while offline. It is resolved at send
        -- time against central_bindings.
        descriptor      TEXT NOT NULL,
        created_at      INTEGER NOT NULL,
        attempts        INTEGER NOT NULL DEFAULT 0,
        -- pending -> synced | dead. 'dead' = permanently unsent, kept for
        -- inspection so a failure is never silently dropped.
        status          TEXT NOT NULL DEFAULT 'pending',
        -- Earliest time this row may be attempted (drives backoff).
        next_attempt_at INTEGER NOT NULL,
        last_attempt_at INTEGER,
        last_error      TEXT,
        synced_at       INTEGER
      );

      -- Ordering matters: a consent must not overtake the plan it refers to.
      -- Due rows are always read by (status, next_attempt_at, id).
      CREATE INDEX IF NOT EXISTS idx_central_outbox_due
        ON central_outbox(status, next_attempt_at, id);

      CREATE INDEX IF NOT EXISTS idx_central_outbox_kind
        ON central_outbox(kind, status);

      -- Local row -> central ObjectId. Written only when the server confirms
      -- a registration, which is what lets a plan captured offline resolve
      -- its application and project once connectivity returns.
      CREATE TABLE IF NOT EXISTS central_bindings (
        entity    TEXT NOT NULL,
        local_id  TEXT NOT NULL,
        remote_id TEXT NOT NULL,
        bound_at  INTEGER NOT NULL,
        PRIMARY KEY (entity, local_id)
      );
    `
  }
];
var LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// src/shared/gate.ts
var MUTATING_TOOLS = /* @__PURE__ */ new Set([
  "bash",
  "edit",
  "write",
  "apply_patch",
  "invalid",
  "multiedit",
  "patch",
  "notebookedit",
  "create_file",
  "delete_file"
]);
var READ_ONLY_TOOLS = /* @__PURE__ */ new Set([
  "read",
  "glob",
  "grep",
  "question",
  "task",
  "webfetch",
  "todowrite",
  "websearch",
  "skill",
  // read-only names kept from earlier versions / other providers
  "ls",
  "todoread",
  "lsp",
  "search",
  "list"
]);
function isPlanFileWrite(tool, filePath) {
  if (!filePath || !MUTATING_TOOLS.has(tool) || tool === "bash") return false;
  const norm = filePath.replace(/\\/g, "/");
  return /(^|\/)\.opencode\/plans\//.test(norm);
}
function evaluateGate(input) {
  const { tool, filePath, latestPlan, authorization } = input;
  if (READ_ONLY_TOOLS.has(tool)) {
    return {
      verdict: "allow",
      reason: "read_only_tool",
      message: "Read-only tool \u2014 allowed.",
      armed: latestPlan !== null
    };
  }
  if (isPlanFileWrite(tool, filePath)) {
    return {
      verdict: "allow",
      reason: "plan_file_write",
      message: "Write under .opencode/plans/ \u2014 allowed for plan refinement.",
      armed: latestPlan !== null
    };
  }
  if (!latestPlan) {
    return {
      verdict: "allow",
      reason: "no_plan",
      message: "No completed plan \u2014 gate disarmed.",
      armed: false
    };
  }
  if (latestPlan.status !== "approved" && latestPlan.status !== "ready") {
    return {
      verdict: "deny",
      reason: "plan_not_ready",
      message: `Plan #${latestPlan.planId} (v${latestPlan.version}) is '${latestPlan.status}' \u2014 implementation stays gated until you give consent for it in PlanViewer.`,
      armed: true
    };
  }
  if (!authorization || authorization.status !== "active") {
    return {
      verdict: "deny",
      reason: "plan_exists_unauthorized",
      message: `Plan #${latestPlan.planId} (v${latestPlan.version}) has no consent recorded. Open PlanViewer, read the impact summary, then give consent for this exact plan version.`,
      armed: true
    };
  }
  if (authorization.planHash !== latestPlan.planHash) {
    return {
      verdict: "deny",
      reason: "auth_hash_mismatch",
      message: `The recorded consent belongs to a different version of plan #${latestPlan.planId} \u2014 re-give consent in PlanViewer.`,
      armed: true
    };
  }
  return {
    verdict: "allow",
    reason: "authorized",
    message: `Authorized for plan v${latestPlan.version} (${latestPlan.planHash.slice(0, 12)}\u2026).`,
    armed: true
  };
}

// src/build/types.ts
import { createHash } from "node:crypto";
function deriveEventId(parts) {
  const material = parts.map((p) => p === null || p === void 0 ? "" : String(p)).join(" ");
  return createHash("sha256").update(material, "utf8").digest("hex").slice(0, 32);
}
function eventIdFor(buildSessionId, type, discriminator = []) {
  return deriveEventId([buildSessionId, type, ...discriminator]);
}
function makeEvent(base3, discriminator = [], metadata = null) {
  return {
    // Defaults first so `base` can override any of them…
    correlationId: null,
    taskKey: null,
    toolName: null,
    filePath: null,
    operation: null,
    status: null,
    ...base3,
    // …but the caller-supplied metadata must survive `base`'s own null.
    metadata: metadata ?? null,
    eventId: eventIdFor(base3.buildSessionId, base3.type, discriminator)
  };
}

// src/central/outbox.ts
var DEFAULT_BACKOFF = {
  baseDelayMs: 2e3,
  maxDelayMs: 30 * 6e4,
  maxAttempts: 12
};
function backoffDelayMs(attempt, options = DEFAULT_BACKOFF) {
  const n = Math.max(1, attempt);
  const exponent = Math.min(n - 1, 40);
  return Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** exponent);
}
var Outbox = class {
  db;
  now;
  constructor(db, options = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
  }
  /**
   * Adds an event. Returns `inserted: false` when this `eventId` was already
   * queued (or already synced) — the caller's work is still complete, because
   * the event is either recorded or on its way.
   *
   * Re-enqueuing a *synced* event does not resurrect it: that would replay a
   * consent the server already has. Use `reopen` for the rare case of a
   * deliberate re-send.
   */
  enqueue(input) {
    const now = this.now();
    const existing = this.db.queryGet(
      "SELECT * FROM central_outbox WHERE event_id = ?",
      input.eventId
    );
    if (existing) return { inserted: false, row: existing };
    this.db.run(
      `INSERT INTO central_outbox
         (event_id, kind, descriptor, created_at, attempts, status, next_attempt_at)
       VALUES (?, ?, ?, ?, 0, 'pending', ?)`,
      input.eventId,
      input.kind,
      JSON.stringify(input.descriptor),
      now,
      now + Math.max(0, input.delayMs ?? 0)
    );
    const row = this.db.queryGet(
      "SELECT * FROM central_outbox WHERE event_id = ?",
      input.eventId
    );
    if (!row) throw new Error("outbox enqueue did not persist");
    return { inserted: true, row };
  }
  /**
   * Pending rows that are due, oldest first.
   *
   * `id ASC` is the ordering guarantee: a consent queued after its plan can
   * never be attempted first, because a failure stops the flush rather than
   * skipping ahead (see `flushOnce`).
   */
  due(limit) {
    return this.db.queryAll(
      `SELECT * FROM central_outbox
        WHERE status = 'pending' AND next_attempt_at <= ?
        ORDER BY id ASC
        LIMIT ?`,
      this.now(),
      limit
    );
  }
  /** The whole pending tail, including rows not yet due (for diagnostics). */
  peek(limit = 100) {
    return this.db.queryAll(
      `SELECT * FROM central_outbox
        WHERE status = 'pending'
        ORDER BY id ASC
        LIMIT ?`,
      limit
    );
  }
  markSynced(eventId) {
    const now = this.now();
    const result = this.db.run(
      `UPDATE central_outbox
          SET status = 'synced', synced_at = ?, attempts = attempts + 1,
              last_attempt_at = ?, last_error = NULL
        WHERE event_id = ? AND status = 'pending'`,
      now,
      now,
      eventId
    );
    return result.changes === 1;
  }
  /**
   * Records a failed attempt and schedules the next one.
   * Returns the rescheduled row, or `null` when the event is no longer
   * pending (already confirmed, or already dead).
   */
  markFailed(eventId, error, options = DEFAULT_BACKOFF, explicitDelayMs) {
    const now = this.now();
    const current = this.db.queryGet(
      "SELECT * FROM central_outbox WHERE event_id = ?",
      eventId
    );
    if (!current || current.status !== "pending") return null;
    const attempts = current.attempts + 1;
    const dead = attempts >= options.maxAttempts;
    const delay = explicitDelayMs ?? backoffDelayMs(attempts, options);
    this.db.run(
      `UPDATE central_outbox
          SET attempts = ?, next_attempt_at = ?, last_attempt_at = ?,
              last_error = ?, status = ?
        WHERE event_id = ?`,
      attempts,
      now + delay,
      now,
      error.slice(0, 1e3),
      dead ? "dead" : "pending",
      eventId
    );
    return this.db.queryGet(
      "SELECT * FROM central_outbox WHERE event_id = ?",
      eventId
    ) ?? null;
  }
  /**
   * Dead-letters an event that can never succeed as sent (a 400 on the exact
   * bytes we will always send, a 409 against state the server refuses).
   *
   * It stays queryable: an operator needs to see *what* was dropped, not just
   * that something was.
   */
  markDead(eventId, error) {
    const now = this.now();
    this.db.run(
      `UPDATE central_outbox
          SET status = 'dead', last_error = ?, last_attempt_at = ?
        WHERE event_id = ? AND status = 'pending'`,
      error.slice(0, 1e3),
      now,
      eventId
    );
  }
  stats() {
    const counts = this.db.queryGet(
      `SELECT
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'synced'  THEN 1 ELSE 0 END) AS synced,
           SUM(CASE WHEN status = 'dead'    THEN 1 ELSE 0 END) AS dead
         FROM central_outbox`
    ) ?? { pending: 0, synced: 0, dead: 0 };
    const next = this.db.queryGet(
      `SELECT MIN(next_attempt_at) AS n
         FROM central_outbox
        WHERE status = 'pending'`
    );
    return {
      pending: counts.pending ?? 0,
      synced: counts.synced ?? 0,
      dead: counts.dead ?? 0,
      nextAttemptAt: next?.n ?? null
    };
  }
  /** Dead rows, for the diagnostics view. */
  deadLetter(limit = 50) {
    return this.db.queryAll(
      `SELECT * FROM central_outbox WHERE status = 'dead' ORDER BY id DESC LIMIT ?`,
      limit
    );
  }
  /** Drops synced rows older than `olderThanMs` so the table cannot grow forever. */
  pruneSynced(olderThanMs) {
    const cutoff = this.now() - olderThanMs;
    return this.db.run(
      "DELETE FROM central_outbox WHERE status = 'synced' AND synced_at < ?",
      cutoff
    ).changes;
  }
};

// src/central/sql.ts
function executorFrom(db) {
  return {
    queryAll(sql, ...params) {
      return db.prepare(sql).all(...params);
    },
    queryGet(sql, ...params) {
      return db.prepare(sql).get(...params);
    },
    run(sql, ...params) {
      const result = db.prepare(sql).run(...params);
      return {
        changes: Number(result.changes),
        lastInsertRowid: Number(result.lastInsertRowid)
      };
    }
  };
}

// src/central/identity.ts
function externalPlanId(projectId, planId) {
  return `pv-${projectId}-${planId}`;
}
function toCentralAgentType(source) {
  return source === "claude" || source === "claude-code" ? "claude-code" : "opencode";
}

// src/central/events.ts
var BUILD_START = "build.start";
var BUILD_UPDATE = "build.update";
var BUILD_FILES = "build.file_changes";
function enqueueBuildStart(outbox, input) {
  const eventId = `build:${input.localBuildId}`;
  const result = outbox.enqueue({
    eventId,
    kind: BUILD_START,
    descriptor: { kind: BUILD_START, ...input }
  });
  return { inserted: result.inserted, eventId };
}
function enqueueBuildUpdate(outbox, input) {
  const { at, ...update } = input;
  const eventId = `build-status:${input.localBuildId}:${update.status ?? "update"}:${at}`;
  const result = outbox.enqueue({
    eventId,
    kind: BUILD_UPDATE,
    descriptor: { kind: BUILD_UPDATE, ...update }
  });
  return { inserted: result.inserted, eventId };
}
function enqueueBuildFileChange(outbox, input) {
  const eventId = `file:${input.localBuildId}:${input.filePath}:${input.verificationStatus}`;
  const result = outbox.enqueue({
    eventId,
    kind: BUILD_FILES,
    descriptor: {
      kind: BUILD_FILES,
      localBuildId: input.localBuildId,
      changes: [
        {
          filePath: input.filePath,
          changeType: input.changeType,
          verificationStatus: input.verificationStatus,
          detectedAt: input.detectedAt
        }
      ]
    }
  });
  return { inserted: result.inserted, eventId };
}

// src/build/buildStore.ts
function toCentralChangeType(operation) {
  return operation === "rename" ? "modify" : operation;
}
function activePlan(db, projectId) {
  const plan = db.prepare(
    `SELECT id, version, plan_hash, content FROM plans
       WHERE project_id = ? AND status != 'draft'
       ORDER BY version DESC LIMIT 1`
  ).get(projectId);
  if (!plan) return null;
  const consent = db.prepare(
    `SELECT id FROM build_authorizations
       WHERE plan_id = ? AND plan_hash = ? AND status = 'active'`
  ).get(plan.id, plan.plan_hash);
  return consent ? plan : null;
}
function createBuildStore(db, projectId, agentType, log) {
  const byPlan = /* @__PURE__ */ new Map();
  let planContent = "";
  const outbox = new Outbox(executorFrom(db));
  const queue = (write) => {
    try {
      write(outbox);
    } catch (err) {
      log(`central enqueue failed (build events keep flowing): ${String(err)}`);
    }
  };
  const scopeFor = (path) => planContent.includes(path) ? "within" : "uncertain";
  const recordFileChange = (ev) => {
    const meta = ev.metadata ?? {};
    const status = ev.status === "verified" ? "verified" : ev.status === "failed" ? "failed" : "attempted";
    try {
      db.prepare(
        `INSERT INTO build_file_changes
           (build_session_id, project_id, file_path, operation, tool_name, task_key,
            proposal_path, scope_status, status, before_hash, after_hash, diff_ref,
            first_seen_at, last_seen_at, attempt_count)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, 1)
         ON CONFLICT(build_session_id, file_path) DO UPDATE SET
           operation  = excluded.operation,
           tool_name  = excluded.tool_name,
           scope_status = CASE WHEN excluded.scope_status = 'within'
                               THEN 'within' ELSE build_file_changes.scope_status END,
           status = CASE
                      WHEN excluded.status = 'verified' THEN 'verified'
                      WHEN excluded.status = 'failed' AND build_file_changes.status != 'verified'
                        THEN 'failed'
                      ELSE build_file_changes.status
                    END,
           before_hash = COALESCE(build_file_changes.before_hash, excluded.before_hash),
           after_hash  = COALESCE(excluded.after_hash, build_file_changes.after_hash),
           last_seen_at = excluded.last_seen_at,
           attempt_count = build_file_changes.attempt_count + 1`
      ).run(
        Number(ev.buildSessionId),
        ev.projectId,
        ev.filePath,
        ev.operation,
        ev.toolName,
        ev.taskKey,
        scopeFor(ev.filePath),
        status,
        meta.hashBefore ?? null,
        meta.hashAfter ?? null,
        ev.timestamp,
        ev.timestamp
      );
      queue(
        (outbox2) => enqueueBuildFileChange(outbox2, {
          localBuildId: Number(ev.buildSessionId),
          filePath: ev.filePath,
          changeType: toCentralChangeType(ev.operation),
          verificationStatus: status === "verified" ? "verified" : "attempted",
          detectedAt: new Date(ev.timestamp).toISOString()
        })
      );
    } catch (err) {
      log(`file change write failed path=${ev.filePath}: ${String(err)}`);
    }
  };
  const appendEvent = (ev) => {
    try {
      db.prepare(
        `INSERT OR IGNORE INTO build_events
           (event_id, project_id, build_session_id, plan_id, plan_version, plan_hash,
            agent_type, event_type, timestamp, correlation_id, task_key, tool_name,
            file_path, operation, status, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        ev.eventId,
        ev.projectId,
        Number(ev.buildSessionId),
        ev.planId,
        ev.planVersion,
        ev.planHash,
        ev.agentType,
        ev.type,
        ev.timestamp,
        ev.correlationId,
        ev.taskKey,
        ev.toolName,
        ev.filePath,
        ev.operation,
        ev.status,
        ev.metadata ? JSON.stringify(ev.metadata) : null
      );
      if (ev.filePath && ev.operation && ev.operation !== "read") recordFileChange(ev);
    } catch (err) {
      log(`build event write failed type=${ev.type}: ${String(err)}`);
    }
  };
  const planContext = () => {
    const plan = activePlan(db, projectId);
    if (!plan) return null;
    planContent = plan.content;
    let bs = byPlan.get(plan.id);
    if (!bs) {
      const existing = db.prepare(
        `SELECT id FROM build_sessions
           WHERE plan_id = ? AND status IN ('starting','in_progress','paused')`
      ).get(plan.id);
      if (existing) {
        bs = String(existing.id);
      } else {
        const now = Date.now();
        const res = db.prepare(
          `INSERT INTO build_sessions
               (project_id, plan_id, plan_version, plan_hash, agent_type,
                developer_id, status, started_at, updated_at)
             VALUES (?, ?, ?, ?, ?, NULL, 'in_progress', ?, ?)`
        ).run(projectId, plan.id, plan.version, plan.plan_hash, agentType, now, now);
        bs = String(res.lastInsertRowid);
        appendEvent(
          makeEvent(
            {
              projectId,
              developerId: null,
              buildSessionId: bs,
              planId: plan.id,
              planVersion: plan.version,
              planHash: plan.plan_hash,
              agentType,
              type: "build.started",
              timestamp: now,
              status: "in_progress"
            },
            [bs, "build.started"],
            { planVersion: plan.version }
          )
        );
      }
      queue(
        (outbox2) => enqueueBuildStart(outbox2, {
          localBuildId: Number(bs),
          clientEventId: `build:${bs}`,
          externalPlanId: externalPlanId(projectId, plan.id),
          agentType: toCentralAgentType(agentType)
        })
      );
      byPlan.set(plan.id, bs);
    }
    return {
      projectId,
      developerId: null,
      buildSessionId: bs,
      planId: plan.id,
      planVersion: plan.version,
      planHash: plan.plan_hash,
      agentType
    };
  };
  const setBuildStatus = (planId, status, type) => {
    const bs = byPlan.get(planId);
    if (!bs) return;
    const now = Date.now();
    const terminal = status === "completed" || status === "failed" || status === "cancelled";
    try {
      db.prepare(
        `UPDATE build_sessions SET status = ?, updated_at = ?,
           completed_at = CASE WHEN ? THEN ? ELSE completed_at END
         WHERE id = ? AND status IN ('starting','in_progress','paused')`
      ).run(status, now, terminal ? 1 : 0, now, Number(bs));
    } catch (err) {
      log(`build status update failed: ${String(err)}`);
    }
    const plan = activePlan(db, projectId);
    appendEvent(
      makeEvent(
        {
          projectId,
          developerId: null,
          buildSessionId: bs,
          planId,
          planVersion: plan?.version ?? 0,
          planHash: plan?.plan_hash ?? "",
          agentType,
          type,
          timestamp: now,
          status
        },
        [bs, type, String(now)]
      )
    );
    queue(
      (outbox2) => enqueueBuildUpdate(outbox2, {
        localBuildId: Number(bs),
        status,
        at: now
      })
    );
  };
  const currentPlanId = () => activePlan(db, projectId)?.id ?? null;
  return { planContext, appendEvent, setBuildStatus, currentPlanId };
}

// src/build/toolFacts.ts
var PATH_KEYS = ["filePath", "path", "file_path"];
function kindOf(tool) {
  switch (tool.toLowerCase()) {
    case "write":
    case "create_file":
      return "write";
    case "edit":
    case "multiedit":
    case "apply_patch":
    case "patch":
    case "notebookedit":
      return "edit";
    case "delete":
    case "delete_file":
      return "delete";
    case "read":
    case "glob":
    case "grep":
    case "list":
    case "ls":
    case "search":
    case "webfetch":
    case "websearch":
      return "read";
    case "bash":
      return "bash";
    default:
      return "other";
  }
}
function isReadOnlyTool(tool) {
  return kindOf(tool) === "read";
}
function actsOnFile(tool) {
  const kind = kindOf(tool);
  return kind === "write" || kind === "edit" || kind === "delete" || kind === "read";
}
function extractPath(args) {
  for (const key of PATH_KEYS) {
    const v = args[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}
function operationForKind(kind, existedBefore) {
  if (kind === "delete") return "delete";
  if (kind === "read") return "read";
  if (kind === "edit") return "modify";
  if (kind === "write") return existedBefore === false ? "create" : "modify";
  return null;
}
var TEST_COMMAND_RE = /\b(npm|pnpm|yarn|bun|node|python3?|pytest|jest|vitest|go|cargo|maven|mvn|gradle|dotnet|rspec|phpunit)\b[\s\S]*\b(test|tests|spec|specs|check)\b/i;
function isTestCommand(command) {
  return TEST_COMMAND_RE.test(command);
}

// src/build/adapters/opencodeAdapter.ts
function base(ctx, type) {
  return {
    projectId: ctx.projectId,
    developerId: ctx.developerId,
    buildSessionId: ctx.buildSessionId,
    planId: ctx.planId,
    planVersion: ctx.planVersion,
    planHash: ctx.planHash,
    agentType: ctx.agentType,
    type,
    correlationId: null,
    taskKey: null,
    toolName: null,
    filePath: null,
    operation: null,
    status: null,
    metadata: null
  };
}
function eventsForPermission(ctx, input) {
  const denied = input.effect === "deny";
  const path = input.resources.find((r) => typeof r === "string" && r.length > 0) ?? null;
  return [
    makeEvent(
      {
        ...base(ctx, denied ? "permission.denied" : "permission.requested"),
        timestamp: input.timestamp,
        filePath: path,
        status: denied ? "denied" : input.effect
      },
      [input.action, String(input.timestamp), String(denied)],
      { action: input.action, resources: input.resources, effect: input.effect }
    )
  ];
}

// src/build/adapters/claudeCodeAdapter.ts
function isPlanTool(tool) {
  return tool === "ExitPlanMode";
}
function base2(ctx, type) {
  return {
    projectId: ctx.projectId,
    developerId: ctx.developerId,
    buildSessionId: ctx.buildSessionId,
    planId: ctx.planId,
    planVersion: ctx.planVersion,
    planHash: ctx.planHash,
    agentType: ctx.agentType,
    type,
    correlationId: null,
    taskKey: null,
    toolName: null,
    filePath: null,
    operation: null,
    status: null,
    metadata: null
  };
}
function correlationOf(obs) {
  return obs.toolUseId ?? `${obs.tool}@${obs.timestamp}`;
}
function commandOf(args) {
  return typeof args.command === "string" ? args.command : null;
}
function eventsForClaudeToolStart(ctx, obs) {
  if (isPlanTool(obs.tool)) return [];
  const out = [];
  const correlation = correlationOf(obs);
  out.push(
    makeEvent(
      {
        ...base2(ctx, "tool.started"),
        timestamp: obs.timestamp,
        correlationId: correlation,
        toolName: obs.tool,
        filePath: extractPath(obs.toolInput),
        status: "attempted"
      },
      [correlation, "tool.started"],
      { sessionID: obs.sessionID, args: obs.toolInput }
    )
  );
  const command = commandOf(obs.toolInput);
  if (kindOf(obs.tool) === "bash" && command) {
    out.push(
      makeEvent(
        {
          ...base2(ctx, "command.started"),
          timestamp: obs.timestamp,
          correlationId: correlation,
          toolName: obs.tool,
          status: "attempted"
        },
        [correlation, "command.started"],
        { command }
      )
    );
    if (isTestCommand(command)) {
      out.push(
        makeEvent(
          {
            ...base2(ctx, "test.started"),
            timestamp: obs.timestamp,
            correlationId: correlation,
            toolName: obs.tool,
            status: "attempted"
          },
          [correlation, "test.started"],
          { command, inferred: true }
        )
      );
    }
  }
  return out;
}
function eventsForClaudeToolEnd(ctx, outcome, fs) {
  if (isPlanTool(outcome.tool)) return [];
  const ok = outcome.status === "completed";
  const correlation = correlationOf(outcome);
  const command = commandOf(outcome.toolInput);
  const out = [];
  out.push(
    makeEvent(
      {
        ...base2(ctx, ok ? "tool.completed" : "tool.failed"),
        timestamp: outcome.timestamp,
        correlationId: correlation,
        toolName: outcome.tool,
        filePath: extractPath(outcome.toolInput),
        status: ok ? "verified" : "failed"
      },
      [correlation, ok ? "tool.completed" : "tool.failed"],
      {
        sessionID: outcome.sessionID,
        ...outcome.errorMessage ? { error: outcome.errorMessage } : {}
      }
    )
  );
  if (kindOf(outcome.tool) === "bash" && command) {
    out.push(
      makeEvent(
        {
          ...base2(ctx, ok ? "command.completed" : "tool.failed"),
          timestamp: outcome.timestamp,
          correlationId: correlation,
          toolName: outcome.tool,
          status: ok ? "verified" : "failed"
        },
        [correlation, ok ? "command.completed" : "command.failed"],
        { command }
      )
    );
    if (isTestCommand(command)) {
      out.push(
        makeEvent(
          {
            ...base2(ctx, ok ? "test.passed" : "test.failed"),
            timestamp: outcome.timestamp,
            correlationId: correlation,
            toolName: outcome.tool,
            status: ok ? "verified" : "failed"
          },
          [correlation, ok ? "test.passed" : "test.failed"],
          { command, inferred: true, grounded: "tool-result" }
        )
      );
    }
  }
  if (isReadOnlyTool(outcome.tool)) {
    const path = extractPath(outcome.toolInput);
    if (path) {
      out.push(
        makeEvent(
          {
            ...base2(ctx, "file.read"),
            timestamp: outcome.timestamp,
            correlationId: correlation,
            toolName: outcome.tool,
            filePath: path,
            operation: "read",
            status: ok ? "verified" : "failed"
          },
          [correlation, "file.read", path],
          { path }
        )
      );
    }
  } else if (fs) {
    const kind = kindOf(outcome.tool);
    const operation = operationForKind(kind, fs.existedBefore);
    if (operation) {
      const type = operation === "create" ? "file.created" : operation === "delete" ? "file.deleted" : operation === "read" ? "file.read" : "file.modified";
      const verified = ok && (operation === "read" || operation === "delete" || fs.hashAfter !== null);
      out.push(
        makeEvent(
          {
            ...base2(ctx, type),
            timestamp: outcome.timestamp,
            correlationId: correlation,
            toolName: outcome.tool,
            filePath: fs.path,
            operation,
            status: ok ? verified ? "verified" : "attempted" : "failed"
          },
          [correlation, "file", fs.path],
          {
            existedBefore: fs.existedBefore,
            existsAfter: fs.existsAfter,
            hashBefore: fs.hashBefore,
            hashAfter: fs.hashAfter
          }
        )
      );
    }
  }
  return out;
}

// src/build/fsProbe.ts
import { existsSync, readFileSync } from "node:fs";
import { createHash as createHash2 } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
function hashFile(abs) {
  try {
    return createHash2("sha256").update(readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}
function probeBefore(root, rawPath) {
  const absPath = isAbsolute(rawPath) ? rawPath : resolve(root, rawPath);
  const existed = existsSync(absPath);
  return {
    relPath: rawPath,
    absPath,
    existed,
    hash: existed ? hashFile(absPath) : null
  };
}
function probeAfter(root, rawPath, before) {
  if (!rawPath) return null;
  const absPath = before?.absPath ?? (isAbsolute(rawPath) ? rawPath : resolve(root, rawPath));
  const existsNow = existsSync(absPath);
  return {
    path: rawPath,
    existedBefore: before?.existed ?? existsNow,
    existsAfter: existsNow,
    hashBefore: before?.hash ?? null,
    hashAfter: existsNow ? hashFile(absPath) : null
  };
}
function changed(state) {
  if (state.existedBefore !== state.existsAfter) return true;
  if (!state.existsAfter && !state.existedBefore) return false;
  if (state.hashBefore === null || state.hashAfter === null) return true;
  return state.hashBefore !== state.hashAfter;
}

// claude-hook/index.ts
var HOOK_VERSION = "claude-hooks/0.5.0";
function dbg(message) {
  if (process.env.PLANVIEWER_DEBUG !== "1") return;
  try {
    const override = process.env.PLANVIEWER_DB?.trim();
    const dir = override ? dirname(override) : join(process.cwd(), ".planviewer");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "hook-debug.log"), `${(/* @__PURE__ */ new Date()).toISOString()} ${message}
`);
  } catch {
  }
}
async function loadSqlite() {
  try {
    return await import("node:sqlite");
  } catch {
    return null;
  }
}
function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  const applied = new Set(
    db.prepare("SELECT version FROM schema_migrations").all().map((r) => r.version)
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    db.exec("BEGIN");
    try {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        m.version,
        m.name,
        Date.now()
      );
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}
async function openPlanDb(projectRoot) {
  const sqlite = await loadSqlite();
  if (!sqlite) return null;
  const envPath = process.env.PLANVIEWER_DB?.trim();
  const dbPath = envPath && envPath.length > 0 ? envPath : join(projectRoot, ".planviewer", "planviewer.db");
  try {
    mkdirSync(dirname(dbPath), { recursive: true });
  } catch (err) {
    dbg(`could not create database directory: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  try {
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    migrate(db);
    return db;
  } catch (err) {
    dbg(`could not open database: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
function ensureProject(db, rootPath) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO projects (root_path, name, created_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(root_path) DO UPDATE SET updated_at = excluded.updated_at`
  ).run(
    rootPath,
    rootPath.split(/[\\/]/).filter(Boolean).pop() ?? rootPath,
    now,
    now
  );
  const row = db.prepare("SELECT id FROM projects WHERE root_path = ?").get(rootPath);
  if (!row) throw new Error("ensureProject failed");
  return row.id;
}
function ensureSession(db, projectId, sessionId) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (project_id, opencode_session_id, agent, status, created_at, updated_at)
     VALUES (?, ?, 'claude', 'active', ?, ?)
     ON CONFLICT(project_id, opencode_session_id)
     DO UPDATE SET updated_at = excluded.updated_at`
  ).run(projectId, sessionId, now, now);
  const row = db.prepare("SELECT id FROM sessions WHERE project_id = ? AND opencode_session_id = ?").get(projectId, sessionId);
  return row.id;
}
function heartbeat(db) {
  const now = Date.now();
  db.prepare(
    `UPDATE integration_status
     SET plugin_version = ?, last_heartbeat_at = ?, updated_at = ?
     WHERE id = 1`
  ).run(HOOK_VERSION, now, now);
}
function touchEvent(db) {
  const now = Date.now();
  db.prepare(
    `UPDATE integration_status SET last_event_at = ?, updated_at = ? WHERE id = 1`
  ).run(now, now);
}
function dropClaudeDrafts(db, projectId) {
  db.prepare(
    `DELETE FROM plans
     WHERE project_id = ? AND status = 'draft' AND source = 'claude'`
  ).run(projectId);
}
function sha256(text) {
  return createHash3("sha256").update(text, "utf8").digest("hex");
}
function extractTitle(content) {
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) return heading[1].trim().slice(0, 200);
    return line.replace(/[`*_]/g, "").slice(0, 200);
  }
  return null;
}
function capturePlan(db, projectId, sessionId, content) {
  if (!content.trim()) return null;
  const planHash = sha256(content);
  const now = Date.now();
  const existing = db.prepare(
    `SELECT id FROM plans WHERE project_id = ? AND plan_hash = ? AND status != 'draft'`
  ).get(projectId, planHash);
  if (existing) {
    dbg(`capture unchanged hash=${planHash.slice(0, 12)} planId=${existing.id}`);
    touchEvent(db);
    return existing.id;
  }
  const sessionRow = ensureSession(db, projectId, sessionId);
  const latest = db.prepare(
    `SELECT id, version FROM plans
       WHERE project_id = ? AND status != 'draft'
       ORDER BY version DESC LIMIT 1`
  ).get(projectId);
  const nextVersion = (latest?.version ?? 0) + 1;
  const title = extractTitle(content);
  db.exec("BEGIN");
  try {
    dropClaudeDrafts(db, projectId);
    db.prepare(
      `UPDATE plans SET status = 'superseded', updated_at = ?
       WHERE project_id = ? AND status IN ('ready', 'approved', 'rejected')`
    ).run(now, projectId);
    db.prepare(
      `UPDATE build_authorizations SET status = 'revoked', revoked_at = ?
       WHERE project_id = ? AND status = 'active' AND plan_hash != ?`
    ).run(now, projectId, planHash);
    const res = db.prepare(
      `INSERT INTO plans
           (project_id, session_id, opencode_session_id, opencode_message_id,
            version, plan_hash, title, content, status, source,
            previous_plan_id, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 'ready', 'claude', ?, ?, ?, ?)`
    ).run(
      projectId,
      sessionRow,
      sessionId,
      nextVersion,
      planHash,
      title,
      content,
      latest?.id ?? null,
      now,
      now,
      now
    );
    db.exec("COMMIT");
    const planId = Number(res.lastInsertRowid);
    dbg(`capture v${nextVersion} hash=${planHash.slice(0, 12)} planId=${planId}`);
    touchEvent(db);
    return planId;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
function asText(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
function planFromEvent(input) {
  const event = input.hook_event_name;
  if (event !== "PreToolUse" && event !== "PostToolUse") return null;
  if (input.tool_name && input.tool_name !== "ExitPlanMode") return null;
  if (event === "PreToolUse") return asText(input.tool_input?.plan);
  const response = input.tool_response;
  if (typeof response !== "object" || response === null) return null;
  return asText(response.plan);
}
function latestPlanSnapshot(db, projectId) {
  const row = db.prepare(
    `SELECT id, plan_hash, version, status FROM plans
       WHERE project_id = ? AND status != 'draft'
       ORDER BY version DESC LIMIT 1`
  ).get(projectId);
  if (!row) return null;
  return {
    planId: row.id,
    planHash: row.plan_hash,
    version: row.version,
    status: row.status
  };
}
function activeAuthSnapshot(db, projectId, planHash) {
  const row = db.prepare(
    `SELECT plan_hash, status, authorized_at, developer_id FROM build_authorizations
       WHERE project_id = ? AND plan_hash = ? AND status = 'active'
       ORDER BY authorized_at DESC LIMIT 1`
  ).get(projectId, planHash);
  if (!row) return null;
  return {
    planHash: row.plan_hash,
    status: row.status,
    authorizedAt: row.authorized_at,
    developerId: row.developer_id
  };
}
function gateToolName(tool) {
  const lower = tool.toLowerCase();
  if (lower === "askuserquestion") return "question";
  if (lower === "notebookedit") return "edit";
  switch (kindOf(tool)) {
    case "read":
      return "read";
    case "bash":
      return "bash";
    case "write":
      return "write";
    case "edit":
      return "edit";
    case "delete":
      return "delete";
    default:
      return lower;
  }
}
function targetPath(input) {
  const args = input.tool_input ?? {};
  for (const key of ["file_path", "path", "filePath"]) {
    const v = args[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}
function probeFile(root, toolUseId) {
  return join(root, ".planviewer", "probes", `${toolUseId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}
function saveProbe(root, toolUseId, state) {
  try {
    const file = probeFile(root, toolUseId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state), "utf8");
  } catch (err) {
    dbg(`probe save failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
function takeProbe(root, toolUseId) {
  try {
    const file = probeFile(root, toolUseId);
    if (!existsSync2(file)) return null;
    const state = JSON.parse(readFileSync2(file, "utf8"));
    rmSync(file, { force: true });
    return state;
  } catch {
    return null;
  }
}
function appendExecution(db, row) {
  db.prepare(
    `INSERT INTO execution_history
       (project_id, plan_id, opencode_session_id, tool, call_id, verdict, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.projectId,
    row.planId,
    row.sessionId,
    row.tool,
    row.callId,
    row.verdict,
    row.reason,
    Date.now()
  );
}
function enforceGate(db, projectId, root, input) {
  const tool = input.tool_name ?? "";
  const filePath = targetPath(input);
  const latest = latestPlanSnapshot(db, projectId);
  const auth = latest ? activeAuthSnapshot(db, projectId, latest.planHash) : null;
  const result = evaluateGate({
    tool: gateToolName(tool),
    filePath: filePath ?? void 0,
    latestPlan: latest,
    authorization: auth
  });
  try {
    appendExecution(db, {
      projectId,
      planId: latest?.planId ?? null,
      sessionId: input.session_id ?? null,
      tool: gateToolName(tool),
      callId: input.tool_use_id ?? null,
      verdict: result.verdict,
      reason: result.reason
    });
  } catch (err) {
    dbg(`execution_history write failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (result.verdict !== "deny") return null;
  dbg(`DENIED ${tool} (${result.reason})${filePath ? ` ${filePath}` : ""}`);
  try {
    const store = createBuildStore(db, projectId, "claude", (m) => dbg(m));
    const ctx = store.planContext();
    if (ctx) {
      for (const ev of eventsForPermission(ctx, {
        action: `tool:${tool}`,
        resources: filePath ? [filePath] : [],
        effect: "deny",
        timestamp: Date.now()
      })) {
        store.appendEvent(ev);
      }
    }
  } catch {
  }
  return result.message;
}
function recordBuildEvent(db, projectId, root, input, event) {
  const tool = input.tool_name;
  if (!tool) return;
  const toolInput = input.tool_input ?? {};
  const ts = Date.now();
  const store = createBuildStore(db, projectId, "claude", (m) => dbg(m));
  const ctx = store.planContext();
  if (!ctx) return;
  const obs = {
    tool,
    toolInput,
    toolUseId: input.tool_use_id ?? null,
    sessionID: input.session_id ?? "claude-session",
    timestamp: ts
  };
  if (event === "PreToolUse") {
    const path2 = targetPath(input);
    if (path2 && actsOnFile(tool) && !isReadOnlyTool(tool) && obs.toolUseId) {
      saveProbe(root, obs.toolUseId, probeBefore(root, path2));
    }
    for (const ev of eventsForClaudeToolStart(ctx, obs)) store.appendEvent(ev);
    return;
  }
  const failed = event === "PostToolUseFailure";
  const before = obs.toolUseId ? takeProbe(root, obs.toolUseId) : null;
  const path = targetPath(input);
  const fsState = path && actsOnFile(tool) && !isReadOnlyTool(tool) ? probeAfter(root, path, before) : null;
  for (const ev of eventsForClaudeToolEnd(
    ctx,
    {
      ...obs,
      status: failed ? "failed" : "completed",
      errorMessage: failed ? String(input.error?.message ?? "tool failed") : null
    },
    fsState && changed(fsState) ? fsState : null
  )) {
    store.appendEvent(ev);
  }
}
function resolveProjectRoot(input) {
  const fromEnv = process.env.CLAUDE_PROJECT_DIR?.trim();
  if (fromEnv) return fromEnv;
  const fromInput = input.cwd?.trim();
  if (fromInput) return fromInput;
  try {
    return dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  } catch {
    return process.cwd();
  }
}
async function handleHook(input) {
  const event = input.hook_event_name ?? "";
  const root = resolveProjectRoot(input);
  const sessionId = input.session_id?.trim() || "claude-session";
  const db = await openPlanDb(root);
  if (!db) {
    dbg(`event=${event} skipped: node:sqlite unavailable or database unopened`);
    return {};
  }
  try {
    const projectId = ensureProject(db, root);
    const plan = planFromEvent(input);
    if (plan) capturePlan(db, projectId, sessionId, plan);
    if (event === "SessionStart") {
      dropClaudeDrafts(db, projectId);
      rmSync(join(root, ".planviewer", "probes"), { recursive: true, force: true });
    }
    const isPlanToolCall = input.tool_name === "ExitPlanMode";
    if (event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure") {
      recordBuildEvent(db, projectId, root, input, event);
    }
    let deny;
    if (event === "PreToolUse" && !isPlanToolCall && input.tool_name) {
      deny = enforceGate(db, projectId, root, input) ?? void 0;
    }
    heartbeat(db);
    dbg(
      `event=${event} session=${sessionId} captured=${plan !== null}${deny ? " DENIED" : ""}`
    );
    return deny ? { deny } : {};
  } catch (err) {
    dbg(`event=${event} failed: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  } finally {
    try {
      db.close();
    } catch {
    }
  }
}
function readStdin(timeoutMs = 5e3) {
  return new Promise((resolve2) => {
    let data = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve2(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      finish();
    });
  });
}
async function main() {
  const raw = await readStdin();
  if (!raw.trim()) return;
  let input;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    dbg(`invalid hook payload: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  await handleHook(input).then((outcome) => {
    if (!outcome.deny) return;
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: outcome.deny
        }
      })
    );
  });
}
var invokedDirectly = typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().then(
    () => process.exit(0),
    () => process.exit(0)
  );
}
export {
  capturePlan,
  dropClaudeDrafts,
  ensureProject,
  ensureSession,
  gateToolName,
  handleHook,
  heartbeat,
  openPlanDb,
  touchEvent
};
//# sourceMappingURL=claude-hook.mjs.map
