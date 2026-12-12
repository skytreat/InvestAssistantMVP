import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import {
  migrateToLive,
  publishSnapshot,
  revertSnapshot,
  verifySnapshot,
  type VerifyOptions,
} from '../../src/db/quoteSnapshot.js';

const VERIFY: VerifyOptions = {
  requiredObjects: ['raw_kline_daily', 'raw_symbol_class', 'v_stock_qfq'],
  criticalTables: ['raw_kline_daily', 'raw_symbol_class'],
  minRows: 0,
};

async function withDb(
  filePath: string,
  fn: (conn: Awaited<ReturnType<DuckDBInstance['connect']>>) => Promise<void>,
): Promise<void> {
  const instance = await DuckDBInstance.create(filePath);
  try {
    const conn = await instance.connect();
    try {
      await fn(conn);
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function createMarketDb(filePath: string, latestDate: string, symbols: string[]): Promise<void> {
  await withDb(filePath, async (conn) => {
    await conn.run('CREATE TABLE _meta(key VARCHAR, value VARCHAR)');
    await conn.run('CREATE TABLE raw_adjust_factor(symbol VARCHAR, date DATE, hfq_factor DOUBLE)');
    await conn.run('CREATE TABLE raw_basic_daily(date DATE, symbol VARCHAR, close DOUBLE)');
    await conn.run('CREATE TABLE raw_kline_daily(symbol VARCHAR, date DATE, close DOUBLE)');
    await conn.run('CREATE TABLE raw_symbol_class(symbol VARCHAR, class VARCHAR)');
    await conn.run('CREATE VIEW v_stock_qfq AS SELECT * FROM raw_kline_daily');
    await conn.run('CREATE VIEW v_etf_qfq AS SELECT * FROM raw_kline_daily');
    for (const symbol of symbols) {
      await conn.run(`INSERT INTO raw_kline_daily VALUES ('${symbol}', DATE '${latestDate}', 10.5)`);
      await conn.run(`INSERT INTO raw_symbol_class VALUES ('${symbol}', 'stock')`);
    }
  });
}

async function appendBars(filePath: string, date: string, symbols: string[]): Promise<void> {
  await withDb(filePath, async (conn) => {
    for (const symbol of symbols) {
      await conn.run(`INSERT INTO raw_kline_daily VALUES ('${symbol}', DATE '${date}', 11.2)`);
    }
  });
}

function serveMaxDate(servePath: string): Promise<string | null> {
  return verifySnapshot(servePath, { ...VERIFY, requiredObjects: [], criticalTables: [] }).then(
    (result) => result.metrics.maxDate ?? null,
  );
}

describe('quotes 只读快照发布（ADR-034 T162）', () => {
  let dir: string;
  let livePath: string;
  let servePath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invest-quote-snapshot-'));
    livePath = path.join(dir, 'quotes.live.duckdb');
    servePath = path.join(dir, 'quotes.duckdb');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('verify 通过完整结构门（表/视图/日期/非空/无重复）', async () => {
    await createMarketDb(livePath, '2026-12-11', ['sh600000', 'sh600001']);
    const result = await verifySnapshot(livePath, { ...VERIFY, expectDate: '2026-12-11' });
    expect(result.ok).toBe(true);
    expect(result.metrics.maxDate).toBe('2026-12-11');
    expect(result.metrics.rows).toBe(2);
  });

  it('缺少必需对象 / 日期不符 / 当日重复都会失败', async () => {
    await createMarketDb(livePath, '2026-12-11', ['sh600000']);
    const missing = await verifySnapshot(livePath, {
      ...VERIFY,
      requiredObjects: [...(VERIFY.requiredObjects ?? []), 'does_not_exist'],
    });
    expect(missing.ok).toBe(false);

    const wrongDate = await verifySnapshot(livePath, { ...VERIFY, expectDate: '2026-12-12' });
    expect(wrongDate.ok).toBe(false);

    await appendBars(livePath, '2026-12-11', ['sh600000']);
    const duplicate = await verifySnapshot(livePath, VERIFY);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.checks.find((c) => c.name === 'no-duplicate-symbol')?.ok).toBe(false);
  });

  it('publish 原子替换并写代际；二次发布保留 .prev；revert 回到上一版', async () => {
    await createMarketDb(livePath, '2026-12-11', ['sh600000', 'sh600001']);

    const first = await publishSnapshot({ livePath, servePath, verify: VERIFY });
    expect(first.maxDate).toBe('2026-12-11');
    expect(fs.existsSync(servePath)).toBe(true);
    expect(fs.existsSync(`${servePath}.wal`)).toBe(false);
    expect(fs.existsSync(`${servePath}.prev`)).toBe(false);
    const generationPath = path.join(dir, '.quotes-generation');
    const marker = JSON.parse(fs.readFileSync(generationPath, 'utf8')) as { maxDate: string };
    expect(marker.maxDate).toBe('2026-12-11');
    expect(await serveMaxDate(servePath)).toBe('2026-12-11');

    await appendBars(livePath, '2026-12-12', ['sh600002']);
    const second = await publishSnapshot({ livePath, servePath, verify: VERIFY });
    expect(second.maxDate).toBe('2026-12-12');
    expect(fs.existsSync(`${servePath}.prev`)).toBe(true);
    expect(await serveMaxDate(servePath)).toBe('2026-12-12');

    const reverted = await revertSnapshot({ servePath });
    expect(reverted.generation).toBeTruthy();
    expect(await serveMaxDate(servePath)).toBe('2026-12-11');
    const revertedMarker = JSON.parse(fs.readFileSync(generationPath, 'utf8')) as { kind: string };
    expect(revertedMarker.kind).toBe('revert');
  });

  it('结构门失败时不替换旧快照', async () => {
    await createMarketDb(livePath, '2026-12-11', ['sh600000']);
    await appendBars(livePath, '2026-12-11', ['sh600000']);

    await expect(publishSnapshot({ livePath, servePath, verify: VERIFY })).rejects.toThrow(/结构校验失败/);
    expect(fs.existsSync(servePath)).toBe(false);
  });

  it('T166 发布后探测失败自动回退 .prev，并写 revert 代际与防抖状态', async () => {
    await createMarketDb(livePath, '2026-12-11', ['sh600000']);
    await publishSnapshot({ livePath, servePath, verify: VERIFY });

    await appendBars(livePath, '2026-12-12', ['sh600001']);
    await expect(
      publishSnapshot({
        livePath,
        servePath,
        verify: VERIFY,
        autoRevert: true,
        postProbe: async () => ({
          ok: false,
          checks: [{ name: 'open', ok: false, detail: 'injected failure' }],
          metrics: {},
        }),
      }),
    ).rejects.toThrow(/已自动回退/);

    expect(await serveMaxDate(servePath)).toBe('2026-12-11');
    const marker = JSON.parse(fs.readFileSync(path.join(dir, '.quotes-generation'), 'utf8')) as {
      kind: string;
    };
    expect(marker.kind).toBe('revert');
    expect(fs.existsSync(path.join(dir, '.quotes-autorevert.json'))).toBe(true);
  });

  it('T166 自动回退冷却期内不重复回退，保留现场并抛错', async () => {
    await createMarketDb(livePath, '2026-12-11', ['sh600000']);
    await publishSnapshot({ livePath, servePath, verify: VERIFY });

    fs.writeFileSync(
      path.join(dir, '.quotes-autorevert.json'),
      JSON.stringify({ lastAutoRevertAt: new Date().toISOString(), reason: 'seed' }),
    );
    await appendBars(livePath, '2026-12-12', ['sh600001']);
    await expect(
      publishSnapshot({
        livePath,
        servePath,
        verify: VERIFY,
        autoRevert: true,
        postProbe: async () => ({
          ok: false,
          checks: [{ name: 'open', ok: false, detail: 'injected failure' }],
          metrics: {},
        }),
      }),
    ).rejects.toThrow(/冷却期/);

    // 未回退：serve 仍是本次的新快照，等待人工处理。
    expect(await serveMaxDate(servePath)).toBe('2026-12-12');
  });

  it('migrate 从现有库派生 live，且拒绝覆盖已存在的 live', async () => {
    await createMarketDb(servePath, '2026-12-11', ['sh600000', 'sh600001']);
    const result = await migrateToLive(servePath, livePath, { verify: VERIFY });
    expect(result.maxDate).toBe('2026-12-11');
    expect(result.rows).toBe(2);
    expect(fs.existsSync(livePath)).toBe(true);
    await expect(migrateToLive(servePath, livePath, { verify: VERIFY })).rejects.toThrow(/live 已存在/);
  });
});
