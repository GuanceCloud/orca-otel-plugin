import type { Hint } from "./hooks.ts";
import { executor, type Observation } from "./source.ts";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Change, Interval } from "./activity.ts";
import type { Signal } from "./export.ts";

const retention = 7 * 86400000;
export const maxRetries = 3;
export type Job = Interval & {
  executor?: string;
  task?: string;
  launched?: number;
  inputKind?: string;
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
  PRAGMA busy_timeout=150; PRAGMA secure_delete=ON;
  CREATE TABLE IF NOT EXISTS panes(pane TEXT PRIMARY KEY, last INTEGER, start INTEGER, touched INTEGER);
  CREATE TABLE IF NOT EXISTS jobs(pane TEXT,start INTEGER,end INTEGER,outcome TEXT,signal TEXT,
    tries INTEGER DEFAULT 0, due INTEGER DEFAULT 0, owner TEXT, created INTEGER,
    PRIMARY KEY(pane,start,signal));
  CREATE INDEX IF NOT EXISTS due_idx ON jobs(due);
  `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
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
  prune() {
    const before = Date.now() - retention;
    this.db.prepare("DELETE FROM jobs WHERE created<?").run(before);
    this.db.prepare("DELETE FROM panes WHERE touched<?").run(before);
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
            for (const signal of ["traces", "metrics"])
              insert.run(
                e.pane,
                start,
                e.at,
                e.outcome,
                signal,
                Date.now(),
                queued ? Date.now() + 150 : 0,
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
}
