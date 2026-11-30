/**
 * 券商导入确认路由 —— 未知标的"弹窗选择跳过"契约
 *
 * 存在性判定源 = DuckDB raw_symbol_class（mock 控制）；symbol_dict 只做名称补全。
 * confirm / confirm-batch：检测到未知标的时返回 200 + pending_unknown_assets，
 *   不再整批拒绝；前端据此弹窗让用户选择跳过哪些代码。
 * confirm-final：携带 skipUnknownAssetCodes 完成落盘，跳过代码对应行被过滤。
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// mock DuckDB raw_symbol_class（存在性判定源）
const { queryDuckDBMock } = vi.hoisted(() => ({
  queryDuckDBMock: vi.fn(async (_sql: string, _params?: unknown[]) => [] as Array<{ symbol: string }>),
}));
vi.mock('../../src/db/duckdb.js', () => ({ queryDuckDB: queryDuckDBMock }));

import { createTestApp, cleanupIntegrationTest } from './_helpers.js';
import type { TestAppBundle } from './_helpers.js';
import { signToken } from '../../src/services/auth.js';
import { parseBrokerFile } from '../../src/services/broker/brokerParser.js';
import { normalizeBrokerRow } from '../../src/services/broker/brokerImport.js';

let bundle: TestAppBundle;
const FIX = path.resolve(__dirname, '../../../../tests/fixtures/broker-samples');
const FILE_A = '2026-10-20-国泰股票成交.xlsx';
const FILE_B = '20261020_华宝交割单.xls';

function filePayload(name: string) {
  const buffer = fs.readFileSync(path.join(FIX, name));
  return { filename: name, fileBase64: buffer.toString('base64') };
}

async function codesOf(name: string): Promise<string[]> {
  const buffer = fs.readFileSync(path.join(FIX, name));
  const parse = await parseBrokerFile({ buffer, filename: name });
  expect(parse.ok).toBe(true);
  return [
    ...new Set(
      parse.rows
        .map((row) => normalizeBrokerRow(parse, row).asset_code)
        .filter((c): c is string => typeof c === 'string' && c.length > 0),
    ),
  ];
}

function seedDict(codes: string[]): void {
  const ins = bundle.db.db.prepare(
    `INSERT OR REPLACE INTO symbol_dict (symbol, code6, name, pinyin, market, asset_class)
     VALUES (?, ?, '', '', ?, 'risk')`,
  );
  for (const code of codes) ins.run(code, code.replace(/^[a-z]+/i, ''), code.slice(0, 2));
}

function clearAll(): void {
  bundle.db.db.prepare('DELETE FROM broker_trade_record').run();
  bundle.db.db.prepare('DELETE FROM broker_import_batch').run();
  bundle.db.db.prepare('DELETE FROM symbol_dict').run();
}

beforeAll(async () => {
  bundle = await createTestApp();
});

afterAll(async () => {
  await bundle.app.close().catch(() => {});
  cleanupIntegrationTest();
});

function authHeaders() {
  return { authorization: `Bearer ${bundle.adminToken}` };
}

describe('broker-import confirm · 未知标的弹窗选择跳过', () => {
  it('单文件 confirm 含未知标的 → 200 + pending_unknown_assets，不落盘', async () => {
    const codesB = await codesOf(FILE_B);
    expect(codesB.length).toBeGreaterThan(0);
    const unknown = codesB[codesB.length - 1];
    // 存在性判定源 = DuckDB raw_symbol_class：只放行除 unknown 外的 code
    clearAll();
    seedDict(codesB.filter((c) => c !== unknown));
    queryDuckDBMock.mockResolvedValue(codesB.filter((c) => c !== unknown).map((c) => ({ symbol: c })));

    const single = await bundle.app.inject({
      method: 'POST',
      url: '/api/broker-import/confirm',
      headers: authHeaders(),
      payload: { brokerCode: '国泰', ...filePayload(FILE_B) },
    });
    expect(single.statusCode).toBe(200);
    const body = JSON.parse(single.body);
    expect(body.data.pending_unknown_assets).toBeDefined();
    expect(body.data.pending_unknown_assets.length).toBeGreaterThan(0);
    expect(body.data.pending_unknown_assets[0].assetCodes).toContain(unknown);

    // 未落盘
    const counts = bundle.db.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM broker_import_batch WHERE user_id = ?) AS batches,
           (SELECT COUNT(*) FROM broker_trade_record WHERE user_id = ? AND is_deleted = 0) AS facts`,
      )
      .get(bundle.userId, bundle.userId) as { batches: number; facts: number };
    expect(counts).toEqual({ batches: 0, facts: 0 });
  });

  it('confirm-batch 含未知标的 → 200 + pending_unknown_assets，不落盘', async () => {
    const [codesA, codesB] = await Promise.all([codesOf(FILE_A), codesOf(FILE_B)]);
    expect(codesA.length).toBeGreaterThan(0);
    expect(codesB.length).toBeGreaterThan(0);
    const unknown = codesB[codesB.length - 1];
    clearAll();
    seedDict([...codesA, ...codesB.filter((c) => c !== unknown)]);
    queryDuckDBMock.mockResolvedValue(
      [...codesA, ...codesB.filter((c) => c !== unknown)].map((c) => ({ symbol: c })),
    );

    const batch = await bundle.app.inject({
      method: 'POST',
      url: '/api/broker-import/confirm-batch',
      headers: authHeaders(),
      payload: {
        brokerCode: '国泰',
        files: [filePayload(FILE_A), filePayload(FILE_B)],
      },
    });
    expect(batch.statusCode).toBe(200);
    const body = JSON.parse(batch.body);
    expect(body.data.pending_unknown_assets).toBeDefined();
    expect(body.data.pending_unknown_assets.length).toBeGreaterThan(0);

    // 未落盘
    const counts = bundle.db.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM broker_import_batch WHERE user_id = ?) AS batches,
           (SELECT COUNT(*) FROM broker_trade_record WHERE user_id = ? AND is_deleted = 0) AS facts`,
      )
      .get(bundle.userId, bundle.userId) as { batches: number; facts: number };
    expect(counts).toEqual({ batches: 0, facts: 0 });
  });

  it('confirm-final 携带 skipCodes 跳过未知标的后正常落盘', async () => {
    const codesA = await codesOf(FILE_A);
    expect(codesA.length).toBeGreaterThan(0);
    const unknownA = codesA[codesA.length - 1];
    clearAll();
    seedDict(codesA.filter((c) => c !== unknownA));
    queryDuckDBMock.mockResolvedValue(codesA.filter((c) => c !== unknownA).map((c) => ({ symbol: c })));

    const res = await bundle.app.inject({
      method: 'POST',
      url: '/api/broker-import/confirm-final',
      headers: authHeaders(),
      payload: {
        brokerCode: '国泰',
        files: [filePayload(FILE_A)],
        skipUnknownAssetCodes: [unknownA],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.files).toHaveLength(1);
    expect(body.data.skippedCodes).toContain(unknownA);

    // 确认事实层有写入
    const facts = bundle.db.db
      .prepare('SELECT COUNT(*) c FROM broker_trade_record WHERE user_id = ? AND is_deleted = 0')
      .get(bundle.userId) as { c: number };
    expect(facts.c).toBeGreaterThan(0);
  });

  it('confirm-final 未完全跳过未知标的 → 仍返回 422', async () => {
    const codesB = await codesOf(FILE_B);
    expect(codesB.length).toBeGreaterThan(0);
    const unknown = codesB[codesB.length - 1];
    clearAll();
    seedDict(codesB.filter((c) => c !== unknown));
    queryDuckDBMock.mockResolvedValue(codesB.filter((c) => c !== unknown).map((c) => ({ symbol: c })));

    // 传一个与 unknown 无关的 skipCode → unknown 仍在 → 422
    const res = await bundle.app.inject({
      method: 'POST',
      url: '/api/broker-import/confirm-final',
      headers: authHeaders(),
      payload: {
        brokerCode: '国泰',
        files: [filePayload(FILE_B)],
        skipUnknownAssetCodes: ['sh999999'],
      },
    });
    expect(res.statusCode).toBe(422);
    const body = JSON.parse(res.body);
    expect(body.error).toBe('UNKNOWN_ASSET_CODES');
    expect(body.message).toContain(unknown);
  });

  it('行情层全覆盖后直接 confirm-batch 无需 skip 即可成功', async () => {
    const [codesA, codesB] = await Promise.all([codesOf(FILE_A), codesOf(FILE_B)]);
    clearAll();
    seedDict([...codesA, ...codesB]);
    queryDuckDBMock.mockResolvedValue([...codesA, ...codesB].map((c) => ({ symbol: c })));
    const retry = await bundle.app.inject({
      method: 'POST',
      url: '/api/broker-import/confirm-batch',
      headers: authHeaders(),
      payload: {
        brokerCode: '国泰',
        files: [filePayload(FILE_A), filePayload(FILE_B)],
      },
    });
    expect(retry.statusCode).toBe(200);
    const retryBody = JSON.parse(retry.body);
    expect(retryBody.data.files).toHaveLength(2);
  });

  /**
   * owner 报障 2026-11-05：确认导入返回 FOREIGN KEY constraint failed。
   * 外键 = `broker_import_batch.user_id → user_account(id)`；会话账号存在时必须能写入。
   */
  it('落库批次的 user_id 满足 user_account 外键（账号存在 → 正常写入）', async () => {
    const [codesA, codesB] = await Promise.all([codesOf(FILE_A), codesOf(FILE_B)]);
    clearAll();
    seedDict([...codesA, ...codesB]);
    queryDuckDBMock.mockResolvedValue([...codesA, ...codesB].map((c) => ({ symbol: c })));

    const res = await bundle.app.inject({
      method: 'POST',
      url: '/api/broker-import/confirm-batch',
      headers: authHeaders(),
      payload: { brokerCode: '华宝', files: [filePayload(FILE_B)] },
    });
    expect(res.statusCode).toBe(200);

    const row = bundle.db.db
      .prepare(
        `SELECT b.user_id, u.id AS owner_id
           FROM broker_import_batch b
           LEFT JOIN user_account u ON u.id = b.user_id
          ORDER BY b.id DESC LIMIT 1`,
      )
      .get() as { user_id: number; owner_id: number | null };
    expect(row.user_id).toBe(bundle.userId);
    expect(row.owner_id).toBe(bundle.userId);
  });

  /**
   * 会话 JWT 只验签不查库（routes/index.ts onRequest）：
   * 账号被清空/重建后旧 token 仍可用，旧实现直接落库 → SQLite 原文外键错误。
   * 修复后必须在写库前拦成 401，并给出「重新登录」的提示。
   */
  it('token 的账号已不存在 → 401 SESSION_USER_MISSING，而不是外键失败', async () => {
    clearAll();
    const ghostToken = signToken({ sub: 999999, username: 'ghost', role: 'admin' });
    const res = await bundle.app.inject({
      method: 'POST',
      url: '/api/broker-import/confirm-batch',
      headers: { authorization: `Bearer ${ghostToken}` },
      payload: { brokerCode: '华宝', files: [filePayload(FILE_B)] },
    });
    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.body);
    expect(body.error).toBe('SESSION_USER_MISSING');
    expect(body.message).toContain('重新登录');
  });
});

describe('broker-import 重叠导出窗口：跨批次重复行自动排除', () => {
  const fileA = 'synth-overlap-a.txt';
  const fileB = 'synth-overlap-b.txt';

  const textA = [
    '成交日期\t成交时间\t交易类别\t证券代码\t证券名称\t成交价格\t成交数量\t发生金额\t费用合计\t委托编号',
    '2026-05-01\t09:30:00\t买入\tsh600000\t测试A\t10\t100\t1000\t1\t1001',
    '2026-05-01\t09:31:00\t买入\tsh600001\t测试B\t20\t50\t1000\t1\t1002',
  ].join('\n');
  const textB = [
    '成交日期\t成交时间\t交易类别\t证券代码\t证券名称\t成交价格\t成交数量\t发生金额\t费用合计\t委托编号',
    '2026-05-01\t09:30:00\t买入\tsh600000\t测试A\t10\t100\t1000\t1\t2001',
    '2026-05-02\t10:00:00\t买入\tsh600002\t测试C\t30\t10\t300\t1\t2002',
  ].join('\n');

  function payload(name: string, text: string) {
    return { filename: name, fileBase64: Buffer.from(text, 'utf-8').toString('base64') };
  }

  it('confirm-batch 两个重叠文件：后批次同键行被标 EXCLUDED，新增行保留', async () => {
    clearAll();
    const codes = ['sh600000', 'sh600001', 'sh600002'];
    seedDict(codes);
    queryDuckDBMock.mockResolvedValue(codes.map((c) => ({ symbol: c })));

    const res = await bundle.app.inject({
      method: 'POST',
      url: '/api/broker-import/confirm-batch',
      headers: authHeaders(),
      payload: { brokerCode: '重叠测试', files: [payload(fileA, textA), payload(fileB, textB)] },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.files).toHaveLength(2);
    expect(body.data.dedupe?.crossBatchMarked).toBe(1);

    const dup = bundle.db.db
      .prepare(
        `SELECT source_file, match_status, exclude_reason FROM broker_trade_record
          WHERE user_id = ? AND is_deleted = 0 AND asset_code = 'sh600000'
            AND trade_date = '2026-05-01' AND trade_time = '09:30:00'
          ORDER BY source_file`,
      )
      .all(bundle.userId) as Array<{
      source_file: string;
      match_status: string;
      exclude_reason: string | null;
    }>;
    expect(dup).toHaveLength(2);
    expect(dup[0].source_file).toBe(fileA);
    expect(dup[0].match_status).not.toBe('EXCLUDED');
    expect(dup[1].source_file).toBe(fileB);
    expect(dup[1].match_status).toBe('EXCLUDED');
    expect(dup[1].exclude_reason).toContain('跨批次重复');

    const newRow = bundle.db.db
      .prepare(
        `SELECT match_status FROM broker_trade_record WHERE user_id = ? AND is_deleted = 0 AND asset_code = 'sh600002'`,
      )
      .get(bundle.userId) as { match_status: string };
    expect(newRow.match_status).toBe('MISSING');
  });
});
