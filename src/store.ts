import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Change, Interval } from "./activity.ts";
import type { Signal } from "./export.ts";

const retention = 7 * 86400000;
export const maxRetries = 3;
export type Job = Interval & { signal: Signal; tries: number; owner: string };
export class Store {
  db: DatabaseSync;
  private prefix: string;
  constructor(file: string, scope: string) {
    this.prefix = scope + ":";

    this.db = new DatabaseSync(file);
    this.db.exec(`
  PRAGMA busy_timeout=150;
  CREATE TABLE IF NOT EXISTS panes(pane TEXT PRIMARY KEY, last INTEGER, start INTEGER, touched INTEGER);
  CREATE TABLE IF NOT EXISTS jobs(pane TEXT,start INTEGER,end INTEGER,outcome TEXT,signal TEXT,
    tries INTEGER DEFAULT 0, due INTEGER DEFAULT 0, owner TEXT, created INTEGER,
    PRIMARY KEY(pane,start,signal));
  CREATE INDEX IF NOT EXISTS due_idx ON jobs(due);
  `);
    this.prune();
  }
  prune() {
    const before = Date.now() - retention;
    this.db.prepare("DELETE FROM jobs WHERE created<?").run(before);
    this.db.prepare("DELETE FROM panes WHERE touched<?").run(before);
  }
  record(change: Change) {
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
            const insert = db.prepare(
              "INSERT OR IGNORE INTO jobs(pane,start,end,outcome,signal,created) VALUES (?,?,?,?,?,?)",
            );
            for (const signal of ["traces", "metrics"])
              insert.run(e.pane, start, e.at, e.outcome, signal, Date.now());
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
    SELECT rowid FROM jobs WHERE (due<=? OR (tries>${maxRetries} AND owner IS NULL)) AND substr(pane,1,?)=? ORDER BY due,rowid LIMIT 1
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
