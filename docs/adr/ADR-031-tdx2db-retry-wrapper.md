# ADR-031 —— 行情更新失败自动重试（同一 systemd unit 内重试，重试耗尽才告警）

| 项 | 值 |
|---|---|
| **状态** | ✅ 已接受（2026-11-28，owner 要求「加失败告警重试」） |
| **落地** | `deploy/tdx2db-run.sh`（新增）、`deploy/tdx2db.service`、`deploy/deploy.sh`、`apps/backend/src/services/scheduler.ts`、`apps/backend/src/services/quoteUpdateStatus.ts`、`apps/backend/src/services/alert.ts` |
| **关联事故** | 2026-11-26 生产行情更新失败（上游 `tdx.com.cn` 连接被拒，`exit_code=1`） |
| **关联文档** | `docs/deploy.md`「17:00-17:05 Cron 链路」「DuckDB 行情更新」、`.env.template` |
| **不取代** | 不取代 ADR-012（写窗口协议）、ADR-018（校验 WARN/ERROR 不补跑）、ADR-023（C8 的 1200s 阈值）；仅调整 unit 的 `TimeoutStartSec` 与重试包装 |

---

## 1. 背景（生产实测，非估计）

2026-11-26 17:00（北京时间）`tdx2db.service` 下载
`https://www.tdx.com.cn/products/data/data/g4day/20261126.zip` 时连续 3 次
`connect: connection refused`，17:16:38 以 `exit_code=1` 退出；17:01 校验按设计
跳过当日 C1-C12 并写 `tdx2db_update/ERROR`。次日 17:00 自动补下了 11-26、11-27
两天数据，但**11-26 当天的信号/除权/备份全部缺失**。

现有能力：

- 告警已有：`scheduler.ts` 的 `notifyQuoteChainFailure()` → `alert.ts`，17:01 终态推送企业微信；
- 重试没有：只有「tdx2db 报成功但当天无数据」分支会调用 `rerunQuoteUpdate()`；
  `update.state === 'FAIL'` 直接跳过并告警。

## 2. 决策

### 2.1 在同一 systemd unit 的 `ExecStart` 内重试

新增 `/usr/local/bin/tdx2db-run`（源 `deploy/tdx2db-run.sh`），默认 **2 次尝试、
间隔 300 秒**；单次尝试由 `TDX2DB_ATTEMPT_TIMEOUT_SEC=1800` 限时，避免一次挂起
吃掉整个重试预算。`tdx2db.service` 的 `ExecStart` 改调该脚本，`TimeoutStartSec`
从 1800 放宽到 **4500（75 分钟）**，覆盖「2 × 30 分钟 + 5 分钟间隔 + ExecStartPre」。

关键点：`ExecStartPre` 写入的 `.tdx2db-writing` 哨兵在整个重试期间**持续存在**，
17:01 的 Node 校验会一直等到最终一次尝试结束：

- 重试成功 → 继续执行当天 C1-C12 校验 → 信号 → 除权 → 备份；
- 两次都失败 → 现有 `tdx2db_update/ERROR` 与企业微信告警在终态触发。

### 2.2 Node 等待窗口与判定时限同步放宽

- `scheduler.ts`：`DEFAULT_QUOTE_UPDATE_WAIT_MS` 65 → **85 分钟**；
- `quoteUpdateStatus.ts`：`MAX_RUN_AGE_MS` 75 → **150 分钟**，避免 70 分钟的
  正常重试被误判为「不属于本轮」。

### 2.3 告警 webhook 自身也重试

`alert.ts` 增加发送重试：默认 **3 次、间隔 1000ms**（`ALERT_RETRY_ATTEMPTS` /
`ALERT_RETRY_DELAY_MS`）。只有全部尝试失败才释放 `(date, kind)` 去重名额并写
`alert/ERROR`，避免 webhook 抖动丢告警。

## 3. 后果

**正面**

- 瞬时网络故障（如 11-26 的连接被拒）有机会在当天恢复，不再丢整条盘后链路；
- 重试期间哨兵不消失，17:01 不会把「等待重启」误判为「本轮已结束」；
- 告警只在重试耗尽后触发，减少「其实已自动恢复」的误报；
- webhook 抖动不再直接丢告警。

**负面 / 代价**

- 失败日盘后链路最晚可能推迟到 ~18:15（服务总超时 75 分钟），信号/备份相应后移；
- 重试成功日的总耗时可能超过 C8 的 1200s 阈值 ⇒ 当日 C8 会 WARN（提示发生过重试，
  属预期；ADR-023 的阈值本身不变）；
- 上游长时间故障（> 重试窗口）仍需次日增量补数，但当天信号不会自动补跑
  （既有行为，见 ADR-018）；
- `TimeoutStartSec` 与 Node 等待窗口是**成对参数**，后续调整必须同步改三处
  （unit、`scheduler.ts`、`quoteUpdateStatus.ts`）。

## 4. 备选方案与否决理由

| 方案 | 否决理由 |
|---|---|
| systemd `Restart=on-failure` + `RestartSec` | `ExecStopPost` 会在 `RestartSec` 期间删除哨兵，Node 可能看到 `activating/auto-restart` 而跳过当天链路；重试次数与总时长也难以与 Node 等待窗口对齐 |
| 独立重试 timer（18:00 / 20:00） | 不阻塞 17:01 链路，但 17:02 信号已经跑过；即使 18:00 补数成功，当天信号仍缺失，需额外补跑逻辑 |
| 只在 Node 17:01 内重试 | 需要 Node 主动让锁并等待外部进程，逻辑更复杂；且与现有 `rerunQuoteUpdate()` 的 systemctl 降级链耦合，容易与写窗口协议冲突 |
| 不加重试，仅告警 | 11-26 已证明告警不能恢复数据；次日补数会丢失当天信号 |

## 5. 验证

- **配置层**：`cronSequence.test.ts` 断言 unit 使用 `tdx2db-run`、`TimeoutStartSec=4500`、
  `TDX2DB_ATTEMPTS=2`、`TDX2DB_RETRY_DELAY_SEC=300`、`TDX2DB_ATTEMPT_TIMEOUT_SEC=1800`；
- **脚本层**：`tdx2dbRetry.test.ts` 用假 tdx2db 验证「首次失败第二次成功」「全部失败」
  「只尝试 1 次」「非法次数回退」；
- **判定层**：`quoteUpdateStatus.test.ts` 验证 70 分钟的运行仍判 SUCCESS；
- **告警层**：`alert.test.ts` 验证首次失败后重试成功、连续失败只写一条终态日志；
- **生产**：部署后下一次 17:00 观察 `journalctl -u tdx2db.service` 是否出现
  `[tdx2db-run] 第 N 次`，以及 `system_log.tdx2db_update` 的终态。
