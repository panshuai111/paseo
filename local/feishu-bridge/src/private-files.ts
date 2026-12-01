import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export function writePrivate(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
  chmodSync(file, 0o600);
}

export function updateEnvironment(current: string, updates: Record<string, string>): string {
  const lines = current.split("\n").filter((line) => {
    const key = line.split("=", 1)[0]?.trim();
    return !key || !(key in updates);
  });
  return `${lines.join("\n").trimEnd()}\n${Object.entries(updates)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join("\n")}\n`;
}
