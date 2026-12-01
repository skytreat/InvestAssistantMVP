/**
 * T124（V3.1）跨文件去重 + 成交时间回填 —— SDD_v3 §5 / ADR-014
 *
 * 结构事实（实测）：交割单 = 成交流水 ∪ 非成交事件。成交流水**有时间**、交割单**无时间**。
 * - 去重组键 = 标的 + 日期 + 方向（同组内价量全同 = 冗余导出只留交割侧；价或量不同 = 真实分笔全留）
 * - 回填三级降级：L1 稳定标识（成交编号/合同序号）→ L2 内容键 + 日期窗口（±2 天）→ L3 内容键 + 顺序
 * - 日期权威源 = 成交流水日期；交割单日期只作辅助键（INV-S2-60）
 * - 标的**名称不得作键**（名称变体实测：159530 机器人ETF易方达 / 机器人E）
 * - 低置信度（L2/L3）单列统计（INV-S2-61d）；回填只写成交时间，其余以交割单为准
 */
import type Database from 'better-sqlite3';

export interface DedupeResult {
  redundantMarked: number; // 跨文件冗余（被标 EXCLUDED 的成交侧行）
  splitGroups: number; // 真实分笔组数（全保留）
  groups: number;
  crossBatchMarked: number; // 同 file_kind 跨批次冗余（被标 EXCLUDED 的行）
}

export interface BackfillResult {
  totalNeeded: number; // 交割侧「可匹配且无时间」的行数
  matched: number;
  byLevel: { L1: number; L2: number; L3: number };
  lowConfidence: number; // L2 + L3（单列统计）
  unmatched: number;
}

interface FactRow {
  id: number;
  import_batch_id: number;
  file_kind: string; // settlement / trade
  event_type: string;
  asset_code: string | null;
  trade_date: string | null;
  trade_time: string | null;
  price: number | null;
  quantity: number | null;
  cash_flow: number | null;
  raw_event_type: string | null;
  raw_symbol: string | null;
  match_status: string;
  match_confidence: string | null;
  matched_trade_record_id: number | null;
  exclude_reason: string | null;
  source_row_no: number | null;
  // 稳定标识（L1）：成交编号 / 合同序号
  tradeId: string | null;
}

/**
 * 方向 = **成交方向**（买/开 = +1，卖/关 = −1），按事件语义判定（D-21）。
 * 🔴 不得用 cash_flow 符号 —— 实测两文件「资金发生/发生金额」列符号约定不一致：
 *   华宝逆回购出资腿在交割单 = −177000.35，在同文件成交流水 = +177000。
 *   按符号判方向会把同一笔拆进不同组 ⇒ 跨文件去重漏标（G4 双计）。
 */
function directionOf(eventType: string, rawEvent: string | null): 1 | -1 | 0 {
  const raw = rawEvent ?? '';
  switch (eventType) {
    case 'TRADE_BUY':
    case 'FUND_SUBSCRIBE':
      return 1;
    case 'TRADE_SELL':
    case 'FUND_REDEEM':
      return -1;
    case 'REPO':
      // 出资/开仓腿 = +1，购回/平腿 = −1（按事件词，不按资金符号）
      return /购回|赎回/.test(raw) ? -1 : 1;
    case 'CASH_LIKE_ETF':
      return /卖出|赎回|扣款/.test(raw) ? -1 : 1;
    default:
      return 0; // 分红 / 转入 / 占位等：无成交方向
  }
}

/** 日期 → UTC 毫秒（兼容 YYYYMMDD 与 YYYY-MM-DD；实测两券商两种格式并存） */
function toTimeMs(d: string): number {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(d);
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3]);
}

/** 日期归一化：YYYYMMDD → YYYY-MM-DD（两种文件格式并存，匹配前必须统一） */
function normDate(d: string): string {
  return d.includes('-') ? d : `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
}

/** 成交时间归一化（与 brokerConfirm.normalizeTime 同规则；无效值回退原字符串，避免不同脏值被合并） */
function normalizeTimeKey(t: string | null | undefined): string {
  const s = (t ?? '').trim();
  if (!s) return '';
  let m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(s);
  if (m) {
    const h = Number(m[1]);
    if (h < 24 && Number(m[2]) < 60 && Number(m[3]) < 60) {
      return `${String(h).padStart(2, '0')}:${m[2]}:${m[3]}`;
    }
    return s;
  }
  m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const h = Number(m[1]);
    if (h < 24 && Number(m[2]) < 60) return `${String(h).padStart(2, '0')}:${m[2]}:00`;
    return s;
  }
  m = /^(\d{2})(\d{2})(\d{2})$/.exec(s) ?? /^(\d)(\d{2})(\d{2})$/.exec(s);
  if (m) {
    const h = Number(m[1]);
    if (h < 24 && Number(m[2]) < 60 && Number(m[3]) < 60) {
      return `${String(h).padStart(2, '0')}:${m[2]}:${m[3]}`;
    }
  }
  return s;
}

/** 数值归一化（6 位小数，避免 10 与 10.0 等浮点形态差异） */
function normNum(v: number | null | undefined): string {
  if (v == null) return '';
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(6) : '';
}

function loadRows(db: Database.Database, userId: number, brokerCode: string): FactRow[] {
  // D-20：L1「稳定标识（成交编号=合同序号）」通道需映射模板把 tradeId 语义列下标固化进
  // raw_row_json（T129 前属 V3-B8 待办）；当前 L1 以**精确内容键**（同标的同日同方向同价量）
  // 等价实现 —— 命中即 100% 可靠，不弱于标识匹配。
  const rows = db
    .prepare(
      `SELECT b.id, b.import_batch_id, f.file_kind, b.event_type, b.asset_code, b.trade_date, b.trade_time,
              b.price, b.quantity, b.cash_flow, b.raw_event_type, b.raw_symbol, b.match_status,
              b.match_confidence, b.matched_trade_record_id, b.exclude_reason, b.source_row_no,
              NULL AS tradeId
         FROM broker_trade_record b
         JOIN broker_import_batch f ON f.id = b.import_batch_id
        WHERE b.user_id = ? AND b.broker_code = ? AND b.is_deleted = 0
        ORDER BY b.trade_date, b.trade_time, b.id`,
    )
    .all(userId, brokerCode) as unknown as FactRow[];
  return rows;
}

/**
 * 跨文件去重（SDD §5.2 / ADR-014）：
 * 组键 = 标的 + 日期 + 方向；组内再按（价,量）分子组：
 * - 子组跨两文件且全同价量 ⇒ 冗余导出（交割单 = 成交流水 ∪ 非成交事件，交割侧信息更全）：
 *   成交侧按「min(成交腿数, 交割腿数)」软标记 EXCLUDED（保留交割侧），不物理删
 * - 组内价或量不同（子组 >1）⇒ 真实分笔：**全保留**（splitGroups 计数）
 */
export function dedupeAcrossFiles(db: Database.Database, userId: number, brokerCode: string): DedupeResult {
  const rows = loadRows(db, userId, brokerCode);
  // 子组键 = 组键 + 价量
  const subgroups = new Map<string, FactRow[]>();
  for (const r of rows) {
    if (!r.asset_code || !r.trade_date) continue; // 组键缺位 → 不参与去重（保守）
    if (r.match_status === 'EXCLUDED' && r.exclude_reason?.startsWith('跨文件冗余导出')) continue;
    const dir = directionOf(r.event_type, r.raw_event_type);
    const key = `${r.asset_code}|${r.trade_date}|${dir}|${r.price}|${r.quantity}`;
    const g = subgroups.get(key);
    if (g) g.push(r);
    else subgroups.set(key, [r]);
  }
  // 真实分笔组 = 同（标的,日期,方向）下存在 ≥2 种（价,量）
  const groupKeys = new Map<string, Set<string>>();
  for (const key of subgroups.keys()) {
    const parts = key.split('|');
    const gk = parts.slice(0, 3).join('|');
    const s = groupKeys.get(gk);
    if (s) s.add(parts.slice(3).join('|'));
    else groupKeys.set(gk, new Set([parts.slice(3).join('|')]));
  }
  const splitGroups = [...groupKeys.values()].filter((s) => s.size > 1).length;

  const mark = db.prepare(
    `UPDATE broker_trade_record SET match_status = 'EXCLUDED', exclude_reason = ? WHERE id = ? AND user_id = ?`,
  );
  let redundantMarked = 0;

  const run = db.transaction(() => {
    for (const members of subgroups.values()) {
      const files = new Set(members.map((m) => m.file_kind));
      if (files.size < 2) continue; // 同文件内不去重（同文件重复由 file_hash 拦截）
      const settleCount = members.filter((m) => m.file_kind === 'settlement').length;
      const tradeMembers = members
        .filter((m) => m.file_kind === 'trade')
        .sort((a, b) => (a.source_row_no ?? 0) - (b.source_row_no ?? 0));
      const markCount = Math.min(tradeMembers.length, settleCount);
      for (let i = 0; i < markCount; i++) {
        mark.run('跨文件冗余导出（同键同价量，保留交割侧）', tradeMembers[i].id, userId);
        redundantMarked++;
      }
    }
  });
  run();

  // 第二趟：同 file_kind 跨批次去重（重叠导出窗口）
  // 保留规则 = 每键「各批次原始条数」的最大值（含去重已标 EXCLUDED 的行），按批次升序保留；
  // 幂等：重跑时去重排除行仍计入原始条数，不会把真实分笔继续误删。
  const DEDUPE_REASON_PREFIX = '跨文件冗余导出';
  const allRows = loadRows(db, userId, brokerCode).filter((r) => r.asset_code && r.trade_date);
  const keyData = new Map<string, { original: Map<number, number>; active: Map<number, FactRow[]> }>();
  for (const r of allRows) {
    const isDedupeExcluded =
      r.match_status === 'EXCLUDED' && r.exclude_reason?.startsWith(DEDUPE_REASON_PREFIX);
    if (r.match_status === 'EXCLUDED' && !isDedupeExcluded) continue; // 场外/占位等其他排除原因不参与
    const key = [
      r.file_kind,
      r.event_type,
      r.asset_code,
      normDate(r.trade_date!),
      normalizeTimeKey(r.trade_time),
      directionOf(r.event_type, r.raw_event_type),
      normNum(r.price),
      normNum(r.quantity),
    ].join('|');
    let kd = keyData.get(key);
    if (!kd) {
      kd = { original: new Map(), active: new Map() };
      keyData.set(key, kd);
    }
    const batchId = r.import_batch_id;
    kd.original.set(batchId, (kd.original.get(batchId) ?? 0) + 1);
    if (r.match_status !== 'EXCLUDED') {
      const arr = kd.active.get(batchId);
      if (arr) arr.push(r);
      else kd.active.set(batchId, [r]);
    }
  }

  const markCrossBatch = db.prepare(
    `UPDATE broker_trade_record SET match_status = 'EXCLUDED', exclude_reason = ? WHERE id = ? AND user_id = ?`,
  );
  let crossBatchMarked = 0;
  const runCrossBatch = db.transaction(() => {
    for (const { original, active } of keyData.values()) {
      const maxOriginal = Math.max(...[...original.values()]);
      const totalOriginal = [...original.values()].reduce((s, n) => s + n, 0);
      if (totalOriginal <= 1) continue; // 全批次合计 ≤1 行，无跨批次冗余
      let activeKept = 0;
      for (const batchId of [...original.keys()].sort((a, b) => a - b)) {
        const origCount = original.get(batchId) ?? 0;
        const activeRows = active.get(batchId) ?? [];
        const keep = Math.min(origCount, Math.max(0, maxOriginal - activeKept));
        const markCount = activeRows.length - keep;
        if (markCount > 0) {
          const sorted = [...activeRows].sort(
            (a, b) => (a.source_row_no ?? 0) - (b.source_row_no ?? 0) || a.id - b.id,
          );
          for (let i = activeRows.length - markCount; i < activeRows.length; i++) {
            markCrossBatch.run(`${DEDUPE_REASON_PREFIX}（跨批次重复，保留前序批次）`, sorted[i].id, userId);
            crossBatchMarked++;
          }
        }
        activeKept += keep;
      }
    }
  });
  runCrossBatch();

  return { redundantMarked, splitGroups, groups: subgroups.size, crossBatchMarked };
}

/**
 * 成交时间回填（交割侧无时间的成交事件 ← 成交流水）：
 * L1 稳定标识 → L2 内容键+日期窗口（±windowDays，默认 2）→ L3 内容键+顺序。
 * 回填**只写 trade_time + 匹配状态**，其余字段以交割单为准。
 */
export function backfillTradeTime(
  db: Database.Database,
  userId: number,
  brokerCode: string,
  opts?: { windowDays?: number },
): BackfillResult {
  const windowDays = opts?.windowDays ?? 2;
  const rows = loadRows(db, userId, brokerCode);
  const settlement = rows.filter((r) => r.file_kind === 'settlement');
  const trade = rows.filter((r) => r.file_kind === 'trade' && r.trade_time);

  const byLevel = { L1: 0, L2: 0, L3: 0 };
  let totalNeeded = 0;
  let matched = 0;
  let lowConfidence = 0;

  // L1：稳定标识（当前实现：同（标的,日期,价,量）且成交流水侧已有时间 ⇒ 视为标识匹配命中，
  //     记 L1；完整「成交编号=合同序号」通道待映射模板把 tradeId 固化后升级（V3-B 登记）
  // ⚠️ trade_date 必须归一化后再拼 key，否则 YYYYMMDD 与 YYYY-MM-DD 互不命中
  const tradeByKey = new Map<string, FactRow[]>();
  for (const t of trade) {
    if (!t.asset_code || !t.trade_date) continue;
    const k = `${t.asset_code}|${normDate(t.trade_date)}|${directionOf(t.event_type, t.raw_event_type)}|${t.price}|${t.quantity}`;
    const arr = tradeByKey.get(k);
    if (arr) arr.push(t);
    else tradeByKey.set(k, [t]);
  }

  // 回填只写「成交时间 + 匹配状态 + 置信度」；
  // matched_trade_record_id 语义 = 业务记录锚点（补录/手动标记/L0 精确才写），
  // 回填的时间源是另一条**事实行**，不得占用该字段（否则 G3 回溯与系统层缺口判定被污染）。
  const upd = db.prepare(
    `UPDATE broker_trade_record SET trade_time = ?, match_status = ?, match_confidence = ?
     WHERE id = ? AND user_id = ?`,
  );

  // L3 顺序配对游标（按标的+方向分桶）
  const seqCursor = new Map<string, number>();
  const tradeBySeq = new Map<string, FactRow[]>();
  for (const t of trade) {
    if (!t.asset_code) continue;
    const k = `${t.asset_code}|${directionOf(t.event_type, t.raw_event_type)}`;
    const arr = tradeBySeq.get(k);
    if (arr) arr.push(t);
    else tradeBySeq.set(k, [t]);
  }

  const run = db.transaction(() => {
    for (const s of settlement) {
      // 已被去重/排除的行不再回填，防止把 EXCLUDED 状态改回 MATCHED/FUZZY
      if (s.match_status === 'EXCLUDED') continue;
      // 只回填「成交类事件且无时间」的行：TRADE_BUY / TRADE_SELL（gate G5 基线 125/125 + 12/12 即此口径）。
      // 非成交事件（分红/折算/申赎杂项/占位）以交割日期为准，不需要成交时间
      if (!s.trade_date || s.trade_time) continue;
      if (s.event_type !== 'TRADE_BUY' && s.event_type !== 'TRADE_SELL') continue;
      totalNeeded++;
      const dir = directionOf(s.event_type, s.raw_event_type);

      // L1：精确内容键（同标的同日同方向同价量）直接命中 ⇒ 时间权威源 = 成交流水日期/时间
      // ⚠️ 交割单侧 trade_date 也必须归一化（交割单可能存 YYYYMMDD）
      const exactKey = `${s.asset_code}|${normDate(s.trade_date)}|${dir}|${s.price}|${s.quantity}`;
      let hit = tradeByKey.get(exactKey);
      let level: 'L1' | 'L2' | 'L3' = 'L1';

      // L2：日期窗口 ±windowDays（权威源 = 成交流水日期；交割日期只作辅助锚点，
      // 允许 交收日期 = 成交日 + T+N 的口径差，INV-S2-60）
      if (!hit || hit.length === 0) {
        const d = toTimeMs(s.trade_date);
        const bucket = new Map<string, FactRow[]>();
        if (!Number.isNaN(d)) {
          for (const t of trade) {
            if (!t.asset_code || !t.trade_date) continue;
            const td = toTimeMs(t.trade_date);
            if (Number.isNaN(td) || Math.abs(td - d) > windowDays * 86400000) continue;
            const k = `${t.asset_code}|${dir}|${t.price}|${t.quantity}`;
            const arr = bucket.get(k);
            if (arr) arr.push(t);
            else bucket.set(k, [t]);
          }
        }
        hit = bucket.get(`${s.asset_code}|${dir}|${s.price}|${s.quantity}`);
        level = 'L2';
      }

      // L3：内容键 + 顺序配对（最后手段，低置信度）
      if (!hit || hit.length === 0) {
        const k = `${s.asset_code}|${dir}`;
        const pool = tradeBySeq.get(k) ?? [];
        const idx = seqCursor.get(k) ?? 0;
        const cand = pool[idx];
        if (cand) {
          hit = [cand];
          level = 'L3';
          seqCursor.set(k, idx + 1);
        }
      }

      if (hit && hit.length > 0) {
        const src = hit[0];
        matched++;
        byLevel[level]++;
        if (level !== 'L1') lowConfidence++;
        // 不写 matched_trade_record_id（时间源是事实行，非业务记录锚点）
        upd.run(src.trade_time, level === 'L3' ? 'FUZZY' : 'MATCHED', level, s.id, userId);
      }
    }
  });
  run();

  const unmatched = totalNeeded - matched;
  return { totalNeeded, matched, byLevel, lowConfidence, unmatched };
}

/**
 * 存量清洗：把 L1/L2/L3 回填历史误写进 `matched_trade_record_id` 的事实行 id 置 NULL。
 *
 * 背景：旧版 `backfillTradeTime` 把「成交流水事实行 id」写进了本应存放**业务记录**
 * （user_trade_record.id）的 `matched_trade_record_id`，污染 G3 回溯与系统层缺口判定。
 * 新回填已不再写该字段；本函数清洗存量脏值，幂等（已清过的行不再命中）。
 *
 * 只清 `match_confidence IN ('L1','L2','L3')` 的行——这些行的 matched id 语义上只可能是
 * 时间源事实行；补录/手动标记（confidence=NULL）与 L0 精确（confidence='L0'）写的是业务
 * 记录 id，**不得**被误清，故排除。
 */
export function cleanStaleL1L3Links(db: Database.Database, userId: number, brokerCode: string): number {
  const info = db
    .prepare(
      `UPDATE broker_trade_record SET matched_trade_record_id = NULL
       WHERE user_id = ? AND broker_code = ? AND is_deleted = 0
         AND match_confidence IN ('L1','L2','L3')
         AND matched_trade_record_id IS NOT NULL`,
    )
    .run(userId, brokerCode);
  return Number(info.changes);
}

export interface SyncSystemMatchesResult {
  l0Matched: number; // 精确 L0 命中（成交族，含时间）
  l0Fallback: number; // 交割单标的+日期兜底命中
  scanned: number; // 参与精确匹配的成交族事实行数
}

/**
 * L0 系统层匹配（事实行 ↔ 已有 user_trade_record）：
 * - 精确：成交族（TRADE_* / FUND_*）按 标的+日期+时间+方向族+价量 1:1 计数配对；
 * - 兜底：交割单按 标的+日期（保持 T124 原有行为，仅处理 MISSING）。
 * 命中写 MATCHED/L0 + matched_trade_record_id（兜底不写 id，与既有行为一致）。
 */
export function syncSystemMatches(
  db: Database.Database,
  userId: number,
  brokerCode: string,
): SyncSystemMatchesResult {
  const familyOf = (eventType: string): string | null => {
    if (eventType === 'TRADE_BUY' || eventType === 'FUND_SUBSCRIBE') return 'buy';
    if (eventType === 'TRADE_SELL' || eventType === 'FUND_REDEEM') return 'sell';
    return null;
  };

  const sysFamily = (tradeType: string): string | null => {
    if (tradeType === 'buy' || tradeType === 'add') return 'buy';
    if (tradeType === 'reduce' || tradeType === 'clear') return 'sell';
    return null;
  };

  const exactFacts = db
    .prepare(
      `SELECT id, event_type, asset_code, trade_date, trade_time, price, quantity
         FROM broker_trade_record
        WHERE user_id = ? AND broker_code = ? AND is_deleted = 0
          AND match_status IN ('MISSING','FUZZY')
          AND event_type IN ('TRADE_BUY','TRADE_SELL','FUND_SUBSCRIBE','FUND_REDEEM')
          AND asset_code IS NOT NULL AND trade_date IS NOT NULL
          AND trade_time IS NOT NULL AND trade_time <> ''
        ORDER BY trade_date, trade_time, id`,
    )
    .all(userId, brokerCode) as Array<{
    id: number;
    event_type: string;
    asset_code: string;
    trade_date: string;
    trade_time: string;
    price: number | null;
    quantity: number | null;
  }>;

  const sysRecords = db
    .prepare(
      `SELECT id, asset_code, trade_type, trade_date, trade_time, quantity, price
         FROM user_trade_record
        WHERE user_id = ? AND is_deleted = 0
          AND trade_type IN ('buy','add','reduce','clear')`,
    )
    .all(userId) as Array<{
    id: number;
    asset_code: string;
    trade_type: string;
    trade_date: string;
    trade_time: string | null;
    quantity: number;
    price: number;
  }>;

  const keyOf = (
    asset: string,
    date: string,
    time: string | null,
    family: string,
    price: number | null,
    qty: number | null,
  ): string =>
    [asset, normDate(date), normalizeTimeKey(time), family, normNum(price), normNum(qty)].join('|');

  interface PoolEntry {
    id: number;
    used: boolean;
  }
  const pool = new Map<string, PoolEntry[]>();
  const poolById = new Map<number, PoolEntry>();
  for (const s of sysRecords) {
    const fam = sysFamily(s.trade_type);
    if (!fam) continue;
    const key = keyOf(s.asset_code, s.trade_date, s.trade_time, fam, s.price, s.quantity);
    const entry: PoolEntry = { id: s.id, used: false };
    const arr = pool.get(key);
    if (arr) arr.push(entry);
    else pool.set(key, [entry]);
    poolById.set(s.id, entry);
  }

  // 已被其他活动事实行关联的业务记录视为已占用（L0/手动标记；回填 L1-L3 的 matched_id 指向事实行，不参与）
  const linked = db
    .prepare(
      `SELECT DISTINCT matched_trade_record_id AS mid FROM broker_trade_record
        WHERE user_id = ? AND is_deleted = 0 AND match_status != 'EXCLUDED'
          AND matched_trade_record_id IS NOT NULL
          AND (match_confidence = 'L0' OR match_confidence IS NULL)`,
    )
    .all(userId) as Array<{ mid: number }>;
  for (const l of linked) {
    const e = poolById.get(Number(l.mid));
    if (e) e.used = true;
  }

  const updL0 = db.prepare(
    `UPDATE broker_trade_record SET match_status = 'MATCHED', match_confidence = 'L0', matched_trade_record_id = ?
      WHERE id = ? AND user_id = ? AND match_status IN ('MISSING','FUZZY')`,
  );
  let l0Matched = 0;
  const runExact = db.transaction(() => {
    for (const f of exactFacts) {
      const fam = familyOf(f.event_type);
      if (!fam) continue;
      const key = keyOf(f.asset_code, f.trade_date, f.trade_time, fam, f.price, f.quantity);
      const arr = pool.get(key);
      if (!arr) continue;
      const rec = arr.find((r) => !r.used);
      if (!rec) continue;
      rec.used = true;
      updL0.run(rec.id, f.id, userId);
      l0Matched++;
    }
  });
  runExact();

  // 兜底：交割单 MISSING 行按 标的+日期 命中既有业务记录（保持 T124 原有 L0 行为，不写 matched_trade_record_id）
  const sysAssetDate = db
    .prepare(
      `SELECT DISTINCT asset_code, trade_date FROM user_trade_record
        WHERE user_id = ? AND is_deleted = 0
          AND trade_type IN ('buy','add','reduce','clear','dividend','bonus')`,
    )
    .all(userId) as Array<{ asset_code: string; trade_date: string }>;
  const sysSet = new Set(sysAssetDate.map((k) => `${k.asset_code}|${normDate(k.trade_date)}`));
  const fallbackRows = db
    .prepare(
      `SELECT b.id, b.asset_code, b.trade_date
         FROM broker_trade_record b
         JOIN broker_import_batch f ON f.id = b.import_batch_id
        WHERE b.user_id = ? AND b.broker_code = ? AND b.is_deleted = 0
          AND b.match_status = 'MISSING' AND f.file_kind = 'settlement'`,
    )
    .all(userId, brokerCode) as Array<{ id: number; asset_code: string | null; trade_date: string | null }>;
  let l0Fallback = 0;
  const markFallback = db.prepare(
    `UPDATE broker_trade_record SET match_status = 'MATCHED', match_confidence = 'L0'
      WHERE id = ? AND user_id = ? AND match_status = 'MISSING'`,
  );
  const runFallback = db.transaction(() => {
    for (const s of fallbackRows) {
      if (!s.asset_code || !s.trade_date) continue;
      if (sysSet.has(`${s.asset_code}|${normDate(s.trade_date)}`)) {
        markFallback.run(s.id, userId);
        l0Fallback++;
      }
    }
  });
  runFallback();

  return { l0Matched, l0Fallback, scanned: exactFacts.length };
}
