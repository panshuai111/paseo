import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
export class Store {
  db;
  constructor(file) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(kind,id));",
    );
    if (file !== ":memory:") chmodSync(file, 0o600);
  }
  get(kind, id) {
    const row = this.db.prepare("SELECT payload FROM records WHERE kind=? AND id=?").get(kind, id);
    return row ? JSON.parse(String(row.payload)) : undefined;
  }
  put(kind, value) {
    const id = "id" in value ? value.id : value.key;
    this.db
      .prepare(
        "INSERT INTO records(kind,id,payload) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload",
      )
      .run(kind, id, JSON.stringify(value));
  }
  delete(kind, id) {
    this.db.prepare("DELETE FROM records WHERE kind=? AND id=?").run(kind, id);
  }
  transaction(write) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  all(kind) {
    return this.db
      .prepare("SELECT payload FROM records WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((row) => JSON.parse(String(row.payload)));
  }
  insert(kind, value) {
    this.db
      .prepare("INSERT OR IGNORE INTO records(kind,id,payload) VALUES(?,?,?)")
      .run(kind, value.id, JSON.stringify(value));
  }
  pendingCompletedTurns(now) {
    return this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='completed-turn' AND json_extract(payload,'$.done')=0 AND coalesce(json_extract(payload,'$.retryAt'),0)<=? ORDER BY rowid LIMIT 10",
      )
      .all(now)
      .map((row) => JSON.parse(String(row.payload)));
  }
  accept(job) {
    return (
      Number(
        this.db
          .prepare("INSERT OR IGNORE INTO records(kind,id,payload) VALUES('job',?,?)")
          .run(job.id, JSON.stringify(job)).changes,
      ) === 1
    );
  }
  tasks(route) {
    return this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='task' AND json_extract(payload,'$.route')=? ORDER BY rowid",
      )
      .all(route)
      .map((row) => JSON.parse(String(row.payload)));
  }
  pendingJobs() {
    return this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='job' AND json_extract(payload,'$.stage') NOT IN ('done','attention') ORDER BY rowid",
      )
      .all()
      .map((row) => JSON.parse(String(row.payload)));
  }
  pendingTaskRuns() {
    return this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='task-run' AND json_extract(payload,'$.stage') <> 'done' ORDER BY rowid",
      )
      .all()
      .map((row) => JSON.parse(String(row.payload)));
  }
  pendingDeliveries() {
    return this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='delivery' AND json_extract(payload,'$.sent')=0 ORDER BY rowid LIMIT 100",
      )
      .all()
      .map((row) => JSON.parse(String(row.payload)));
  }
  counts() {
    return Object.fromEntries(
      this.db
        .prepare(
          "SELECT json_extract(payload,'$.stage') AS stage,count(*) AS n FROM records WHERE kind='job' GROUP BY stage",
        )
        .all()
        .map((row) => [String(row.stage), Number(row.n)]),
    );
  }
  delivery(id, source, text) {
    if (source.replyInFeishu !== false && !this.get("delivery", id))
      this.put("delivery", { id, source, text, sent: false, attempts: 0 });
  }
  close() {
    this.db.close();
  }
}
