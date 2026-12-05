// opencode-plugin/index.ts
import { Database } from "bun:sqlite";
import { createHash as createHash4 } from "node:crypto";
import { mkdirSync, appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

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
function isMutatingTool(tool) {
  return MUTATING_TOOLS.has(tool);
}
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
function makeEvent(base2, discriminator = [], metadata = null) {
  return {
    // Defaults first so `base` can override any of them…
    correlationId: null,
    taskKey: null,
    toolName: null,
    filePath: null,
    operation: null,
    status: null,
    ...base2,
    // …but the caller-supplied metadata must survive `base`'s own null.
    metadata: metadata ?? null,
    eventId: eventIdFor(base2.buildSessionId, base2.type, discriminator)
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
import { createHash as createHash2 } from "node:crypto";
import * as path from "node:path";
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
  const scopeFor = (path2) => planContent.includes(path2) ? "within" : "uncertain";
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
function operationFor(tool, existedBefore) {
  return operationForKind(kindOf(tool), existedBefore);
}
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
function eventsForToolStart(ctx, obs) {
  const out = [];
  const args = obs.args;
  const command = typeof args.command === "string" ? args.command : null;
  out.push(
    makeEvent(
      {
        ...base(ctx, "tool.started"),
        timestamp: obs.timestamp,
        correlationId: obs.callId,
        toolName: obs.tool,
        filePath: extractPath(args),
        status: "attempted"
      },
      [obs.callId, "tool.started"],
      { sessionID: obs.sessionID, args }
    )
  );
  if (obs.tool === "bash" && command) {
    out.push(
      makeEvent(
        {
          ...base(ctx, "command.started"),
          timestamp: obs.timestamp,
          correlationId: obs.callId,
          toolName: obs.tool,
          status: "attempted"
        },
        [obs.callId, "command.started"],
        { command }
      )
    );
    if (isTestCommand(command)) {
      out.push(
        makeEvent(
          {
            ...base(ctx, "test.started"),
            timestamp: obs.timestamp,
            correlationId: obs.callId,
            toolName: obs.tool,
            status: "attempted"
          },
          [obs.callId, "test.started"],
          // Flagged as inferred: grounded in the real command text, but the
          // pass/fail verdict only comes from the tool's real result.
          { command, inferred: true }
        )
      );
    }
  }
  return out;
}
function eventsForToolEnd(ctx, outcome, fs) {
  const ok = outcome.status === "completed";
  const out = [];
  const command = typeof outcome.args.command === "string" ? outcome.args.command : null;
  out.push(
    makeEvent(
      {
        ...base(ctx, ok ? "tool.completed" : "tool.failed"),
        timestamp: outcome.timestamp,
        correlationId: outcome.callId,
        toolName: outcome.tool,
        filePath: extractPath(outcome.args),
        status: ok ? "verified" : "failed"
      },
      [outcome.callId, ok ? "tool.completed" : "tool.failed"],
      {
        sessionID: outcome.sessionID,
        ...outcome.errorMessage ? { error: outcome.errorMessage } : {}
      }
    )
  );
  if (outcome.tool === "bash" && command) {
    out.push(
      makeEvent(
        {
          ...base(ctx, ok ? "command.completed" : "tool.failed"),
          timestamp: outcome.timestamp,
          correlationId: outcome.callId,
          toolName: outcome.tool,
          status: ok ? "verified" : "failed"
        },
        [outcome.callId, ok ? "command.completed" : "command.failed"],
        { command }
      )
    );
    if (isTestCommand(command)) {
      out.push(
        makeEvent(
          {
            ...base(ctx, ok ? "test.passed" : "test.failed"),
            timestamp: outcome.timestamp,
            correlationId: outcome.callId,
            toolName: outcome.tool,
            status: ok ? "verified" : "failed"
          },
          [outcome.callId, ok ? "test.passed" : "test.failed"],
          { command, inferred: true, grounded: "tool-result" }
        )
      );
    }
  }
  if (isReadOnlyTool(outcome.tool)) {
    const path2 = extractPath(outcome.args);
    if (path2) {
      out.push(
        makeEvent(
          {
            ...base(ctx, "file.read"),
            timestamp: outcome.timestamp,
            correlationId: outcome.callId,
            toolName: outcome.tool,
            filePath: path2,
            operation: "read",
            status: ok ? "verified" : "failed"
          },
          [outcome.callId, "file.read", path2],
          { path: path2 }
        )
      );
    }
  }
  if (fs) {
    const operation = operationFor(outcome.tool, fs.existedBefore);
    if (operation) {
      const type = operation === "create" ? "file.created" : operation === "delete" ? "file.deleted" : operation === "read" ? "file.read" : "file.modified";
      const verified = ok && (operation === "read" || fs.hashAfter !== null || operation === "delete");
      out.push(
        makeEvent(
          {
            ...base(ctx, type),
            timestamp: outcome.timestamp,
            correlationId: outcome.callId,
            toolName: outcome.tool,
            filePath: fs.path,
            operation,
            status: ok ? verified ? "verified" : "attempted" : "failed"
          },
          [outcome.callId, "file", fs.path],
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
function eventsForPermission(ctx, input) {
  const denied = input.effect === "deny";
  const path2 = input.resources.find((r) => typeof r === "string" && r.length > 0) ?? null;
  return [
    makeEvent(
      {
        ...base(ctx, denied ? "permission.denied" : "permission.requested"),
        timestamp: input.timestamp,
        filePath: path2,
        status: denied ? "denied" : input.effect
      },
      [input.action, String(input.timestamp), String(denied)],
      { action: input.action, resources: input.resources, effect: input.effect }
    )
  ];
}

// src/build/fsProbe.ts
import { existsSync, readFileSync } from "node:fs";
import { createHash as createHash3 } from "node:crypto";
import { isAbsolute, resolve as resolve2 } from "node:path";
function hashFile(abs) {
  try {
    return createHash3("sha256").update(readFileSync(abs)).digest("hex");
  } catch {
    return null;
  }
}
function probeBefore(root, rawPath) {
  const absPath = isAbsolute(rawPath) ? rawPath : resolve2(root, rawPath);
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
  const absPath = before?.absPath ?? (isAbsolute(rawPath) ? rawPath : resolve2(root, rawPath));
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

// opencode-plugin/index.ts
var PLUGIN_VERSION = "0.5.0";
var HEARTBEAT_INTERVAL_MS = 15e3;
var CONSENT_POLL_INTERVAL_MS = 2e3;
var PLAN_AGENT_ID = "plan";
var PLAN_FILE_RE = /(^|\/)\.opencode\/plans?\//;
var DEBUG_ENABLED = process.env.PLANVIEWER_DEBUG === "1" || process.env.PLANVIEWER_DEBUG === "true" || process.env.PLANVIEWER_DEBUG === "yes";
var debugLogPath = null;
function dbg(message) {
  if (!DEBUG_ENABLED || !debugLogPath) return;
  try {
    appendFileSync(debugLogPath, `[${(/* @__PURE__ */ new Date()).toISOString()}] ${message}
`);
  } catch {
  }
}
function opencodeGlobalPlansDir() {
  const dataHome = process.env.XDG_DATA_HOME?.trim();
  if (dataHome && dataHome.length > 0) return join(dataHome, "opencode", "plans");
  const home = homedir();
  if (!home) return null;
  return join(home, ".local", "share", "opencode", "plans");
}
function isPlanFile(rawPath) {
  const norm = rawPath.replace(/\\/g, "/");
  if (PLAN_FILE_RE.test(norm)) return true;
  const globalDir = opencodeGlobalPlansDir();
  if (!globalDir) return false;
  const globalPrefix = globalDir.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
  return norm.startsWith(globalPrefix) && norm.endsWith(".md");
}
function sha256(text) {
  return createHash4("sha256").update(text, "utf8").digest("hex");
}
function openDb(directory) {
  const envPath = process.env.PLANVIEWER_DB?.trim();
  const path2 = envPath && envPath.length > 0 ? envPath : join(directory, ".planviewer", "planviewer.db");
  try {
    mkdirSync(dirname(path2), { recursive: true });
  } catch (err) {
    console.error("[planviewer plugin] could not create database directory:", err);
    throw err;
  }
  const db = new Database(path2, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  migrate(db);
  debugLogPath = join(dirname(path2), "plugin-debug.log");
  dbg(`plugin initialised version=${PLUGIN_VERSION} db=${path2} debug=${DEBUG_ENABLED}`);
  return db;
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
    db.prepare("SELECT version FROM schema_migrations").all().map(
      (r) => r.version
    )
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
function ensureProject(db, rootPath) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO projects (root_path, name, created_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(root_path) DO UPDATE SET updated_at = excluded.updated_at`
  ).run(rootPath, rootPath.split("/").filter(Boolean).pop() ?? rootPath, now, now);
  const row = db.prepare("SELECT id FROM projects WHERE root_path = ?").get(rootPath);
  return row.id;
}
function ensureSession(db, projectId, sessionId) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (project_id, opencode_session_id, agent, status, created_at, updated_at)
     VALUES (?, ?, NULL, 'active', ?, ?)
     ON CONFLICT(project_id, opencode_session_id)
     DO UPDATE SET updated_at = excluded.updated_at`
  ).run(projectId, sessionId, now, now);
  const row = db.prepare("SELECT id FROM sessions WHERE project_id = ? AND opencode_session_id = ?").get(projectId, sessionId);
  return row.id;
}
function heartbeat(db) {
  const now = Date.now();
  db.prepare(
    `UPDATE integration_status SET plugin_version = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = 1`
  ).run(PLUGIN_VERSION, now, now);
}
function touchEvent(db) {
  const now = Date.now();
  db.prepare(`UPDATE integration_status SET last_event_at = ?, updated_at = ? WHERE id = 1`).run(
    now,
    now
  );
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
function extractTitle(content) {
  const m = /^#{1,3}\s+(.+)$/m.exec(content);
  return m?.[1]?.trim() ?? null;
}
function asArgs(input) {
  return input && typeof input === "object" ? input : {};
}
var PLAN_EVENTS = [
  "session.agent.selected",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.status",
  "session.idle"
];
function partKey(messageID, ordinal) {
  return `${messageID}:${ordinal}`;
}
function normalizePath(p) {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}
var planViewer = {
  id: "planviewer",
  async setup(ctx) {
    const directory = ctx.location.directory;
    const db = openDb(directory);
    const projectId = ensureProject(db, directory);
    try {
      const stale = db.prepare(
        `DELETE FROM plans
           WHERE project_id = ? AND status = 'draft' AND trim(content) = ''`
      ).run(projectId);
      if (Number(stale.changes) > 0) {
        console.error(
          `[planviewer plugin] dropped ${stale.changes} empty plan placeholder(s) from a previous run`
        );
        dbg(`init: dropped ${stale.changes} empty placeholder draft(s)`);
      }
    } catch (err) {
      console.error("[planviewer plugin] placeholder cleanup failed:", err);
    }
    const sessions = /* @__PURE__ */ new Map();
    const hbTimer = setInterval(() => {
      try {
        heartbeat(db);
      } catch {
      }
    }, HEARTBEAT_INTERVAL_MS);
    hbTimer.unref?.();
    try {
      heartbeat(db);
    } catch {
    }
    const abort = new AbortController();
    const disposals = [];
    let resumeInFlight = false;
    const deliverConsents = async () => {
      if (resumeInFlight) return;
      resumeInFlight = true;
      try {
        const pending = db.prepare(
          `SELECT id, plan_id, plan_hash, opencode_session_id
             FROM build_authorizations
             WHERE project_id = ? AND status = 'active' AND resume_sent_at IS NULL
               AND opencode_session_id IS NOT NULL AND opencode_session_id != ''
             ORDER BY authorized_at ASC`
        ).all(projectId);
        for (const row of pending) {
          db.prepare(
            `UPDATE build_authorizations SET resume_sent_at = ? WHERE id = ? AND resume_sent_at IS NULL`
          ).run(Date.now(), row.id);
          try {
            await ctx.session.prompt({
              sessionID: row.opencode_session_id,
              text: `PlanViewer: the developer has given consent for plan #${row.plan_id} (${row.plan_hash.slice(0, 8)}). The build gate is open for this plan \u2014 continue with the implementation.`
            });
            dbg(
              `consent delivered plan=#${row.plan_id} session=${row.opencode_session_id}`
            );
          } catch (err) {
            db.prepare(
              `UPDATE build_authorizations SET resume_sent_at = NULL WHERE id = ?`
            ).run(row.id);
            dbg(
              `consent delivery failed plan=#${row.plan_id} session=${row.opencode_session_id}: ${String(err)}`
            );
          }
        }
      } catch (err) {
        dbg(`consent poll failed: ${String(err)}`);
      } finally {
        resumeInFlight = false;
      }
    };
    let stopInFlight = false;
    const deliverStops = async () => {
      if (stopInFlight) return;
      stopInFlight = true;
      try {
        const pending = db.prepare(
          `SELECT bs.id AS build_id, bs.stop_requested_at, p.opencode_session_id
             FROM build_sessions bs
             JOIN plans p ON p.id = bs.plan_id
             WHERE bs.project_id = ? AND bs.stop_requested_at IS NOT NULL
               AND bs.status IN ('starting', 'in_progress')
             ORDER BY bs.stop_requested_at ASC`
        ).all(projectId);
        for (const row of pending) {
          db.prepare(
            `UPDATE build_sessions SET stop_requested_at = NULL
             WHERE id = ? AND stop_requested_at = ?`
          ).run(row.build_id, row.stop_requested_at);
          if (!row.opencode_session_id) {
            dbg(`stop has no session build=${row.build_id}`);
            continue;
          }
          try {
            await ctx.session.interrupt({ sessionID: row.opencode_session_id });
            dbg(
              `stop delivered build=${row.build_id} session=${row.opencode_session_id}`
            );
          } catch (err) {
            db.prepare(
              `UPDATE build_sessions SET stop_requested_at = ? WHERE id = ?`
            ).run(row.stop_requested_at, row.build_id);
            dbg(`stop delivery failed build=${row.build_id}: ${String(err)}`);
          }
        }
      } catch (err) {
        dbg(`stop poll failed: ${String(err)}`);
      } finally {
        stopInFlight = false;
      }
    };
    const resumeTimer = setInterval(() => {
      void deliverConsents();
      void deliverStops();
    }, CONSENT_POLL_INTERVAL_MS);
    resumeTimer.unref?.();
    void deliverConsents();
    void deliverStops();
    const stateFor = (sessionId) => {
      let s = sessions.get(sessionId);
      if (!s) {
        s = {
          planMessageIds: /* @__PURE__ */ new Set(),
          completedPlanIds: /* @__PURE__ */ new Set(),
          agentByMessage: /* @__PURE__ */ new Map(),
          sessionAgent: null,
          textByPart: /* @__PURE__ */ new Map(),
          messageOrder: [],
          planFilePath: null,
          planFileContent: null,
          draftId: null,
          lastDraftContent: null,
          draftStarted: false,
          executionOk: null
        };
        sessions.set(sessionId, s);
      }
      return s;
    };
    const isPlanMessage = (st, messageID) => {
      const recorded = st.agentByMessage.get(messageID);
      if (recorded !== void 0) return recorded === PLAN_AGENT_ID;
      return st.sessionAgent === PLAN_AGENT_ID;
    };
    const rememberOrder = (st, messageID) => {
      if (!st.messageOrder.includes(messageID)) st.messageOrder.push(messageID);
    };
    const combinedPlanText = (st) => {
      const byMessage = /* @__PURE__ */ new Map();
      for (const part of st.textByPart.values()) {
        if (!part.text) continue;
        const list = byMessage.get(part.messageID);
        if (list) list.push(part.text);
        else byMessage.set(part.messageID, [part.text]);
      }
      const ordered = st.messageOrder.length > 0 ? st.messageOrder : [...st.planMessageIds];
      const chunks = [];
      for (const messageID of ordered) {
        const parts = byMessage.get(messageID);
        if (!parts || parts.length === 0) continue;
        chunks.push(parts.join("\n\n"));
      }
      return chunks.filter((c) => c.trim().length > 0).join("\n\n");
    };
    const hasPlanContent = (st) => {
      if (st.planFileContent && st.planFileContent.trim().length > 0) return true;
      for (const part of st.textByPart.values()) {
        if (part.text.trim().length > 0) return true;
      }
      return false;
    };
    const beginDraft = (sessionId) => {
      const st = stateFor(sessionId);
      if (st.draftStarted) return;
      st.draftStarted = true;
      const sessionIdRow = ensureSession(db, projectId, sessionId);
      const now = Date.now();
      try {
        db.prepare(
          `INSERT INTO plans
             (project_id, session_id, opencode_session_id, opencode_message_id,
              version, plan_hash, title, content, status, created_at, updated_at)
           VALUES (?, ?, ?, NULL, 0, '', NULL, '', 'draft', ?, ?)
           ON CONFLICT(project_id, opencode_session_id)
             WHERE status = 'draft' AND opencode_session_id IS NOT NULL
           DO UPDATE SET updated_at = excluded.updated_at`
        ).run(projectId, sessionIdRow, sessionId, now, now);
        const row = db.prepare(
          `SELECT id FROM plans WHERE project_id = ? AND opencode_session_id = ? AND status = 'draft'`
        ).get(projectId, sessionId);
        st.draftId = row?.id ?? null;
        st.lastDraftContent = "";
        dbg(`plan session started session=${sessionId} draftPlanId=${st.draftId}`);
        touchEvent(db);
      } catch (err) {
        console.error("[planviewer plugin] beginDraft error:", err);
      }
    };
    const dropEmptyDraft = (sessionId) => {
      const st = sessions.get(sessionId);
      let dropped = false;
      try {
        const res = db.prepare(
          `DELETE FROM plans
             WHERE project_id = ? AND opencode_session_id = ? AND status = 'draft'
               AND trim(content) = ''`
        ).run(projectId, sessionId);
        dropped = Number(res.changes) > 0;
        if (dropped) {
          dbg(`empty draft dropped session=${sessionId}`);
          touchEvent(db);
        }
      } catch (err) {
        console.error("[planviewer plugin] dropEmptyDraft error:", err);
      }
      if (st) {
        st.draftId = null;
        st.lastDraftContent = null;
      }
      return dropped;
    };
    const upsertDraft = (sessionId, content) => {
      if (!content.trim()) return;
      const st = stateFor(sessionId);
      if (st.lastDraftContent === content) return;
      const sessionIdRow = ensureSession(db, projectId, sessionId);
      const title = extractTitle(content);
      const now = Date.now();
      db.prepare(
        `INSERT INTO plans
           (project_id, session_id, opencode_session_id, opencode_message_id,
            version, plan_hash, title, content, status, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 0, '', ?, ?, 'draft', ?, ?)
         ON CONFLICT(project_id, opencode_session_id)
           WHERE status = 'draft' AND opencode_session_id IS NOT NULL
         DO UPDATE SET
           content = excluded.content,
           title = COALESCE(excluded.title, plans.title),
           updated_at = excluded.updated_at`
      ).run(projectId, sessionIdRow, sessionId, title, content, now, now);
      const row = db.prepare(
        `SELECT id FROM plans WHERE project_id = ? AND opencode_session_id = ? AND status = 'draft'`
      ).get(projectId, sessionId);
      st.draftId = row?.id ?? null;
      st.lastDraftContent = content;
      dbg(`draft updated session=${sessionId} planId=${st.draftId} chars=${content.length}`);
      touchEvent(db);
    };
    const completeDraft = (sessionId, content) => {
      if (!content.trim()) return null;
      const st = stateFor(sessionId);
      const sessionIdRow = ensureSession(db, projectId, sessionId);
      const title = extractTitle(content);
      const planHash = sha256(content);
      const now = Date.now();
      upsertDraft(sessionId, content);
      const draft = db.prepare(
        `SELECT id FROM plans WHERE project_id = ? AND opencode_session_id = ? AND status = 'draft'`
      ).get(projectId, sessionId);
      if (!draft) {
        const existing2 = db.prepare(`SELECT id FROM plans WHERE project_id = ? AND plan_hash = ? AND status != 'draft'`).get(projectId, planHash);
        return existing2?.id ?? null;
      }
      const existing = db.prepare(`SELECT id FROM plans WHERE project_id = ? AND plan_hash = ? AND status != 'draft'`).get(projectId, planHash);
      if (existing) {
        db.prepare("DELETE FROM plans WHERE id = ?").run(draft.id);
        st.draftId = null;
        st.lastDraftContent = null;
        return existing.id;
      }
      const latest = latestPlanSnapshot(db, projectId);
      const nextVersion = (latest?.version ?? 0) + 1;
      db.exec("BEGIN");
      try {
        db.prepare(
          `DELETE FROM plans WHERE project_id = ? AND status = 'draft' AND id != ?`
        ).run(projectId, draft.id);
        db.prepare(
          `UPDATE plans SET status = 'superseded', updated_at = ?
           WHERE project_id = ? AND status IN ('ready', 'approved', 'rejected') AND id != ?`
        ).run(now, projectId, draft.id);
        db.prepare(
          `UPDATE build_authorizations SET status = 'revoked', revoked_at = ?
           WHERE project_id = ? AND status = 'active' AND plan_hash != ?`
        ).run(now, projectId, planHash);
        db.prepare(
          `UPDATE plans SET
             status = 'ready',
             plan_hash = ?,
             title = COALESCE(?, title),
             version = ?,
             previous_plan_id = ?,
             completed_at = ?,
             updated_at = ?,
             session_id = ?
           WHERE id = ?`
        ).run(planHash, title, nextVersion, latest?.planId ?? null, now, now, sessionIdRow, draft.id);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      st.draftId = null;
      st.lastDraftContent = null;
      touchEvent(db);
      return draft.id;
    };
    const resetAfterFinalize = (st) => {
      st.planMessageIds.clear();
      st.completedPlanIds.clear();
      st.textByPart.clear();
      st.messageOrder = [];
      st.planFilePath = null;
      st.planFileContent = null;
      st.draftStarted = false;
      st.executionOk = null;
    };
    const finalizeIfIdle = (sessionId) => {
      const st = sessions.get(sessionId);
      if (!st) return;
      let content = null;
      let ok = false;
      const fileContent = st.planFileContent;
      if (fileContent && fileContent.trim()) {
        content = fileContent;
        ok = true;
      } else {
        content = combinedPlanText(st) || null;
        if (content) {
          ok = st.completedPlanIds.size > 0 || st.executionOk === true;
        }
      }
      if (!content || !content.trim()) {
        const dropped = dropEmptyDraft(sessionId);
        st.draftStarted = false;
        dbg(
          dropped ? `finalize: no plan content produced \u2014 placeholder dropped session=${sessionId}` : `finalize: nothing pending session=${sessionId} (already finalised)`
        );
        return;
      }
      if (!ok) {
        dbg(`finalize idle but completion guard not satisfied session=${sessionId}`);
        return;
      }
      const planId = completeDraft(sessionId, content);
      dbg(`plan promoted session=${sessionId} planId=${planId} chars=${content.length}`);
      resetAfterFinalize(st);
    };
    const pushDraft = (sessionId, st) => {
      beginDraft(sessionId);
      upsertDraft(sessionId, combinedPlanText(st));
    };
    const source = ctx.event.subscribe({ types: [...PLAN_EVENTS], signal: abort.signal });
    const onEvent = (ev) => {
      dbg(`event ${ev.type}`);
      switch (ev.type) {
        case "session.agent.selected": {
          const st = stateFor(ev.data.sessionID);
          st.sessionAgent = ev.data.agent;
          if (ev.data.agent === PLAN_AGENT_ID) beginDraft(ev.data.sessionID);
          dbg(`agent selected session=${ev.data.sessionID} agent=${ev.data.agent}`);
          return;
        }
        case "session.step.started": {
          const { sessionID, assistantMessageID, agent } = ev.data;
          const st = stateFor(sessionID);
          st.agentByMessage.set(assistantMessageID, agent);
          if (agent === PLAN_AGENT_ID) {
            st.planMessageIds.add(assistantMessageID);
            if (st.sessionAgent === null) st.sessionAgent = agent;
            beginDraft(sessionID);
          }
          dbg(`step started session=${sessionID} agent=${agent} message=${assistantMessageID}`);
          return;
        }
        case "session.text.started": {
          const { sessionID, assistantMessageID, ordinal } = ev.data;
          const st = stateFor(sessionID);
          if (!isPlanMessage(st, assistantMessageID)) return;
          const key = partKey(assistantMessageID, ordinal);
          if (!st.textByPart.has(key)) {
            st.textByPart.set(key, { messageID: assistantMessageID, text: "" });
          }
          rememberOrder(st, assistantMessageID);
          return;
        }
        case "session.text.delta": {
          const { sessionID, assistantMessageID, ordinal, delta } = ev.data;
          if (!delta) return;
          const st = stateFor(sessionID);
          if (!isPlanMessage(st, assistantMessageID)) return;
          const key = partKey(assistantMessageID, ordinal);
          const cur = st.textByPart.get(key)?.text ?? "";
          st.textByPart.set(key, { messageID: assistantMessageID, text: cur + delta });
          rememberOrder(st, assistantMessageID);
          pushDraft(sessionID, st);
          return;
        }
        case "session.text.ended": {
          const { sessionID, assistantMessageID, ordinal, text } = ev.data;
          const st = stateFor(sessionID);
          if (!isPlanMessage(st, assistantMessageID)) return;
          const key = partKey(assistantMessageID, ordinal);
          const cur = st.textByPart.get(key)?.text ?? "";
          if (text && text.length >= cur.length) {
            st.textByPart.set(key, { messageID: assistantMessageID, text });
            rememberOrder(st, assistantMessageID);
          }
          if (combinedPlanText(st).trim().length > 0) pushDraft(sessionID, st);
          return;
        }
        case "session.step.ended": {
          const st = stateFor(ev.data.sessionID);
          const { assistantMessageID, finish } = ev.data;
          const isPlan = st.planMessageIds.has(assistantMessageID);
          if (isPlan && (finish === "stop" || finish === "tool-calls")) {
            st.completedPlanIds.add(assistantMessageID);
            dbg(`plan step completed session=${ev.data.sessionID} message=${assistantMessageID} finish=${finish}`);
          }
          if (isPlan && finish === "stop") finalizeIfIdle(ev.data.sessionID);
          return;
        }
        case "session.step.failed": {
          dbg(
            `step failed session=${ev.data.sessionID} message=${ev.data.assistantMessageID} error=${ev.data.error.message}`
          );
          return;
        }
        case "session.execution.succeeded": {
          stateFor(ev.data.sessionID).executionOk = true;
          dbg(`execution succeeded session=${ev.data.sessionID}`);
          finalizeIfIdle(ev.data.sessionID);
          return;
        }
        case "session.execution.failed":
        case "session.execution.interrupted": {
          const st = stateFor(ev.data.sessionID);
          st.executionOk = false;
          const dropped = !hasPlanContent(st) && dropEmptyDraft(ev.data.sessionID);
          const planId = buildStore.currentPlanId();
          if (planId !== null) {
            setBuildStatus(
              planId,
              ev.type === "session.execution.failed" ? "failed" : "cancelled",
              ev.type === "session.execution.failed" ? "build.failed" : "build.cancelled"
            );
          }
          dbg(`${ev.type} session=${ev.data.sessionID} droppedEmptyDraft=${dropped}`);
          return;
        }
        case "session.status": {
          if (ev.data.status.type === "idle") finalizeIfIdle(ev.data.sessionID);
          return;
        }
        case "session.idle": {
          finalizeIfIdle(ev.data.sessionID);
          return;
        }
        default:
          return;
      }
    };
    const events = (async () => {
      const selfPath = normalizePath(directory);
      const isOurs = (ev) => {
        const dir = ev.location?.directory;
        if (!dir) return true;
        return normalizePath(dir) === selfPath;
      };
      try {
        for await (const ev of source) {
          if (!isOurs(ev)) {
            dbg(
              `ignored foreign event type=${ev.type} dir=${ev.location?.directory}`
            );
            continue;
          }
          try {
            heartbeat(db);
            if (ev.type !== "session.text.delta") touchEvent(db);
            onEvent(ev);
          } catch (err) {
            console.error("[planviewer plugin] event handler error:", err);
          }
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          console.error("[planviewer plugin] event subscription stopped:", err);
        }
      }
    })();
    events.catch(() => {
    });
    const buildStore = createBuildStore(db, projectId, "opencode", (m) => dbg(m));
    const planContext = () => buildStore.planContext();
    const appendEvent = (ev) => buildStore.appendEvent(ev);
    const setBuildStatus = (planId, status, type) => buildStore.setBuildStatus(planId, status, type);
    const pendingProbe = /* @__PURE__ */ new Map();
    disposals.push(
      await ctx.tool.hook("execute.before", (input) => {
        try {
          heartbeat(db);
          const tool = input.tool;
          const args = asArgs(input.input);
          const filePath = args.filePath ?? args.path ?? args.file_path;
          const rawArgs = input.input ?? {};
          const build = planContext();
          if (build) {
            if (filePath && actsOnFile(tool) && !isReadOnlyTool(tool)) {
              pendingProbe.set(input.id, probeBefore(directory, filePath));
            }
            for (const ev of eventsForToolStart(build, {
              tool,
              sessionID: input.sessionID,
              callId: input.id,
              args: rawArgs,
              timestamp: Date.now()
            })) {
              appendEvent(ev);
            }
          }
          const latest = latestPlanSnapshot(db, projectId);
          const auth = latest ? activeAuthSnapshot(db, projectId, latest.planHash) : null;
          const result = evaluateGate({
            tool,
            filePath,
            latestPlan: latest,
            authorization: auth
          });
          appendExecution(db, {
            projectId,
            planId: latest?.planId ?? null,
            sessionId: input.sessionID,
            tool,
            callId: input.id,
            verdict: result.verdict,
            reason: result.reason
          });
          dbg(
            `gate tool=${tool} verdict=${result.verdict} reason=${result.reason}${filePath ? ` path=${filePath}` : ""}`
          );
          if (result.verdict === "deny") {
            if (build) {
              for (const ev of eventsForPermission(build, {
                action: `tool:${tool}`,
                resources: filePath ? [filePath] : [],
                effect: "deny",
                timestamp: Date.now()
              })) {
                appendEvent(ev);
              }
            }
            console.error(
              `[planviewer plugin] DENIED ${tool} (${result.reason})${filePath ? ` ${filePath}` : ""}`
            );
            throw new Error(`[PlanViewer build gate] ${result.message}`);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("[PlanViewer build gate]")) throw err;
          console.error("[planviewer plugin] execute.before error:", err);
        }
      })
    );
    disposals.push(
      await ctx.tool.hook("execute.after", async (input) => {
        try {
          const args = asArgs(input.input);
          const rawPath = args.filePath ?? args.path ?? args.file_path;
          const rawArgs = input.input ?? {};
          const build = planContext();
          if (build) {
            const before = pendingProbe.get(input.id) ?? null;
            pendingProbe.delete(input.id);
            const fsState = rawPath && actsOnFile(input.tool) && !isReadOnlyTool(input.tool) ? probeAfter(directory, rawPath, before) : null;
            for (const ev of eventsForToolEnd(
              build,
              {
                tool: input.tool,
                sessionID: input.sessionID,
                callId: input.id,
                args: rawArgs,
                timestamp: Date.now(),
                status: input.status,
                errorMessage: input.status === "error" ? input.error?.message ?? "error" : null
              },
              fsState && changed(fsState) ? fsState : null
            )) {
              appendEvent(ev);
            }
          }
          if (input.status === "completed" && rawPath && isPlanFile(rawPath)) {
            const st = stateFor(input.sessionID);
            try {
              const text = await readFile(rawPath, "utf8");
              st.planFilePath = rawPath;
              st.planFileContent = text;
              dbg(`plan file written path=${rawPath} chars=${text.length}`);
              upsertDraft(input.sessionID, text);
            } catch (err) {
              dbg(`plan file read failed path=${rawPath}: ${String(err)}`);
            }
          }
          if (input.tool === "write" || input.tool === "edit" || input.tool === "patch" || input.tool === "apply_patch") {
            touchEvent(db);
          }
        } catch (err) {
          console.error("[planviewer plugin] execute.after error:", err);
        }
      })
    );
    disposals.push(
      await ctx.permission.hook("evaluate", (perm) => {
        try {
          if (perm.effect === "deny" || perm.effect === "ask") {
            const build = planContext();
            if (build) {
              for (const ev of eventsForPermission(build, {
                action: perm.action,
                resources: perm.resources,
                effect: perm.effect,
                timestamp: Date.now()
              })) {
                appendEvent(ev);
              }
            }
          }
          if (DEBUG_ENABLED) {
            const latest = latestPlanSnapshot(db, projectId);
            dbg(
              `permission.evaluate action=${perm.action} resources=${perm.resources.join(" ")} effect=${perm.effect} gate=${latest ? `armed(v${latest.version},${latest.status})` : "disarmed"}${isMutatingTool(perm.action) ? " [mutating-tool]" : ""}`
            );
          }
        } catch {
        }
      })
    );
    return async () => {
      abort.abort();
      clearInterval(hbTimer);
      clearInterval(resumeTimer);
      for (const registration of disposals) {
        try {
          await registration.dispose();
        } catch {
        }
      }
      try {
        db.close();
      } catch {
      }
      sessions.clear();
      dbg("plugin cleaned up");
    };
  }
};
var index_default = planViewer;
export {
  index_default as default
};
//# sourceMappingURL=opencode-plugin.js.map
