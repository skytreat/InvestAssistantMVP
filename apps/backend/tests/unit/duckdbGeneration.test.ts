import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import {
  closeDuckDBInstance,
  isDuckDBWriting,
  queryDuckDB,
  startDuckDBGenerationWatcher,
  stopDuckDBGenerationWatcher,
  stopDuckDBWriteSentinelWatcher,
  syncDuckDBWriteSentinel,
} from '../../src/db/duckdb.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invest-generation-'));
const SERVE = path.join(tmpDir, 'quotes.duckdb');
const GENERATION = path.join(tmpDir, '.quotes-generation');
const SENTINEL = path.join(tmpDir, '.tdx2db-writing');

const original = {
  duckdbPath: process.env.DUCKDB_PATH,
  generation: process.env.DUCKDB_GENERATION_FILE,
  sentinel: process.env.TDX2DB_WRITE_SENTINEL,
  snapshot: process.env.QUOTES_SNAPSHOT_MODE,
};

async function createValueDb(filePath: string, value: number): Promise<void> {
  const instance = await DuckDBInstance.create(filePath);
  try {
    const conn = await instance.connect();
    try {
      await conn.run('CREATE TABLE t(v INTEGER)');
      await conn.run(`INSERT INTO t VALUES (${value})`);
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function waitForValue(expected: number, timeoutMs = 3_000): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  let last: number | null = null;
  while (Date.now() < deadline) {
    try {
      const rows = await queryDuckDB<{ v: number }>('SELECT v FROM t');
      last = Number(rows[0]?.v);
      if (last === expected) return last;
    } catch {
      // 代际切换瞬间可能正关闭 instance，重试即可
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return last;
}

beforeAll(async () => {
  await createValueDb(SERVE, 1);
});

beforeEach(async () => {
  // setup.ts 的 env 守卫会在每个用例后还原 DUCKDB_PATH，故这里每次重新指向临时库。
  process.env.DUCKDB_PATH = SERVE;
  process.env.DUCKDB_GENERATION_FILE = GENERATION;
  process.env.TDX2DB_WRITE_SENTINEL = SENTINEL;
  process.env.QUOTES_SNAPSHOT_MODE = '1';
  await closeDuckDBInstance();
  fs.rmSync(SENTINEL, { force: true });
});

afterAll(async () => {
  stopDuckDBGenerationWatcher();
  stopDuckDBWriteSentinelWatcher();
  await closeDuckDBInstance();
  for (const [key, value] of [
    ['DUCKDB_PATH', original.duckdbPath],
    ['DUCKDB_GENERATION_FILE', original.generation],
    ['TDX2DB_WRITE_SENTINEL', original.sentinel],
    ['QUOTES_SNAPSHOT_MODE', original.snapshot],
  ] as const) {
    if (value !== undefined) process.env[key] = value;
    else delete process.env[key];
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('DuckDB 快照代际重载（ADR-034 T163）', () => {
  it('代际标记变化后释放旧 instance，下一次查询读到新快照', async () => {
    expect(Number((await queryDuckDB<{ v: number }>('SELECT v FROM t'))[0]?.v)).toBe(1);

    startDuckDBGenerationWatcher(10);
    startDuckDBGenerationWatcher(10); // 幂等

    const next = path.join(tmpDir, 'quotes.next.duckdb');
    await createValueDb(next, 2);
    fs.renameSync(next, SERVE);
    fs.writeFileSync(GENERATION, `${JSON.stringify({ maxDate: '2026-12-12' })}\n`);

    expect(await waitForValue(2)).toBe(2);
  });

  it('快照模式：哨兵存在时 isDuckDBWriting=true，但读查询仍走 serve 快照', async () => {
    await queryDuckDB<{ v: number }>('SELECT v FROM t');

    fs.writeFileSync(SENTINEL, '');
    await syncDuckDBWriteSentinel();
    expect(isDuckDBWriting()).toBe(true);

    const rows = await queryDuckDB<{ v: number }>('SELECT v FROM t');
    expect(rows).toHaveLength(1);

    fs.rmSync(SENTINEL, { force: true });
    await syncDuckDBWriteSentinel();
    expect(isDuckDBWriting()).toBe(false);
  });
});
