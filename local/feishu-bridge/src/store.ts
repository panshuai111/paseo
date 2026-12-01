import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Inbound } from "./message.js";

export type Stage =
  | "received"
  | "controlling"
  | "planning"
  | "planned"
  | "launching"
  | "waiting"
  | "summarizing"
  | "delivering"
  | "attention"
  | "done";
export interface Plan {
  action: "reply" | "dispatch" | "followup" | "status" | "stop";
  taskId: string;
  cwd: string;
  title: string;
  prompt: string;
  reply: string;
}
export interface Job {
  id: string;
  route: string;
  source: Inbound;
  stage: Stage;
  dispatcherId: string;
  privateAgentId?: string;
  plan?: Plan;
  taskId?: string;
  result?: string;
  reply?: string;
  error?: string;
}
export interface Route {
  key: string;
  dispatcherId: string;
  generation: number;
  source?: Inbound;
}
export interface Task {
  id: string;
  route: string;
  agentId: string;
  cwd: string;
  title: string;
  state: string;
  result?: string;
}
export interface Delivery {
  id: string;
  source: Inbound;
  text: string;
  sent: boolean;
  attempts: number;
}

export class Store {
  private readonly db: DatabaseSync;
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(kind,id));",
    );
    if (file !== ":memory:") chmodSync(file, 0o600);
  }
  get<T>(kind: string, id: string): T | undefined {
    const row = this.db.prepare("SELECT payload FROM records WHERE kind=? AND id=?").get(kind, id);
    return row ? (JSON.parse(String(row.payload)) as T) : undefined;
  }
  put<T extends { id: string } | Route>(kind: string, value: T): void {
    const id = "id" in value ? value.id : value.key;
    this.db
      .prepare(
        "INSERT INTO records(kind,id,payload) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload",
      )
      .run(kind, id, JSON.stringify(value));
  }
  all<T>(kind: string): T[] {
    return this.db
      .prepare("SELECT payload FROM records WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((row) => JSON.parse(String(row.payload)) as T);
  }
  accept(job: Job): boolean {
    return (
      Number(
        this.db
          .prepare("INSERT OR IGNORE INTO records(kind,id,payload) VALUES('job',?,?)")
          .run(job.id, JSON.stringify(job)).changes,
      ) === 1
    );
  }
  tasks(route: string): Task[] {
    return this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='task' AND json_extract(payload,'$.route')=? ORDER BY rowid",
      )
      .all(route)
      .map((row) => JSON.parse(String(row.payload)) as Task);
  }
  pendingJobs(): Job[] {
    return this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='job' AND json_extract(payload,'$.stage') NOT IN ('done','attention') ORDER BY rowid",
      )
      .all()
      .map((row) => JSON.parse(String(row.payload)) as Job);
  }
  pendingDeliveries(): Delivery[] {
    return this.db
      .prepare(
        "SELECT payload FROM records WHERE kind='delivery' AND json_extract(payload,'$.sent')=0 ORDER BY rowid LIMIT 100",
      )
      .all()
      .map((row) => JSON.parse(String(row.payload)) as Delivery);
  }
  counts(): Record<string, number> {
    return Object.fromEntries(
      this.db
        .prepare(
          "SELECT json_extract(payload,'$.stage') AS stage,count(*) AS n FROM records WHERE kind='job' GROUP BY stage",
        )
        .all()
        .map((row) => [String(row.stage), Number(row.n)]),
    );
  }
  delivery(id: string, source: Inbound, text: string): void {
    if (!this.get("delivery", id))
      this.put("delivery", { id, source, text, sent: false, attempts: 0 } satisfies Delivery);
  }
  close(): void {
    this.db.close();
  }
}
