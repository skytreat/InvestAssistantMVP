# V3.17 验收 —— 行情读写分离：只读快照 + 原子替换（T161-T169 / ADR-034）

> **判定人**：复核 agent（事后复核落档）
> **日期**：2026-12-13
> **波次范围**：**T161** live/serve 拆分 + **T162** 发布管线/互斥 + **T163** 代际重载 + **T164** Quack 接入 + **T165** 补跑统一 + **T166** 结构探测回退 + **T167** 删哨兵（延期）+ **T168** C8 观测拆分 + **T169** 回滚演练/文档
> **上游**：[`code_implementation_plan_v3.md`](../client/code_implementation_plan_v3.md) V3.17 / §4.6 门槛（2026-12-13 补登）；决策见 [`ADR-034`](../adr/ADR-034-readonly-snapshot-atomic-swap.md)；实现汇总见 [`v3-17-quote-snapshot-summary.md`](./v3-17-quote-snapshot-summary.md)
> **判定规则**：§4.6 G1-G6 逐条 **PASS / FAIL，无 COND**；🔒 数据正确性相关条（G2/G4）零豁免
> **基线**：`main` HEAD `ccd89be`（2026-12-13）
> **本波 commit**：`4a087e5` #208（T161-T163）/ `a8521b3` #209（T164-T166/T168/T169）/ `95d4fa6` #210（T165 旧模式让锁修正）
>
> ⚠️ **落档性质说明**：本文件为 2026-12-13 事后补落档（§4.6 于同日补登、判据与证据以当前代码重跑为准）。生产状态证据为 owner 确认（运维动作不在仓库内），文中逐项标注证据来源，不以代码存在冒充生产已运行。

---

## 0. 判定结论

| 门槛 | 判定 | 实测依据（原始数据见 §1~§4） |
|---|---|---|
| **G1** 读写分离 | tdx2db 只写 `quotes.live.duckdb`，读者只打开 serve 快照；`QUOTES_SNAPSHOT_MODE` 开启后接口正常 | ✅ **PASS** —— 代码 #208（`deploy/quotes-migrate`、`tdx2db.service` 的 `TDX2DB_DBURI` 指 live、`db/duckdb.ts` 代际 watcher）+ **生产迁移完成（owner 确认 2026-12-13）**，live/serve 已在生产拆分 |
| 🔒 **G2** 原子发布 | 同目录临时文件 → 结构校验 → `.prev` 保留 → 原子 `rename` → fsync 目录 → 写代际标记；替换期间查询不 500/不 ENOENT | ✅ **PASS** —— `quoteSnapshot.test.ts` 7/7（2026-12-13 重跑）；发布复制实测用 `COPY FROM DATABASE`（`VACUUM INTO` 不被当前 DuckDB 支持，见 summary 自主决策 1） |
| **G3** 写者互斥 | `flock` 拒绝并发写者（退出码 75 → HTTP 409），不产生第二个快照 | ✅ **PASS** —— `quoteRerun.test.ts` 16/16（含 quotes-update 抢锁 409 `QUOTE_UPDATE_IN_PROGRESS`）；`deploy/quotes-update` 的 `flock -n` 包住 update+publish |
| 🔒 **G4** 自动回退 | 仅硬结构失败（打不开/表缺失/`max(date)` 不符/关键表空）自动回退 `.prev`：先重试一次、1h 防抖；C1-C12 永不触发回退 | ✅ **PASS** —— `quoteSnapshot.test.ts` 回退用例（含 T166 两例）通过；实现 `quoteSnapshot.ts` 发布后探测 + `.quotes-autorevert.json` 冷却；`QUOTES_AUTO_REVERT_ON=structural` 默认。告警经 systemd/17:01 失败链路间接送达（回退后非 0 退出），非直发——记入 §3 备注，不改变本条判定（门槛只要求回退行为本身） |
| **G5** 阶段 2 前置 | 快照生产稳定 ≥5 交易日后才删哨兵（T167）；稳定前保留哨兵信号 | ❌ **FAIL** —— 生产迁移 2026-12-13 才完成，观察窗计时中（未满 5 个交易日）；T167 维持延期，哨兵保留（`duckdbSentinel.test.ts` 3/3 回归绿）。此 FAIL 为预期内计时未满，非缺陷 |
| **G6** 验收落档 | `docs/audit/v3-17-audit.md` 逐条 PASS/FAIL 与波次证据链闭环 | ✅ **PASS** —— 本文件落盘（2026-12-13 事后补落档，性质见文首注记） |

### 0.1 总判定

```
V3.17 代码门槛：G1-G4 + G6 PASS
G5 FAIL（观察窗未满，预期内；T167 延期保持）
→ 阶段结论：代码面通过；阶段 2（T167）待 ≥5 交易日生产稳定后另行评估，不视为本波 FAIL 缺陷
```

> 🔒 G2/G4 为数据正确性类门槛，PASS 无豁免记录。G5 的 FAIL 唯一处置：保留哨兵，禁止提前删（删哨兵前置未达）。

---

## 1. G1/G2/G3 —— 拆分、发布、互斥（#208/#209）

- **部署布局**：`quotes.live.duckdb`（仅 tdx2db 写）/ `quotes.duckdb`（读者快照）；`quotes-migrate` 从现有库派生 live（保留增量锚点，不空库重建）；权限 `invol:invol 0600`（ADR-009）。
- **发布管线**：`quotes-update`（`flock -n .quotes.live.lock` 包住 update+publish）→ `quotes-publish`（`COPY FROM DATABASE` 生成同目录临时文件 → `quotes-verify` 结构门 → 保留 `.prev` → 原子 rename → fsync 文件+目录 → 写 `.quotes-generation` 代际标记）。
- **读者代际重载**：`duckdb.ts` 的 `startDuckDBGenerationWatcher()` 轮询代际文件 → close 旧 instance → 下次查询读新 inode；`QUOTES_SNAPSHOT_MODE` 默认关，未拆分部署自动退化旧模式（兼容）。
- 测试（2026-12-13 重跑，单 Fork 池）：`quoteSnapshot.test.ts` **7 passed**、`duckdbGeneration.test.ts` **2 passed**、`quoteRerun.test.ts` **16 passed**（含 T165 quotes-update 两例与旧模式让锁回归）、`quoteUpdateStatus.test.ts` **14 passed**（含 T168 首跑/重试拆分三例）、`duckdbSentinel.test.ts` **3 passed** —— 合计 **42/42 全绿**。

## 2. G4 —— 发布后探测与自动回退（T166，#209）

- 仅硬结构失败（打不开/表缺失/`max(date)` 不符/关键表空）触发回退 `.prev` + 写代际；探测先重试一次；1h 冷却防抖（`.quotes-autorevert.json`）；无 `.prev`（首次发布）保留新快照并抛错；`QUOTES_AUTO_REVERT_ON=structural` 默认可关。
- C1-C12 校验结论**永不**触发回退（确定性结构探测与数据校验解耦）。
- 回退后以非 0 退出，让 systemd/17:01 告警链路报警（告警间接送达，见 §3）。

## 3. 备注（不改变门槛判定，但影响任务状态）

- **T164（Quack）⚠️部分维持**：仅落地可选重启钩子（`QUOTES_RESTART_QUACK=1` 才尝试，默认关）；Quack 未部署、验收项（读新快照/重启窗口）未验证。蓝绿切换留待 Quack 实际部署时再定。
- **T169（演练）⚠️部分维持**：`docs/deploy.md` 已补目录布局/发布/回滚/演练步骤，`.env.template` 已同步；但三条回滚路径的实际演练留档未见（现仅单测覆盖回退用例）。真实坏快照演练须在隔离环境执行，禁止在生产直接演练。
- **T165 修正记录**：#210 恢复旧模式 `enterDuckDBWriteWindow()` 让锁（快照模式豁免），因直接删哨兵会破坏未拆分部署的旧模式。
- **T168**：`tdx2db-run` 落逐次耗时，17:01 归集 `first_attempt_duration_s`/`attempts`/`retry_overhead_s`；C8 阈值 1200s 不变（ADR-023 口径不动）。

## 4. 后续动作（按序）

1. 观察窗：自 2026-12-13 生产迁移起 ≥5 个交易日，确认每日 17:00 发布 + 17:01 校验正常（证据：`system_log` 的 `tdx2db_update` 与校验汇总）。
2. 窗满后评估 T167（删哨兵 + systemd 状态轮询），另立实施 PR 并补更新本落档 G5 行。
3. T164 待 Quack 部署后验收；T169 补隔离环境演练留档。
