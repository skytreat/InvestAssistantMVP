# ADR-034 —— 行情读写分离：只读快照 + 原子替换（取代 ADR-012 的「让锁」机制）

| 项 | 值 |
|---|---|
| **状态** | ✅ 已接受（2026-12-11 owner 逐项裁决，见 §12） |
| **决策来源** | 远程/多客户端查询需求（MCP/Quack）+ 写窗口内行情不可用（最近两周实测均值 30.3 分钟，见 §1.3） |
| **关联** | 修订 ADR-012（保留写窗口概念，退役「读者让锁」）；受 ADR-009（文件权限）、ADR-023（C8 阈值）、ADR-031（tdx2db 重试）、ADR-018（不自动补跑）约束 |
| **取代** | **ADR-012 §4「读写两份 + 原子替换」的否决理由**（前提已变化，见 §1.2）；**退役** ADR-012 §2.1 方向 A 的 `closeDuckDBInstance()` 让锁、§2.3 方向 B 的「Node 主动让锁」 |
| **落地任务** | 待排期（建议拆：`quotes-publish` 脚本 / `db/duckdb.ts` 代际 watcher / deploy 单元 / scheduler 等待语义 / 回滚与演练） |

---

## 1. 背景

### 1.1 问题（现状，ADR-012 哨兵方案）

DuckDB 是**单写者文件锁**：tdx2db（独立 Go 进程）写库期间，任何读者（Fastify 的只读 instance）都必须先释放文件锁，否则 tdx2db `Conflicting lock` 失败。ADR-012 的解法是**哨兵 + 读者让锁**：

- `tdx2db.service` 的 `ExecStartPre` 写 `.tdx2db-writing`，`ExecStartPost` 删；
- Node 侧 `startDuckDBWriteSentinelWatcher()` 轮询到哨兵 → `closeDuckDBInstance()`；
- 哨兵存在期间，**所有走 DuckDB 的行情接口一律返回可重试错误（503）**。

⇒ 代价：**写窗口内行情完全不可用**。

### 1.2 为什么现在重新评估（ADR-012 的否决前提已变化）

ADR-012 §4 明确否决过「拆成读写两份 + 原子替换」，理由是：

1. tdx2db 增量更新依赖旧库的 `max(date)` ⇒ 与「写全新文件」互斥；
2. 每天拷贝 **1.24GB**，且当时磁盘仅剩 **6.2GB（87% 已用）**。

现状：

- **第 1 条可在不改 tdx2db 的前提下规避**：tdx2db 仍持续就地增量更新 `quotes.live.duckdb`（它的增量锚点、写入目标始终是同一个 live 文件）；「只读副本」由**更新完成后从 live 派生**，不参与增量判定。
- **第 2 条已不成立**：2026-12-11 实测 `/data` 为 **49G 总量 / 28G 可用（40% 已用）**，1~2 份 1.24GB 快照的磁盘成本可承受。
- 新增需求：**远程 agent（Quack / MCP）要读库，且绝不能误写/被半写库影响**，只读快照是物理级隔离。

### 1.3 写窗口实测（2026-11-27 ~ 2026-12-11，11 个交易日）

数据源：生产 `system_log(log_type='tdx2db_update')` 的 `duration_s`（systemd `ExecMain*` 时间戳，含重试包装整段耗时）。

| 指标 | 值 |
|---|---|
| 平均（全部 11 天） | **1816s ≈ 30.3 分钟** |
| 平均（仅成功 10 天） | **1704.5s ≈ 28.4 分钟** |
| 最短 / 最长 | **505s ≈ 8.4 分钟 / 3082s ≈ 51.4 分钟** |
| 超过 C8 阈值 1200s 的天数 | **7 / 11** |

⇒ 哨兵方案下，最近两周行情查询**平均每天中断约半小时**，最长约 51 分钟；且多数交易日 C8 会 WARN（阈值与实际偏离，见 §12）。

---

## 2. 决策

> **tdx2db 只写 `quotes.live.duckdb`；所有读者只读 `quotes.duckdb`（每日从 live 派生的快照）；快照用「同文件系统内原子 rename」替换；读者通过代际标记感知变化并重开。**

配套三条硬约束：

1. **写者互斥**：`update + publish` 整体用 `flock` 串行化，任何时刻只有一个写者（定时 / 手动补跑走同一加锁入口）。
2. **发布前校验门 + 失败自动回退**：坏快照不得上架；**自动回退只由确定性结构探测触发**，C1-C12 一律只告警、不自动回退（见 §4.4）。
3. **读者永不打开 live**：读路径只指向 serve 快照，从根上消除与 tdx2db 的文件锁竞争。

---

## 3. 架构与文件布局

```
/opt/invol/IA_Prod/
├── quotes.live.duckdb          # 仅 tdx2db 写（TDX2DB_DBURI）；不对外服务
├── quotes.duckdb               # 服务快照（DUCKDB_PATH）；所有读者只读；每日原子替换
├── quotes.duckdb.prev          # 上一版快照（硬链接旧 inode），自动/人工回滚用
├── quotes.duckdb.YYYY-MM-DD    # （可选）按日深回滚快照；默认不启用，QUOTES_SNAPSHOT_KEEP>1 时保留
├── .quotes.live.lock           # flock 写者互斥锁
├── .quotes-generation          # 代际标记（内容=发布标识）；读者据此重开
└── .tdx2db-writing             # 保留为「更新+发布进行中」信号（语义变更，见 §4.5）
```

```
tdx2db.service (systemd, 17:00)
  ExecStartPre  → 写 .tdx2db-writing（更新+发布进行中）
  ExecStart     → flock(.quotes.live.lock) quotes-update
                    ├─ tdx2db cron --dburi duckdb://.../quotes.live.duckdb
                    └─ quotes-publish（派生快照 + 原子替换 + 写代际）
  ExecStartPost → 删 .tdx2db-writing
  ExecStopPost  → 兜底删 .tdx2db-writing

读者（Fastify / MCP / Quack）
  └─ 只读 /.../quotes.duckdb（快照）
       ├─ Fastify/MCP：监听 .quotes-generation → closeDuckDBInstance() → 惰性重开新 inode
       └─ Quack：publish 后 restart（已定：每日重启；蓝绿为可选强化）
```

环境变量（建议）：

| 变量 | 值 | 说明 |
|---|---|---|
| `DUCKDB_PATH` | `.../quotes.duckdb` | 读者读的快照（保持不变即可） |
| `TDX2DB_DBURI` | `duckdb:///.../quotes.live.duckdb` | **改指 live**（原指向 quotes.duckdb） |
| `DUCKDB_GENERATION_FILE` | `.../.quotes-generation` | 代际标记路径 |
| `TDX2DB_WRITE_SENTINEL` | `.../.tdx2db-writing` | 保持，但语义改为「进行中」 |

---

## 4. 关键机制

### 4.1 更新 + 发布流程

```bash
# quotes-update（systemd ExecStart 实际执行体；全程持锁）
flock -n /opt/invol/IA_Prod/.quotes.live.lock /usr/local/bin/quotes-update
```

`quotes-update` 语义：

1. `tdx2db-run` 跑 `tdx2db cron --dburi duckdb://.../quotes.live.duckdb`（保留 ADR-031 的 unit 内重试）；
2. 仅在退出码 0 时执行 `quotes-publish`；失败则退出非 0，systemd 记 failed，沿用现有告警链路；
3. `quotes-publish` 成功后写代际标记，systemd `ExecStartPost` 再撤哨兵。

> 手动补跑（`quoteRerun.ts`）**必须走同一入口**（`systemctl start tdx2db.service` 或同一个 `quotes-update`），不得再直接 `exec tdx2db` 绕过 publish 与 flock。

### 4.2 原子替换（`quotes-publish`）

```bash
LIVE=/opt/invol/IA_Prod/quotes.live.duckdb
SERVE=/opt/invol/IA_Prod/quotes.duckdb
TMP=/opt/invol/IA_Prod/.quotes.publish.duckdb      # 必须与 SERVE 同目录/同文件系统
GEN=/opt/invol/IA_Prod/.quotes-generation

rm -f "$TMP"
# 异常兜底：任何退出（成功/失败/中断）都清理半成品 TMP，避免残留被误用
trap 'rm -f "$TMP"' EXIT
# 1) 从 live 生成一致快照
#    ⚠️ 2026-12-12 实测：当前 DuckDB（@duckdb/node-api 1.5.x）不支持 VACUUM INTO
#    （Parser Error: syntax error at or near "INTO"），改用：
#      READ_ONLY 打开 LIVE → ATTACH '$TMP' AS snap (READ_WRITE)
#      → COPY FROM DATABASE <live> TO snap → DETACH snap
#    实测会一并复制视图，DETACH 后无 .wal 残留。失败同样清理 TMP 并非 0 退出
duckdb "$LIVE" -c "ATTACH '$TMP' AS snap (READ_WRITE); COPY FROM DATABASE <live> TO snap; DETACH snap;" || { rm -f "$TMP"; exit 1; }
# 2) 发布前校验门（见 §4.4）；失败同样清理 TMP
quotes-verify "$TMP" || { rm -f "$TMP"; exit 1; }
# 3) 落盘，避免崩溃后 rename 指向未刷新数据
sync "$TMP"; sync "$(dirname "$TMP")"
# 4) 留上一版（硬链接旧 inode；零拷贝、无「文件不存在」空窗）
ln -f "$SERVE" "$SERVE.prev" 2>/dev/null || true
# 5) 原子替换：单次 rename，SERVE 始终存在
mv -f "$TMP" "$SERVE"
chown invol:invol "$SERVE"; chmod 0600 "$SERVE"
# 6) （可选）按日保留深回滚快照：ln -f "$SERVE" "$SERVE.$(date +%F)"
# 7) 写代际标记，通知读者重开
printf '%s %s\n' "$(date +%s%N)" "$$" > "$GEN"
```

约束：

- **必须同文件系统**：跨挂载点的 `mv` 是「拷贝+删除」，不原子。
- **禁止「先删旧再 mv」**：会产生 `SERVE` 不存在的空窗；要回滚版本用硬链接保留旧 inode。
- **禁止裸 `cp` 替代数据库级复制**：live 可能带 `.wal`，`cp` 会拷到不一致状态。
- **必须清理目标旁残留 `.wal`**：读者只读不产 WAL，`COPY FROM DATABASE` 产物也不带；若历史遗留 `quotes.duckdb.wal`，替换前删除。
- **复制失败/中断必须清理 TMP**：磁盘不足等中途失败会留下不完整文件；实现须在 finally 中 `rm -f "$TMP"`，确保半成品不会被误 rename 或误用。

### 4.3 读者重开

**Fastify / MCP（同进程，复用 `closeDuckDBInstance()`）**

`resolveDuckDBPath()` **每次连接读 env**，只要关闭 instance，下次查询就会重开同一路径的新 inode，无需重启进程：

```ts
// 与 startDuckDBWriteSentinelWatcher 并列，放 db/duckdb.ts
const genPath = process.env.DUCKDB_GENERATION_FILE ?? '/opt/invol/IA_Prod/.quotes-generation';
let lastGen = '';
export function startDuckDBGenerationWatcher(pollMs = 1000): void {
  const s = singleton();
  if (s.genWatcher) return;
  lastGen = readGen();
  s.genWatcher = setInterval(() => {
    const g = readGen();
    if (g && g !== lastGen) { lastGen = g; void closeDuckDBInstance(); }
  }, pollMs);
  s.genWatcher.unref?.();
}
```

与哨兵 watcher 共用同一个**幂等 `closeDuckDBInstance()`**，避免双重关闭竞态（ADR-012 §2.4 第 8 条）。

**Quack（独立常驻进程）**

`rename` 不切换已打开句柄，必须让其重新 attach：

- **已定（2026-12-11 owner）**：publish 后 `systemctl restart quack.service`（短暂 <1s 不可用）；
- 蓝绿（可选强化，暂不投入）：`quotes.a` / `quotes.b` + 两个 Quack 实例 + Caddy 切上游。

### 4.4 发布前校验门 + 发布后探测

**发布前（必做，等于隐式回滚）** `quotes-verify`：

- 以 `READ_ONLY` 打开 TMP；
- `SELECT 1`；`SELECT max(date) FROM raw_kline_daily` 等于预期交易日；
- 关键表存在且行数 > 0（`raw_kline_daily` / `raw_basic_daily` / `raw_symbol_name`）；
- 失败 → **不替换**，旧 `SERVE` 继续服务（读者全程无感），`quotes-update` 退出非 0。

**发布后（默认开启，仅结构探测）** 轻量探测新 `SERVE`（同上检查）：

- 失败 → **自动回退**（§4.6）+ 写代际 + 通知重开 + 退出非 0 → 走现有告警。
- 只认**确定性结构硬失败**；探测失败先重试一次，避免瞬时抖动误判；**C1-C12 的任何 WARN/ERROR 都不触发回退**。

> 完整 C1-C12 校验成本高、且含外部源（C11/C12）与历史阈值漂移，**不放进发布门、也不驱动自动回退**；仍在 17:01 按现状执行并**只告警**。异常处理沿用 ADR-018：不自动补跑。

### 4.5 校验等待语义（哨兵用途变更；分两阶段）

**决策（owner 2026-12-11）：先保留哨兵，快照方案稳定后再删除。**

**阶段 1（过渡期，改动最小）**

- 哨兵 `.tdx2db-writing` **保留**，语义从「读者必须让锁」改为「更新+发布进行中」；
- `scheduler.ts` 的 `waitForQuoteUpdateWindow()` 逻辑不变：哨兵存在则等待其消失（窗口上限仍为 85 分钟，覆盖 §1.3 的最长 51 分钟与 ADR-031 重试预算）；
- **仅退役** `startDuckDBWriteSentinelWatcher()` 里「见哨兵就 close」的让锁行为（读者已不读 live，无需让锁）。

**阶段 2（快照方案稳定后）**

- 将 `waitForQuoteUpdateWindow()` 改为轮询 systemd 单状态（复用现成的 `readTdx2dbRunStatus()`；publish 在 `ExecStartPost` 时，`ActiveState` 天然覆盖「更新 + 发布」全程）；
- 删除哨兵文件及 `getDuckDBWriteSentinelPath` / `isDuckDBWriteSentinelPresent` / `syncDuckDBWriteSentinel` / `start|stopDuckDBWriteSentinelWatcher` 与对应测试；
- 可一并删除 `ExecStartPre` 的 `sleep 5`（不再需要给读者留释放锁的时间）。
- 备选信号：等 `.quotes-generation` 变化，或轮询快照 `hasQuoteDataOn(date)`（不作为首选）。

### 4.6 回滚

| 层级 | 触发 | 动作 |
|---|---|---|
| **发布前校验失败（隐式回滚）** | TMP 校验不过 | 不 rename，旧 `SERVE` 继续服务 |
| **发布后自动回退** | 新 `SERVE` 探测失败 | 原子切回 `.prev` → 写代际 → 通知重开 → 告警 |
| **人工深回滚** | 事后发现数据错误 | 默认只能回到 `.prev`（上一版）；若配置了 `QUOTES_SNAPSHOT_KEEP>1`，可选 `quotes.duckdb.YYYY-MM-DD`，同样原子切换 + 通知重开 |
| **磁盘治理** | 快照稳定后 | 默认只留 `.prev`；`QUOTES_SNAPSHOT_KEEP>1` 时按保留数清理日期快照（注意：旧 inode 空间在最后持有者关闭后才释放） |

回滚命令（原子，无空窗）：

```bash
ln -f "$SERVE.prev" "$SERVE.rollback"
mv -f "$SERVE.rollback" "$SERVE"
printf '%s %s\n' "$(date +%s%N)" "rollback" > "$GEN"
systemctl restart quack.service   # 或蓝绿切上游
```

> 回滚之所以干净，前提是快照为「自包含、无 `.wal`」；若旧版本带 `.wal`，必须连同 `.wal` 一起恢复。

### 4.7 写者互斥（新增）

现状并发写只靠「systemd 单实例 + DuckDB 文件锁让输家报错」兜底，属隐式约定；手动补跑的 `exec` 兜底会绕过 systemd。本设计必须显式化：

- 定时与手动补跑**统一**走 `flock -n .quotes.live.lock quotes-update`；
- 抢不到锁 → 返回「更新进行中，请稍后」（手动接口 409/503），**不排队、不并写**；
- `VACUUM INTO` 也在锁内，杜绝「边写 live 边派生快照」。

---

## 5. 组件改动清单（示意，实施时按任务拆分）

| 组件 | 改动 |
|---|---|
| `deploy/tdx2db.service` | `TDX2DB_DBURI` 指向 `quotes.live.duckdb`；`ExecStart` 改为 `quotes-update`；`ExecStartPost` 先 publish 成功再撤哨兵 |
| `deploy/tdx2db-run.sh` | 写入目标改 live；保持 ADR-031 重试 |
| **新增** `deploy/quotes-update` / `quotes-publish` / `quotes-verify` | 发布管线（见 §4.1/§4.2/§4.4） |
| `apps/backend/src/db/duckdb.ts` | 新增代际 watcher；**阶段 1** 退役哨兵 watcher 的 close 行为、保留哨兵作进度信号；**阶段 2** 删除哨兵整套逻辑；`closeDuckDBInstance()` 幂等保持 |
| `apps/backend/src/services/scheduler.ts` | **阶段 1** 等待语义不变（哨兵）；**阶段 2** 改为 systemd 状态轮询 |
| `apps/backend/src/services/quoteRerun.ts` | 退役 `enterDuckDBWriteWindow()` 的「让锁」；改为统一走 `quotes-update` + flock；`RerunResult` 语义对齐 |
| `apps/backend/src/services/backup.ts` | 备份读快照（`resolveDuckDBPath()` 已指快照），与其他只读进程共存；无需哨兵 |
| `.env.local` / `.env.template` / `docs/deploy.md` | 新增 `TDX2DB_DBURI=live`、`DUCKDB_GENERATION_FILE`；补充目录权限与回滚演练步骤 |
| Quack / MCP | 只读快照；Quack 需 publish 后重启或蓝绿 |

---

## 6. 安全与权限

- **物理只读隔离**：给远程 agent 的 Quack 指向快照，即使 token 泄漏也无法改生产 live。
- **权限（ADR-009）**：`quotes.live.duckdb` 与快照均属 `invol`，快照 `0600`；目录属主精确 `chown`（**不用** `chown -R`）。
- **发布脚本以 root 或 invol 运行**：写文件后必须 `chown invol:invol`，否则读者打不开。
- **不扩大攻击面**：不新增对外 HTTP 回调；MCP/Quack 只读访问走既有网络边界（127.0.0.1 + Caddy TLS + token）。

---

## 7. 失败模式与降级

| 场景 | 行为 |
|---|---|
| tdx2db 失败（重试耗尽） | 不 publish；哨兵撤除；`tdx2db_update/ERROR` + 告警（现状不变） |
| tdx2db 成功但当天无数据 | 现有逻辑触发一次补跑（走同一 `quotes-update`）；补跑后仍无数据 → ERROR + 告警 |
| `VACUUM INTO` 失败 / 磁盘不足 | publish 非 0；旧快照继续服务；unit failed + 告警 |
| 发布前校验失败 | 不替换；旧快照继续服务；非 0 + 告警 |
| 发布后探测失败 | 自动切回 `.prev` + 代际 + 告警（仅确定性结构硬失败；先重试一次） |
| C1-C12 校验 WARN/ERROR | **只告警，不自动回退、不自动补跑**（含 C11/C12 外部源；见 ADR-018） |
| 读者重开失败 | 保留旧 instance 继续读旧快照（数据略旧但可用）；下次代际变化重试 |
| Quack 重启窗口 | 每日重启短暂不可用（<1s）；蓝绿零停机为可选强化 |
| 两个写者并发 | flock 拒绝后到者，返回「更新进行中」；不产生坏快照 |

---

## 8. 代价（明确接受）

- **磁盘**：常驻 `live` + `serve` + `.prev` ≈ 3 × 1.24GB；默认只留 `.prev`，`QUOTES_SNAPSHOT_KEEP>1` 时按保留数增加。
- **每日额外 I/O**：一次 `VACUUM INTO` 1.24GB（离线于读者，不影响可用性）。
- **发布/重开逻辑复杂度**：新增发布脚本、代际 watcher、flock、回滚路径。
- **数据新鲜度**：读者看到的是「上一次发布」的快照；日线场景可接受（更新仍每日一次）。
- **Quack 重启**：简单版有短暂不可用；零停机需蓝绿，运维更复杂。
- **仍需一次「发布」动作**：只是把「让锁停服」换成「后台派生 + 原子切换」。

---

## 9. 备选方案与否决理由

| 方案 | 评估 |
|---|---|
| **维持 ADR-012 哨兵让锁**（基线） | ✅ 简单、已验证；❌ 写窗口内行情不可用（实测均值 30.3 分钟），远程 agent 首当其冲、且失败重试日可长达 ~75 分钟 |
| Quack/ MCP 直连活库 | ❌ 与 tdx2db 文件锁冲突；agent 拿到写 token 可改库；写窗口不可用 |
| 每次查询开/关 instance | ❌ 仅概率性降低撞锁；并发档性能更差；无确定性 |
| Quack 让 tdx2db 改走协议（单写者） | ❌ tdx2db 直写文件，不改二进制无法接入 |
| **只读快照 + 原子替换（本 ADR）** | ✅ 物理隔离、写窗口不中断、可回滚、防误写；❌ 复杂度与磁盘成本 |
| 蓝绿双快照 + Caddy 切上游 | ✅ 零停机（本 ADR 的可选强化）；❌ 运维更重，作为 §4.3 的进阶选项 |

---

## 10. 验收锚点（可自动验证）

1. **锁分离**：tdx2db 写 live 时，读快照的查询**持续成功**（无 503 写窗口）。
2. **原子性**：替换期间并发 `open(SERVE)` 不出现 `ENOENT`；随机抽样读到的要么是完整旧版、要么是完整新版。
3. **一致性**：发布后快照 `max(date)` == 当日；两张关键表行数 > 0；`SELECT 1` 通过。
4. **重开**：写代际后，Fastify 在 ≤ 2×pollMs 内关闭旧 instance，下一次查询读到新 inode（可用 `PRAGMA database_size`/`max(date)` 断言）。
5. **回滚**：注入坏快照 → 发布前校验失败不替换；发布后探测失败自动回退到 `.prev`，读者随之重开。
6. **互斥**：两个 `quotes-update` 并发，后者立即失败返回「更新进行中」，且不产生第二个快照。
7. **权限**：快照 `0600`、属主 `invol`；`invol` 可读、其他普通用户不可读。
8. **无 `.wal` 残留**：替换后 `SERVE.wal` 不存在。
9. **告警**：任一 publish 失败路径都会落 `system_log` 并触发企业微信告警（沿用现有链路）。

---

## 11. 落地步骤（建议分阶段）

1. **准备**：拆分 `quotes.live.duckdb`（从现有 `quotes.duckdb` 复制一份或原地重命名后初始化）；更新 `.env` 与 systemd。
2. **发布管线**：实现 `quotes-update` / `quotes-publish` / `quotes-verify`，先**只派生 + 校验**（不上架），观察快照质量。
3. **切换读路径**：`DUCKDB_PATH` 指向快照；加代际 watcher；Fastify 先跑通「替换后重开」。
4. **接 Quack/MCP**：只读快照；Quack 已定**每日重启**（蓝绿为可选强化）。
5. **退役让锁（阶段 1）**：移除哨兵 watcher 的 close 行为；统一手动补跑到 `quotes-update`。
6. **回滚演练**：在校验门、发布后探测、人工深回滚三条路径各演练一次并留档。
7. **删除哨兵（阶段 2，稳定后）**：把等待改为 systemd 状态轮询，删除哨兵文件与相关测试，移除 `ExecStartPre sleep 5`。

---

## 12. 已裁决（2026-12-11 owner 逐项确认）

| # | 议题 | 结论 |
|---|---|---|
| A1 | 是否采纳读写分离 + 只读快照 + 原子替换 | **采纳**；修订 ADR-012 的「读者让锁」机制 |
| B1 | 哨兵去留 | **先保留**为「更新+发布进行中」信号，快照方案稳定后再删除、改用 systemd 状态轮询（§4.5 / §11） |
| B2 | Quack 刷新方式 | **每日重启**（`systemctl restart quack`）；蓝绿零停机为可选强化，暂不投入 |
| C1 | 快照保留深度 | **默认只留 `.prev`**；`QUOTES_SNAPSHOT_KEEP` 可调大（默认 1） |
| C2 | 发布后自动回退 | **默认开启**，仅由**确定性结构探测**触发；C1-C12 一律只告警、不自动回退 |
| D1 | C8 阈值（最近两周均值 30.3 分钟、7/11 天超 1200s） | **暂不改**；先拆分「首跑耗时 / 含重试总耗时」观测，再单独修订 ADR-023 |
| D2 | 文件权限 | `invol:invol`、`0600`；远程 agent 只读快照 |
| D3 | 迁移与演练 | 分阶段（§11）；校验门 / 发布后探测 / 人工深回滚各演练一次并留档 |
| D4 | Quack/MCP 网络与凭证 | 只读快照 + `127.0.0.1` + Caddy TLS + Bearer token，不裸露 |
| D5 | `ExecStartPre sleep 5` | 阶段 2 随哨兵一起删除 |
| E1 | 文档同步 | 实施后更新 `docs/deploy.md`（目录布局 / 发布 / 回滚 / 演练） |

---

## 13. 与现有决策的关系

- **修订 ADR-012**：保留「写窗口 + 哨兵宣告窗口」的**概念**；退役「读者让锁/主动让锁」的机制；撤销 ADR-012 §4 对「读写两份」的否决（前提已变，见 §1.2）。哨兵作为过渡信号先保留，阶段 2 删除（§4.5）。
- **不取代** ADR-009（权限）、ADR-018（不自动补跑；本 ADR 的「自动回退」是回滚数据版本，不是重跑 tdx2db）、ADR-023（C8 阈值，§12 已裁决暂不改、先拆分观测）、ADR-031（重试保留）。
- **实施后**需同步 `docs/deploy.md`（目录布局、发布/回滚/演练）与 Nginx/Caddy（若接 Quack）。
