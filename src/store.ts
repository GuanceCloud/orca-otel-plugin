import type { Dispatch } from "./dispatch.ts";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { hash, type Change, type Interval } from "./activity.ts";
import type { Signal } from "./export.ts";

const retention = 7 * 86400000;
export const maxRetries = 3;
export type Job = Interval & {
  worker?: Dispatch["worker"];
  executor?: string;
  signal: Signal;
  tries: number;
  owner: string;
};
export class Store {
  db: DatabaseSync;
  private prefix: string;
  constructor(file: string, scope: string) {
    this.prefix = scope + ":";

    this.db = new DatabaseSync(file);
    this.db.exec(`
  PRAGMA busy_timeout=150;
  PRAGMA secure_delete=ON;
  CREATE TABLE IF NOT EXISTS panes(pane TEXT PRIMARY KEY, last INTEGER, start INTEGER, touched INTEGER);
  CREATE TABLE IF NOT EXISTS jobs(pane TEXT,start INTEGER,end INTEGER,outcome TEXT,signal TEXT,
    tries INTEGER DEFAULT 0, due INTEGER DEFAULT 0, owner TEXT, created INTEGER,
    PRIMARY KEY(pane,start,signal));
  CREATE TABLE IF NOT EXISTS dispatches(id TEXT PRIMARY KEY,trace TEXT,span TEXT);
  CREATE TABLE IF NOT EXISTS discovery(destination TEXT PRIMARY KEY,since INTEGER);
  CREATE TABLE IF NOT EXISTS worker_queues(destination TEXT,queue TEXT PRIMARY KEY);
  CREATE INDEX IF NOT EXISTS due_idx ON jobs(due);
  `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM pragma_table_info('jobs') WHERE name='executor'",
          )
          .get()
      )
        this.db.exec("ALTER TABLE jobs ADD COLUMN executor TEXT");
      if (
        !this.db
          .prepare(
            "SELECT 1 FROM pragma_table_info('jobs') WHERE name='dispatch'",
          )
          .get()
      )
        this.db.exec("ALTER TABLE jobs ADD COLUMN dispatch TEXT");
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.prune();
  }
  prune() {
    const before = Date.now() - retention;
    this.db.prepare("DELETE FROM jobs WHERE created<?").run(before);
    this.db.prepare("DELETE FROM panes WHERE touched<?").run(before);
  }
  discoveryStart() {
    this.db
      .prepare("INSERT OR IGNORE INTO discovery VALUES(?,?)")
      .run(this.prefix, Date.now());
    return this.db
      .prepare("SELECT since FROM discovery WHERE destination=?")
      .get(this.prefix)!.since as number;
  }
  // Preserve the queue keys, leases and completed-dispatch ledger from v0.1.2.
  workerQueue(run: string) {
    return hash("worker", this.prefix.slice(0, -1), run);
  }
  register(run: string) {
    const queue = this.workerQueue(run);
    this.db
      .prepare("INSERT OR IGNORE INTO worker_queues VALUES(?,?)")
      .run(this.prefix, queue + ":");
    return queue;
  }
  dispatched(id: string, run?: string) {
    return this.db
      .prepare(
        "SELECT trace AS traceId,span AS spanId FROM dispatches WHERE id=?",
      )
      .get((run ? this.workerQueue(run) + ":" : this.prefix) + id) as
      { traceId: string; spanId: string } | undefined;
  }
  enqueue(d: Dispatch, run?: string) {
    const id = (run ? this.register(run) + ":" : this.prefix) + d.pane;
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = db
        .prepare("INSERT OR IGNORE INTO dispatches VALUES(?,?,?)")
        .run(id, d.worker.traceId, d.worker.spanId);
      if (inserted.changes) {
        const insert = db.prepare(
          "INSERT INTO jobs(pane,start,end,outcome,signal,created,dispatch) VALUES(?,?,?,?,?,?,?)",
        );
        for (const signal of ["traces", "metrics"]) {
          const worker =
            signal === "traces"
              ? d.worker
              : { ...d.worker, input: undefined, output: undefined };
          insert.run(
            id,
            d.start,
            d.end,
            d.outcome,
            signal,
            Date.now(),
            JSON.stringify(worker),
          );
        }
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  stripContent(allowedScope?: string) {
    this.db
      .prepare(
        `UPDATE jobs SET dispatch=json_remove(dispatch,'$.input','$.output')
         WHERE dispatch IS NOT NULL AND (? IS NULL OR substr(pane,1,instr(pane,':')-1)<>?)
         AND (json_type(dispatch,'$.input') IS NOT NULL OR json_type(dispatch,'$.output') IS NOT NULL)`,
      )
      .run(allowedScope ?? null, allowedScope ?? null);
  }
  record(change: Change, resolving = false) {
    let queued: number | undefined;
    const e = { ...change, pane: this.prefix + change.pane };
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const previous = db
        .prepare("SELECT last,start FROM panes WHERE pane=?")
        .get(e.pane) as { last: number; start: number | null } | undefined;
      if (!previous || e.at > previous.last) {
        let start = previous?.start ?? null;
        if (e.state === "working") start ??= e.at;
        if (e.state === "done") {
          if (start && e.outcome) {
            queued = start;
            const insert = db.prepare(
              "INSERT OR IGNORE INTO jobs(pane,start,end,outcome,signal,created,due) VALUES (?,?,?,?,?,?,?)",
            );
            for (const signal of ["traces", "metrics"])
              insert.run(
                e.pane,
                start,
                e.at,
                e.outcome,
                signal,
                Date.now(),
                resolving ? Date.now() + 150 : 0,
              );
          }
          start = null;
        }
        db.prepare("INSERT OR REPLACE INTO panes VALUES(?,?,?,?)").run(
          e.pane,
          e.at,
          start,
          Date.now(),
        );
      }
      db.exec("COMMIT");
      return queued;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  // Never relabel a pair after either job could have been claimed.
  identify(pane: string, start: number, executor: string) {
    this.db
      .prepare(
        `UPDATE jobs SET executor=?, due=0 WHERE pane=? AND start=?
      AND 2=(SELECT count(*) FROM jobs WHERE pane=? AND start=? AND tries=0 AND owner IS NULL AND executor IS NULL)`,
      )
      .run(executor, this.prefix + pane, start, this.prefix + pane, start);
  }
  // A single atomic update acquires a lease. No transaction remains open during HTTP.
  claim(now = Date.now()) {
    const job = this.db
      .prepare(
        `UPDATE jobs SET owner=?,due=? WHERE rowid=(
    SELECT rowid FROM jobs WHERE (due<=? OR (tries>${maxRetries} AND owner IS NULL)) AND
      (substr(pane,1,?)=? OR substr(pane,1,instr(pane,':')) IN
       (SELECT queue FROM worker_queues WHERE destination=?)) ORDER BY due,rowid LIMIT 1
  ) RETURNING *`,
      )
      .get(
        randomUUID(),
        now + 30000,
        now,
        this.prefix.length,
        this.prefix,
        this.prefix,
      ) as Job | undefined;
    if (job) {
      job.pane = job.pane.slice(job.pane.indexOf(":") + 1);
      const raw = (job as Job & { dispatch?: string }).dispatch;
      if (raw) job.worker = JSON.parse(raw);
    }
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
}
