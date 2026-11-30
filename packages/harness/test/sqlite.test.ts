import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { Database } from "bun:sqlite";

import { openReadonlySqlite } from "@niwa-labs/harness";

function createTestDir(): string {
  return mkdtempSync(join(tmpdir(), "niwa-harness-sqlite-"));
}

test("openReadonlySqlite reads a standard database without allowing writes", () => {
  const dir = createTestDir();
  const path = join(dir, "standard.db");
  try {
    const writer = new Database(path);
    writer.run("create table notes (id integer primary key, body text)");
    writer.run("insert into notes (body) values ('hello')");
    writer.close();

    const reader = openReadonlySqlite(path);
    try {
      expect(reader.query("select body from notes").all()).toEqual([{ body: "hello" }]);
      expect(() => reader.run("insert into notes (body) values ('nope')")).toThrow();
    } finally {
      reader.close();
    }

    // Relative paths also work cleanly.
    const relReader = openReadonlySqlite(relative(process.cwd(), path));
    try {
      expect(relReader.query("select body from notes").all()).toEqual([{ body: "hello" }]);
    } finally {
      relReader.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openReadonlySqlite falls back to immutable mode for a cleanly closed WAL database without sidecars", () => {
  const dir = createTestDir();
  const path = join(dir, "wal.db");
  try {
    const writer = new Database(path);
    writer.run("pragma journal_mode = WAL");
    writer.run("create table notes (id integer primary key, body text)");
    writer.run("insert into notes (body) values ('checkpointed')");
    writer.run("pragma wal_checkpoint(TRUNCATE)");
    writer.close();
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });

    expect(existsSync(path)).toBe(true);
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(existsSync(`${path}-shm`)).toBe(false);

    // A read-only directory prevents SQLite from creating a `-shm` sidecar, reproducing SQLITE_CANTOPEN.
    chmodSync(dir, 0o555);
    expect(() => {
      const raw = new Database(path, { readonly: true });
      try {
        raw.query("select 1 from sqlite_master limit 1").get();
      } finally {
        raw.close();
      }
    }).toThrow();

    const reader = openReadonlySqlite(path);
    try {
      expect(reader.query("select body from notes").all()).toEqual([{ body: "checkpointed" }]);
      expect(existsSync(`${path}-shm`)).toBe(false);
    } finally {
      reader.close();
    }
  } finally {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openReadonlySqlite does not fall back to immutable mode when a WAL sidecar exists", () => {
  const dir = createTestDir();
  const path = join(dir, "wal-sidecar.db");
  try {
    const writer = new Database(path);
    writer.run("pragma journal_mode = WAL");
    writer.run("create table notes (id integer primary key, body text)");
    writer.run("insert into notes (body) values ('live')");
    writer.run("pragma wal_checkpoint(TRUNCATE)");
    writer.close();
    rmSync(`${path}-shm`, { force: true });

    // Keep a -wal sidecar without -shm in a read-only directory so SQLite cannot create -shm.
    writeFileSync(`${path}-wal`, "");
    chmodSync(dir, 0o555);

    expect(() => openReadonlySqlite(path)).toThrow();
  } finally {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openReadonlySqlite throws when the database file does not exist", () => {
  const dir = createTestDir();
  try {
    expect(() => openReadonlySqlite(join(dir, "missing.db"))).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
