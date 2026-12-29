import type { Hint } from "./hooks.ts";
import { executor, type Observation } from "./source.ts";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { paneSignals, type Change, type Interval } from "./activity.ts";
import type { Signal } from "./export.ts";

const retention = 7 * 86400000;
const maxTimestamp = 18446744073709;
export const maxRetries = 3;
export type CoordinatorOutcome = "success" | "failure" | "cancellation";
export type SettlementSource =
  | "worker_done"
  | "worker_stop"
  | "worker_abandon"
  | "escalation"
  | "termination";
export type JobMeta =
  | {
      kind: "coordinator_operation";
      taskHash?: string;
      runHash?: string;
      opHash: string;
      errorKind?: string;
    }
  | {
      kind: "worker_dispatch";
      opHash: string;
      runHash: string;
      taskHash: string;
      dispatchHash: string;
      settlementSource: SettlementSource;
      errorKind?: string;
    };
export type Job = Interval & {
  executor?: string;
  task?: string;
  launched?: number;
  inputKind?: string;
  meta?: string | null;
  signal: Signal;
  tries: number;
  owner: string;
};
const validTime = (value: number) =>
  Number.isSafeInteger(value) && value > 0 && value <= maxTimestamp;
const validHash = (value: string) => /^[a-f0-9]{64}$/.test(value);
const validOutcome = (value: unknown): value is CoordinatorOutcome =>
  value === "success" || value === "failure" || value === "cancellation";
const validSource = (value: unknown): value is SettlementSource =>
  value === "worker_done" ||
  value === "worker_stop" ||
  value === "worker_abandon" ||
  value === "escalation" ||
  value === "termination";

export class Store {
  db: DatabaseSync;
  private prefix: string;
  constructor(file: string, scope: string) {
    this.prefix = scope + ":";

    this.db = new DatabaseSync(file);
    this.db.exec(`
  PRAGMA busy_timeout=2000; PRAGMA secure_delete=ON;
  CREATE TABLE IF NOT EXISTS panes(pane TEXT PRIMARY KEY, last INTEGER, start INTEGER, touched INTEGER);
  CREATE TABLE IF NOT EXISTS jobs(pane TEXT,start INTEGER,end INTEGER,outcome TEXT,signal TEXT,
    tries INTEGER DEFAULT 0, due INTEGER DEFAULT 0, owner TEXT, created INTEGER,
    PRIMARY KEY(pane,start,signal));
  CREATE INDEX IF NOT EXISTS due_idx ON jobs(due);
  CREATE TABLE IF NOT EXISTS coord_observers(identity TEXT PRIMARY KEY, enabled_at INTEGER NOT NULL,
    pid INTEGER, owner TEXT, expires INTEGER DEFAULT 0, ready INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS coord_rejections(signature TEXT PRIMARY KEY, touched INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS coord_observations(task_key TEXT PRIMARY KEY, scope TEXT NOT NULL,
    owner TEXT, attempts INTEGER NOT NULL, due INTEGER NOT NULL, touched INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS coord_ops(op_key TEXT PRIMARY KEY, op_hash TEXT NOT NULL, caller_hash TEXT NOT NULL,
    started_at INTEGER NOT NULL, ended_at INTEGER, max_child_end INTEGER, status TEXT NOT NULL,
    outcome TEXT, touched INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS coord_starts(token TEXT PRIMARY KEY, op_key TEXT NOT NULL, pid INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS coord_active_ops(caller_key TEXT PRIMARY KEY, op_hash TEXT NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS coord_dispatches(dispatch_key TEXT PRIMARY KEY, op_hash TEXT NOT NULL,
    run_hash TEXT NOT NULL, task_hash TEXT NOT NULL, dispatch_hash TEXT NOT NULL,
    dispatched_at INTEGER NOT NULL, settled_at INTEGER, status TEXT NOT NULL,
    outcome TEXT, settlement_source TEXT, error_kind TEXT, touched INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS task_hash_idx ON coord_dispatches(run_hash,task_hash);
  CREATE INDEX IF NOT EXISTS dispatch_hash_idx ON coord_dispatches(dispatch_hash);
  `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM pragma_table_info('coord_dispatches') WHERE name='executor'",
          )
          .get()
      )
        this.db.exec("ALTER TABLE coord_dispatches ADD COLUMN executor TEXT");
      for (const table of ["panes", "jobs"]) {
        const columns = this.db
          .prepare("SELECT name FROM pragma_table_info(?)")
          .all(table);
        const additions = [
          "executor",
          "task",
          "inputKind",
          "launched",
          table === "jobs" ? "dispatch" : "state",
          ...(table === "jobs" ? ["meta"] : []),
        ];
        for (const name of additions)
          if (!columns.some((column) => column.name === name))
            this.db.exec(
              "ALTER TABLE " +
                table +
                " ADD COLUMN " +
                name +
                (name === "launched" ? " INTEGER" : " TEXT"),
            );
      }
      // Legacy dispatch payloads may contain task text. Erase the entire
      // payload but keep a non-null tombstone so no pane can claim it.
      this.db.exec(
        "UPDATE jobs SET dispatch='{}' WHERE dispatch IS NOT NULL AND dispatch<>'{}'",
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.prune();
  }
  matchesScope(scope: string) {
    return this.prefix === scope + ":";
  }
  prune() {
    const before = Date.now() - retention;
    this.db.prepare("DELETE FROM jobs WHERE created<?").run(before);
    this.db.prepare("DELETE FROM coord_rejections WHERE touched<?").run(before);
    this.db.prepare("DELETE FROM panes WHERE touched<?").run(before);
    this.db
      .prepare("DELETE FROM coord_observations WHERE touched<?")
      .run(before);
    this.db.prepare("DELETE FROM coord_ops WHERE touched<?").run(before);
    this.db.exec(
      "DELETE FROM coord_starts WHERE NOT EXISTS (SELECT 1 FROM coord_ops WHERE coord_ops.op_key=coord_starts.op_key)",
    );
    this.db
      .prepare("DELETE FROM coord_active_ops WHERE updated_at<?")
      .run(before);
    this.db.prepare("DELETE FROM coord_dispatches WHERE touched<?").run(before);
  }
  record(change: Change, resolving = false, hint?: Hint) {
    let queued: number | undefined;
    let accepted = false;
    const e = { ...change, pane: this.prefix + change.pane };
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const previous = db
        .prepare("SELECT * FROM panes WHERE pane=?")
        .get(e.pane) as
        | {
            last: number;
            start: number | null;
            executor: string | null;
            task: string | null;
            inputKind: string | null;
            launched: number | null;
          }
        | undefined;
      if (!previous || e.at > previous.last) {
        accepted = true;
        let start = previous?.start ?? null;
        if (e.state === "working") {
          start ??= e.at;
        }
        if (e.state === "done") {
          if (start && e.outcome) {
            if (resolving && !previous?.executor) queued = start;
            const insert = db.prepare(
              "INSERT OR IGNORE INTO jobs(pane,start,end,outcome,signal,created,due,executor,task,inputKind,launched) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            );
            // Hold the guaranteed signals until lookup completes. If the process
            // stops, the deadline releases them with the last known evidence.
            const now = Date.now();
            for (const signal of paneSignals(
              previous?.executor,
              previous?.task,
            ))
              insert.run(
                e.pane,
                start,
                e.at,
                e.outcome,
                signal,
                now,
                queued ? now + 150 : 0,
                previous?.executor ?? null,
                previous?.task ?? null,
                previous?.inputKind ?? null,
                previous?.launched ?? null,
              );
          }
          start = null;
        }
        const ongoing = start && previous?.start ? previous : undefined;
        db.prepare(
          "INSERT OR REPLACE INTO panes(pane,last,start,touched,state,executor,task,inputKind,launched) VALUES(?,?,?,?,?,?,?,?,?)",
        ).run(
          e.pane,
          e.at,
          start,
          Date.now(),
          e.state,
          ongoing?.executor ?? null,
          ongoing?.task ?? null,
          ongoing ? ongoing.inputKind : (hint?.inputKind ?? null),
          ongoing ? ongoing.launched : hint?.launched ? 1 : null,
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return accepted ? { lookupStart: queued } : undefined;
  }
  active(pane: string, at: number) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM panes WHERE pane=? AND last=? AND start IS NOT NULL AND state='working'",
      )
      .get(this.prefix + pane, at);
  }
  // A late snapshot cannot change a queued interval or a reused pane.
  sample(pane: string, at: number, type: string, task?: Observation) {
    const agent = executor(type);
    const value = agent === "unknown" ? null : agent;
    this.db
      .prepare(
        `UPDATE panes SET
        executor=CASE WHEN executor IS NOT NULL AND executor<>? THEN 'unknown' ELSE COALESCE(executor,?) END,
        task=CASE WHEN task IS NOT NULL AND task<>? THEN 'unknown' ELSE COALESCE(task,?) END
        WHERE pane=? AND last=? AND start IS NOT NULL AND state='working'`,
      )
      .run(value, value, task ?? null, task ?? null, this.prefix + pane, at);
  }
  // Only an unclaimed initial hold can gain a trace. Leave legacy jobs,
  // expired holds and retries alone, even if one signal has already gone.
  identify(pane: string, start: number, type: string) {
    const db = this.db;
    const key = this.prefix + pane;
    const agent = executor(type);
    db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();
      const held = db
        .prepare(
          `UPDATE jobs SET executor=?, due=0 WHERE pane=? AND start=?
         AND meta IS NULL AND dispatch IS NULL AND executor IS NULL
         AND owner IS NULL AND tries=0 AND due>?
         RETURNING signal,task`,
        )
        .all(agent, key, start, now);
      // A task observation already reserved both signals. Never rebuild
      // a missing half of such a pair or relabel the other half.
      if (
        !held.length ||
        held.length !== paneSignals(null, held[0].task).length
      ) {
        db.exec("ROLLBACK");
        return;
      }
      if (
        held.length === 1 &&
        held[0].signal === "metrics" &&
        agent !== "unknown"
      ) {
        db.prepare(
          `INSERT OR IGNORE INTO jobs(pane,start,end,outcome,signal,created,due,executor,task,inputKind,launched)
           SELECT pane,start,end,outcome,'traces',created,0,executor,task,inputKind,launched
           FROM jobs WHERE pane=? AND start=? AND signal='metrics'`,
        ).run(key, start);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  // A single atomic update acquires a lease. No transaction remains open during HTTP.
  claim(now = Date.now()) {
    const job = this.db
      .prepare(
        `UPDATE jobs SET owner=?,due=? WHERE rowid=(
    SELECT rowid FROM jobs WHERE dispatch IS NULL AND (due<=? OR (tries>${maxRetries} AND owner IS NULL)) AND substr(pane,1,?)=? ORDER BY due,rowid LIMIT 1
  ) RETURNING *`,
      )
      .get(randomUUID(), now + 30000, now, this.prefix.length, this.prefix) as
      Job | undefined;
    if (job) job.pane = job.pane.slice(this.prefix.length);
    return job;
  }
  finish(job: Job, terminal: boolean) {
    if (terminal || job.tries >= maxRetries) {
      const result = this.db
        .prepare("DELETE FROM jobs WHERE owner=?")
        .run(job.owner);
      return result.changes ? 0 : undefined;
    }
    const delay = 1000 * 2 ** job.tries;
    const result = this.db
      .prepare("UPDATE jobs SET owner=NULL,tries=tries+1,due=? WHERE owner=?")
      .run(Date.now() + delay, job.owner);
    return result.changes ? delay : undefined;
  }

  startOperation(input: {
    opHash: string;
    callerHash: string;
    startedAt: number;
    implicit?: boolean;
  }) {
    const { opHash, callerHash, startedAt } = input;
    if (!validHash(opHash) || !validHash(callerHash) || !validTime(startedAt))
      return { ok: false as const, reason: "invalid_input" as const };
    const db = this.db;
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db
        .prepare("SELECT 1 FROM coord_ops WHERE op_key=?")
        .get(this.prefix + opHash);
      if (existing) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "duplicate_operation" as const };
      }
      db.prepare(
        "INSERT INTO coord_ops(op_key,op_hash,caller_hash,started_at,status,touched) VALUES(?,?,?,?,?,?)",
      ).run(this.prefix + opHash, opHash, callerHash, startedAt, "open", now);
      // Once calls overlap, require explicit IDs until a fresh, isolated start.
      const key = this.prefix + callerHash;
      db.prepare("DELETE FROM coord_active_ops WHERE caller_key=?").run(key);
      if (
        input.implicit !== false &&
        !db
          .prepare(
            "SELECT 1 FROM coord_ops WHERE substr(op_key,1,?)=? AND caller_hash=? AND status='open' AND op_hash<>?",
          )
          .get(this.prefix.length, this.prefix, callerHash, opHash)
      )
        db.prepare("INSERT INTO coord_active_ops VALUES(?,?,?)").run(
          key,
          opHash,
          now,
        );
      db.exec("COMMIT");
      return { ok: true as const, opHash, startedAt };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  activeOperation(callerHash: string) {
    if (!validHash(callerHash)) return;
    return this.db
      .prepare(
        `SELECT o.op_hash AS opHash, o.started_at AS startedAt
      FROM coord_active_ops a JOIN coord_ops o ON o.op_key = ? || a.op_hash
      WHERE a.caller_key=? AND o.status='open'`,
      )
      .get(this.prefix, this.prefix + callerHash) as
      { opHash: string; startedAt: number } | undefined;
  }

  // Never hold the database write lock while the external CLI is running.
  reserveStart(
    callerHash: string,
    selected: string | undefined,
    dispatchedAt: number,
  ) {
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const opHash = selected ?? this.activeOperation(callerHash)?.opHash;
      const op =
        opHash &&
        db
          .prepare("SELECT started_at,status FROM coord_ops WHERE op_key=?")
          .get(this.prefix + opHash);
      if (
        !opHash ||
        !op ||
        op.status !== "open" ||
        dispatchedAt < Number(op.started_at)
      ) {
        db.exec("ROLLBACK");
        return {
          ok: false as const,
          reason: !opHash
            ? "No active coordinator operation"
            : !op
              ? "Unknown coordinator operation"
              : op.status !== "open"
                ? "Coordinator operation is already closed"
                : "Invalid dispatch timestamp",
        };
      }
      const token = randomUUID();
      db.prepare("INSERT INTO coord_starts VALUES(?,?,?)").run(
        token,
        this.prefix + opHash,
        process.pid,
      );
      db.exec("COMMIT");
      return { ok: true as const, opHash, token };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  releaseStart(token: string) {
    this.db
      .prepare("DELETE FROM coord_starts WHERE token=? AND pid=?")
      .run(token, process.pid);
  }

  // Activation survives restarts and Run changes. A new destination or caller
  // has a separate boundary. PID liveness is a hint only, never a kill target.
  activateObserver(caller: string, now = Date.now()) {
    const key = this.prefix + caller;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO coord_observers(identity,enabled_at) VALUES(?,?)",
      )
      .run(key, now);
    return Number(
      this.db
        .prepare("SELECT enabled_at FROM coord_observers WHERE identity=?")
        .get(key)?.enabled_at,
    );
  }

  observerState(caller: string) {
    const row = this.db
      .prepare("SELECT pid,expires,ready FROM coord_observers WHERE identity=?")
      .get(this.prefix + caller);
    if (!row?.pid || Number(row.expires) <= Date.now()) return "inactive";
    try {
      process.kill(Number(row.pid), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return "inactive";
    }
    return row.ready ? "ready" : "starting";
  }

  stopObserver(caller: string) {
    this.db
      .prepare(
        "UPDATE coord_observers SET owner=NULL,pid=NULL,ready=0,expires=0 WHERE identity=?",
      )
      .run(this.prefix + caller);
  }

  acquireObserver(caller: string) {
    const key = this.prefix + caller,
      owner = randomUUID();
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (this.observerState(caller) !== "inactive") {
        db.exec("ROLLBACK");
        return;
      }
      db.prepare(
        "UPDATE coord_observers SET pid=?,owner=?,expires=?,ready=0 WHERE identity=?",
      ).run(process.pid, owner, Date.now() + 15000, key);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return {
      renew: () =>
        !!db
          .prepare(
            "UPDATE coord_observers SET expires=?,ready=1 WHERE identity=? AND owner=? AND expires>?",
          )
          .run(Date.now() + 15000, key, owner, Date.now()).changes,
      release: () =>
        db
          .prepare(
            "UPDATE coord_observers SET pid=NULL,owner=NULL,expires=0,ready=0 WHERE identity=? AND owner=?",
          )
          .run(key, owner),
    };
  }

  pendingTask(caller: string, runHash: string, taskHash: string) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM coord_dispatches d JOIN coord_ops o ON o.op_key=?||d.op_hash
      WHERE d.dispatch_key=?||d.dispatch_hash AND o.caller_hash=? AND d.run_hash=? AND d.task_hash=? AND d.status='pending'`,
      )
      .get(this.prefix, this.prefix, caller, runHash, taskHash);
  }

  observationPriority(key: string, rejection: string, now: number) {
    if (
      this.db
        .prepare("SELECT 1 FROM coord_rejections WHERE signature=?")
        .get(this.prefix + rejection)
    )
      return;
    const row = this.db
      .prepare(
        "SELECT scope,due,touched FROM coord_observations WHERE task_key=?",
      )
      .get(key);
    if (!row) return 0;
    if (row.scope === this.prefix && Number(row.due) <= now)
      return Number(row.touched);
  }

  // Only hashes survive a restart. A fresh run-current and scoped task list
  // supply the lookup keys again. Pin each task to its first destination.
  claimObservation(key: string, now = Date.now()) {
    if (!validHash(key)) return;
    const owner = randomUUID();
    const row = this.db
      .prepare(
        `
      INSERT INTO coord_observations VALUES(?,?,?,0,?,?)
      ON CONFLICT(task_key) DO UPDATE SET owner=excluded.owner,
        due=excluded.due,touched=excluded.touched
      WHERE scope=excluded.scope AND due<=excluded.touched
      RETURNING attempts`,
      )
      .get(key, this.prefix, owner, now + 60000, now);
    if (!row) return;
    return (complete: boolean, rejection?: string) => {
      if (rejection) {
        // This creator cannot own this projection. Release the global task
        // claim so the true owner can still verify it.
        this.db
          .prepare("INSERT OR REPLACE INTO coord_rejections VALUES(?,?)")
          .run(this.prefix + rejection, Date.now());
        this.db
          .prepare(
            "DELETE FROM coord_observations WHERE task_key=? AND owner=?",
          )
          .run(key, owner);
        return;
      }
      const attempts = Math.min(6, Number(row.attempts) + 1);
      this.db
        .prepare(
          `UPDATE coord_observations SET attempts=?,due=?,owner=NULL
        WHERE task_key=? AND scope=? AND owner=?`,
        )
        .run(
          attempts,
          complete
            ? Number.MAX_SAFE_INTEGER
            : Date.now() + Math.min(60000, 1000 * 2 ** attempts),
          key,
          this.prefix,
          owner,
        );
    };
  }

  // Fold verified evidence inside the binding or settlement transaction.
  // A conflict stays unknown. Never relabel a settled dispatch on replay.
  private observeExecutor(dispatchHash: string, agent?: string) {
    if (agent == null) return;
    const value = executor(agent);
    this.db
      .prepare(
        `UPDATE coord_dispatches SET executor=CASE
      WHEN executor IS NULL OR executor=? THEN ? ELSE 'unknown' END
      WHERE dispatch_key=? AND status='pending'`,
      )
      .run(value, value, this.prefix + dispatchHash);
  }

  // A native task is the real parent. Do not change the caller's implicit
  // operation selection or take ownership from an explicit launch receipt.
  bindTask(input: {
    executor?: string;
    opHash: string;
    callerHash: string;
    runHash: string;
    taskHash: string;
    dispatchHash: string;
    startedAt: number;
    dispatchedAt: number;
  }) {
    const {
      opHash,
      callerHash,
      runHash,
      taskHash,
      dispatchHash,
      startedAt,
      dispatchedAt,
    } = input;
    if (
      ![opHash, callerHash, runHash, taskHash, dispatchHash].every(validHash) ||
      !validTime(startedAt) ||
      !validTime(dispatchedAt) ||
      dispatchedAt < startedAt
    )
      return;
    const db = this.db,
      now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const existing = db
        .prepare("SELECT * FROM coord_dispatches WHERE dispatch_hash=?")
        .all(dispatchHash);
      if (existing.length) {
        const row = existing[0];
        const op = db
          .prepare(
            "SELECT caller_hash,started_at FROM coord_ops WHERE op_key=?",
          )
          .get(this.prefix + row.op_hash);
        if (
          existing.length !== 1 ||
          row.dispatch_key !== this.prefix + dispatchHash ||
          row.run_hash !== runHash ||
          row.task_hash !== taskHash ||
          op?.caller_hash !== callerHash ||
          (row.op_hash === opHash &&
            (row.dispatched_at !== dispatchedAt || op.started_at !== startedAt))
        ) {
          db.exec("ROLLBACK");
          return;
        }
        this.observeExecutor(dispatchHash, input.executor);
        db.exec("COMMIT");
        return { opHash: String(row.op_hash), native: row.op_hash === opHash };
      }
      // A wrapper may be waiting for the very receipt we just observed.
      const launches = db
        .prepare(
          `SELECT pid FROM coord_starts JOIN coord_ops USING(op_key)
        WHERE caller_hash=?`,
        )
        .all(callerHash);
      for (const launch of launches) {
        try {
          process.kill(Number(launch.pid), 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
        }
        db.exec("ROLLBACK");
        return;
      }
      const key = this.prefix + opHash;
      db.prepare(
        `INSERT OR IGNORE INTO coord_ops(op_key,op_hash,caller_hash,started_at,status,touched)
        VALUES(?,?,?,?,'open',?)`,
      ).run(key, opHash, callerHash, startedAt, now);
      if (
        !db
          .prepare(
            "SELECT 1 FROM coord_ops WHERE op_key=? AND caller_hash=? AND started_at=? AND status='open'",
          )
          .get(key, callerHash, startedAt)
      ) {
        db.exec("ROLLBACK");
        return;
      }
      db.prepare(
        `INSERT INTO coord_dispatches(dispatch_key,op_hash,run_hash,task_hash,dispatch_hash,dispatched_at,status,touched)
        VALUES(?,?,?,?,?,?,'pending',?)`,
      ).run(
        this.prefix + dispatchHash,
        opHash,
        runHash,
        taskHash,
        dispatchHash,
        dispatchedAt,
        now,
      );
      this.observeExecutor(dispatchHash, input.executor);
      db.exec("COMMIT");
      return { opHash, native: true };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  hasBoundDispatch(dispatchHash: string, opHash?: string) {
    if (
      !validHash(dispatchHash) ||
      (opHash !== undefined && !validHash(opHash))
    )
      return { ok: false as const, reason: "invalid_input" as const };
    const row = this.db
      .prepare(
        "SELECT op_hash AS opHash, status, dispatched_at AS dispatchedAt FROM coord_dispatches WHERE dispatch_key=?",
      )
      .get(this.prefix + dispatchHash) as
      { opHash: string; status: string; dispatchedAt: number } | undefined;
    if (!row)
      return { ok: false as const, reason: "unknown_dispatch" as const };
    if (opHash !== undefined && row.opHash !== opHash)
      return { ok: false as const, reason: "operation_mismatch" as const };
    return { ok: true as const, ...row };
  }

  bindDispatch(input: {
    executor?: string;
    opHash: string;
    token: string;
    runHash: string;
    taskHash: string;
    dispatchHash: string;
    dispatchedAt: number;
  }) {
    const { opHash, runHash, taskHash, dispatchHash, dispatchedAt } = input;
    if (
      !validHash(opHash) ||
      !validHash(runHash) ||
      !validHash(taskHash) ||
      !validHash(dispatchHash) ||
      !validTime(dispatchedAt)
    )
      return { ok: false as const, reason: "invalid_input" as const };
    const db = this.db;
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !db
          .prepare(
            "DELETE FROM coord_starts WHERE token=? AND op_key=? AND pid=?",
          )
          .run(input.token, this.prefix + opHash, process.pid).changes
      ) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "missing_reservation" as const };
      }
      const op = db
        .prepare("SELECT started_at, status FROM coord_ops WHERE op_key=?")
        .get(this.prefix + opHash) as
        { started_at: number; status: string } | undefined;
      if (!op) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "unknown_operation" as const };
      }
      if (op.status !== "open") {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "operation_closed" as const };
      }
      if (dispatchedAt < op.started_at) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "invalid_timing" as const };
      }
      const existing = db
        .prepare("SELECT 1 FROM coord_dispatches WHERE dispatch_key=?")
        .get(this.prefix + dispatchHash);
      if (existing) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "duplicate_dispatch" as const };
      }
      db.prepare(
        `INSERT INTO coord_dispatches(
          dispatch_key,op_hash,run_hash,task_hash,dispatch_hash,dispatched_at,status,touched
        ) VALUES(?,?,?,?,?,?,?,?)`,
      ).run(
        this.prefix + dispatchHash,
        opHash,
        runHash,
        taskHash,
        dispatchHash,
        dispatchedAt,
        "pending",
        now,
      );
      this.observeExecutor(dispatchHash, input.executor);
      db.prepare("UPDATE coord_ops SET touched=? WHERE op_key=?").run(
        now,
        this.prefix + opHash,
      );
      db.exec("COMMIT");
      return { ok: true as const, opHash };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  settleDispatch(input: {
    executor?: string;
    opHash?: string;
    runHash: string;
    taskHash: string;
    dispatchHash: string;
    outcome: CoordinatorOutcome;
    settlementSource: SettlementSource;
    errorKind?: string;
    settledAt?: number;
  }) {
    const {
      runHash,
      taskHash,
      dispatchHash,
      outcome,
      settlementSource,
      errorKind,
      settledAt = Date.now(),
    } = input;
    if (
      (input.opHash !== undefined && !validHash(input.opHash)) ||
      !validHash(runHash) ||
      !validHash(taskHash) ||
      !validHash(dispatchHash) ||
      !validOutcome(outcome) ||
      !validSource(settlementSource) ||
      (errorKind !== undefined && !/^[a-z][a-z0-9_]{0,31}$/.test(errorKind)) ||
      !validTime(settledAt)
    )
      return { ok: false as const, reason: "invalid_input" as const };
    const db = this.db;
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db
        .prepare("SELECT * FROM coord_dispatches WHERE dispatch_key=?")
        .get(this.prefix + dispatchHash) as
        | {
            op_hash: string;
            run_hash: string;
            task_hash: string;
            dispatched_at: number;
            settled_at: number | null;
            status: string;
            outcome: string | null;
            settlement_source: string | null;
            error_kind: string | null;
          }
        | undefined;
      if (!row) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "unknown_dispatch" as const };
      }
      if (row.run_hash !== runHash || row.task_hash !== taskHash) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "ownership_mismatch" as const };
      }
      if (input.opHash !== undefined && row.op_hash !== input.opHash) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "operation_mismatch" as const };
      }
      if (row.status === "settled") {
        const samePayload =
          row.outcome === outcome &&
          row.settlement_source === settlementSource &&
          (row.error_kind ?? undefined) === errorKind;
        if (
          samePayload &&
          (input.settledAt === undefined || row.settled_at === settledAt)
        ) {
          db.exec("COMMIT");
          return {
            ok: true as const,
            idempotent: true as const,
            opHash: row.op_hash,
            durationMs: (row.settled_at ?? settledAt) - row.dispatched_at,
          };
        }
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "already_settled" as const };
      }
      if (settledAt <= row.dispatched_at) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "invalid_timing" as const };
      }
      const op = db
        .prepare("SELECT started_at FROM coord_ops WHERE op_key=?")
        .get(this.prefix + row.op_hash) as { started_at: number } | undefined;
      if (!op || row.dispatched_at < op.started_at) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "unknown_operation" as const };
      }
      this.observeExecutor(dispatchHash, input.executor);
      // Closing freezes membership, not the lifetime of existing dispatches.
      const settled = db
        .prepare(
          `UPDATE coord_dispatches
         SET status='settled', outcome=?, settlement_source=?, error_kind=?, settled_at=?, touched=?
         WHERE dispatch_key=? RETURNING executor`,
        )
        .get(
          outcome,
          settlementSource,
          errorKind ?? null,
          settledAt,
          now,
          this.prefix + dispatchHash,
        );
      db.prepare(
        `UPDATE coord_ops
         SET max_child_end=MAX(COALESCE(max_child_end, 0), ?), touched=?
         WHERE op_key=?`,
      ).run(settledAt, now, this.prefix + row.op_hash);
      const meta: JobMeta = {
        kind: "worker_dispatch",
        opHash: row.op_hash,
        runHash,
        taskHash,
        dispatchHash,
        settlementSource,
        ...(errorKind ? { errorKind } : {}),
      };
      const insert = db.prepare(
        "INSERT OR IGNORE INTO jobs(pane,start,end,outcome,signal,created,due,meta,executor) VALUES(?,?,?,?,?,?,?,?,?)",
      );
      const metaJson = JSON.stringify(meta);
      for (const signal of ["traces", "metrics"] as const)
        insert.run(
          this.prefix + "wd:" + dispatchHash,
          row.dispatched_at,
          settledAt,
          outcome,
          signal,
          now,
          0,
          metaJson,
          executor(settled?.executor),
        );
      db.exec("COMMIT");
      return {
        ok: true as const,
        idempotent: false as const,
        opHash: row.op_hash,
        durationMs: settledAt - row.dispatched_at,
      };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  endOperation(input: {
    opHash?: string;
    callerHash: string;
    outcome: CoordinatorOutcome;
    endedAt?: number;
    allowPending?: boolean;
    task?: { taskHash: string; runHash: string };
  }) {
    const { callerHash, outcome, allowPending } = input;
    if (
      (input.opHash !== undefined && !validHash(input.opHash)) ||
      !validHash(callerHash) ||
      !validOutcome(outcome) ||
      (input.endedAt !== undefined && !validTime(input.endedAt))
    )
      return { ok: false as const, reason: "invalid_input" as const };
    const db = this.db;
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      const opHash =
        input.opHash ??
        (
          db
            .prepare("SELECT op_hash FROM coord_active_ops WHERE caller_key=?")
            .get(this.prefix + callerHash) as { op_hash: string } | undefined
        )?.op_hash;
      if (!opHash) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "no_active_operation" as const };
      }
      const op = db
        .prepare(
          "SELECT started_at, ended_at, max_child_end, status, outcome FROM coord_ops WHERE op_key=?",
        )
        .get(this.prefix + opHash) as
        | {
            started_at: number;
            ended_at: number | null;
            max_child_end: number | null;
            status: string;
            outcome: string | null;
          }
        | undefined;
      if (!op) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "unknown_operation" as const };
      }
      const pendingCount = (
        db
          .prepare(
            "SELECT count(*) AS n FROM coord_dispatches WHERE substr(dispatch_key,1,?)=? AND op_hash=? AND status='pending'",
          )
          .get(this.prefix.length, this.prefix, opHash) as { n: number }
      ).n;
      const endedAt =
        input.endedAt ??
        Math.max(now, op.max_child_end ?? 0, op.started_at + 1);
      if (op.status === "closed") {
        if (
          op.outcome === outcome &&
          (input.endedAt === undefined || op.ended_at === input.endedAt)
        ) {
          db.exec("COMMIT");
          return {
            ok: true as const,
            idempotent: true as const,
            opHash,
            durationMs: (op.ended_at ?? endedAt) - op.started_at,
            pendingCount,
          };
        }
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "already_closed" as const };
      }
      for (const row of db
        .prepare("SELECT token,pid FROM coord_starts WHERE op_key=?")
        .all(this.prefix + opHash)) {
        try {
          // Signal zero probes liveness without sending a signal.
          process.kill(Number(row.pid), 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            db.prepare("DELETE FROM coord_starts WHERE token=?").run(row.token);
            continue;
          }
        }
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "dispatch_in_progress" as const };
      }
      if (pendingCount > 0 && !allowPending) {
        db.exec("ROLLBACK");
        return {
          ok: false as const,
          reason: "pending_dispatches" as const,
          pendingCount,
        };
      }
      if (
        endedAt <= op.started_at ||
        (op.max_child_end != null && endedAt < op.max_child_end)
      ) {
        db.exec("ROLLBACK");
        return { ok: false as const, reason: "invalid_timing" as const };
      }
      db.prepare(
        "UPDATE coord_ops SET status='closed', outcome=?, ended_at=?, touched=? WHERE op_key=?",
      ).run(outcome, endedAt, now, this.prefix + opHash);
      db.prepare(
        "DELETE FROM coord_active_ops WHERE substr(caller_key,1,?)=? AND op_hash=?",
      ).run(this.prefix.length, this.prefix, opHash);
      const meta: JobMeta = {
        kind: "coordinator_operation",
        ...input.task,
        opHash,
        ...(outcome !== "success" ? { errorKind: outcome } : {}),
      };
      const insert = db.prepare(
        "INSERT OR IGNORE INTO jobs(pane,start,end,outcome,signal,created,due,meta) VALUES(?,?,?,?,?,?,?,?)",
      );
      const metaJson = JSON.stringify(meta);
      for (const signal of ["traces", "metrics"] as const)
        insert.run(
          this.prefix + "op:" + opHash,
          op.started_at,
          endedAt,
          outcome,
          signal,
          now,
          0,
          metaJson,
        );
      db.exec("COMMIT");
      return {
        ok: true as const,
        idempotent: false as const,
        opHash,
        durationMs: endedAt - op.started_at,
        pendingCount,
      };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  coordinatorStatus(callerHash: string) {
    const active = this.activeOperation(callerHash);
    const openOps = (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM coord_ops WHERE substr(op_key,1,?)=? AND status='open'",
        )
        .get(this.prefix.length, this.prefix) as { n: number }
    ).n;
    const pendingDispatches = (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM coord_dispatches WHERE substr(dispatch_key,1,?)=? AND status='pending'",
        )
        .get(this.prefix.length, this.prefix) as { n: number }
    ).n;
    const pendingVerification = this.db
      .prepare(
        "SELECT count(*) AS n FROM coord_observations WHERE scope=? AND due<?",
      )
      .get(this.prefix, Number.MAX_SAFE_INTEGER)?.n;
    const queuedJobs = (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM jobs WHERE dispatch IS NULL AND substr(pane,1,?)=?",
        )
        .get(this.prefix.length, this.prefix) as { n: number }
    ).n;
    return {
      observer: this.observerState(callerHash),
      hasActiveOperation: !!active,
      openOps,
      pendingDispatches,
      pendingVerification,
      queuedJobs,
    };
  }
}
