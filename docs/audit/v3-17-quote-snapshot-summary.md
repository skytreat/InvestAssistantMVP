# V3.17 行情读写分离 — 实现汇总（给人工审阅）

> 日期：2026-12-12。范围：ADR-034 任务 T161~T169 的代码落地（两批 PR）。
> 本文记录自主决策与部署衔接点，供人工确认；生产迁移动作不在代码 PR 内执行。
> **更新（2026-12-13）**：生产迁移 ✅ 已完成（owner 确认）；T167 观察窗自本日起算，≥5 个交易日稳定后评估删哨兵。

## 已落地

| 任务 | 内容 | PR |
|---|---|---|
| T161 | live/serve 拆分：`quotes.live.duckdb`（仅 tdx2db 写）/ `quotes.duckdb`（只读快照）；`quotes-migrate` 从现有库派生 live（保留历史，不空库重建）；权限 `invol:invol 0600` | #208 |
| T162 | `quotes-update`（flock 包住 update+publish）+ `quotes-publish`/`quotes-verify`：同目录复制 → 结构门 → 保留 `.prev` → 原子 rename → fsync → 代际标记 | #208 |
| T163 | 读者代际重载：`.quotes-generation` watcher → close 旧 instance → 下次查询读新 inode；`QUOTES_SNAPSHOT_MODE` 默认关（兼容未拆分部署） | #208 |
| T164 | Quack：发布成功可选重启钩子（`QUOTES_RESTART_QUACK`，默认关，best-effort）；MCP 若与 Fastify 同进程已由 T163 覆盖 | 本批 |
| T165 | 手动补跑统一走 `quotes-update`/`systemctl`，与定时共享 flock；抢锁（退出 75）→ HTTP 409 `QUOTE_UPDATE_IN_PROGRESS`；指纹判定保留 | 本批 |
| T166 | 发布后结构探测：仅硬结构失败自动回退 `.prev` + 写代际 + 状态文件防抖（1h 冷却）；探测先重试一次；C1-C12 永不触发 | 本批 |
| T168 | C8 拆分：`tdx2db-run` 落逐次耗时到 `.tdx2db-run-status.json`，17:01 归集 `first_attempt_duration_s`/`attempts`/`retry_overhead_s`；C8 仍按总量判定，阈值 1200s 不变 | 本批 |
| T169 | `docs/deploy.md` 目录布局/发布/回滚/演练补齐；本文即汇总落档 | 本批 |

## 自主决策（无需人工确认）

1. **快照复制不用 `VACUUM INTO`**：当前 DuckDB v1.5.6 实测不支持该语法（Parser Error）。
   改为 `ATTACH + COPY FROM DATABASE + DETACH`，表/视图均复制、无 `.wal` 残留。
2. **T167 延期**：哨兵删除须等生产完成 live 拆分且快照稳定运行（建议 ≥5 个交易日）后再做；
   本批只做预备——`waitForQuoteUpdateWindow` 在哨兵缺失时回退 systemd 状态轮询，
   哨兵 API 与测试保留。直接删哨兵会破坏未拆分部署的旧模式。
3. **T164 Quack 重启默认关**：`invol` 用户未必有重启别人服务的权限，故做成
   `QUOTES_RESTART_QUACK=1` 才尝试、失败只告警。蓝绿切换留待 Quack 实际部署时再定。
4. **T166 回退后抛错（发布失败）**：回退后以非 0 退出，让 systemd/17:01 告警链路报警；
   冷却期内再次硬失败则保留现场抛错，不反复回退。无 `.prev`（首次发布）失败时保留新快照并抛错（无从回退）。

## 上线顺序（人工执行）

1. 部署本批代码（live 缺失时 `quotes-update` 自动退化旧模式，不中断）。
2. 停 Fastify 与 timer，执行 `quotes-migrate --source <现有 serve>` 派生 live。
3. `.env.local` 置 `QUOTES_SNAPSHOT_MODE=1`，重启 Fastify，恢复 timer。
4. 观察至少 5 个交易日的 17:00 发布与 17:01 校验，再排 T167 删哨兵。

## 验证

- 后端 typecheck / tsup build / eslint / prettier 通过。
- 新增与回归单测：`quoteSnapshot`（含 T166 两例）、`duckdbGeneration`、`quoteRerun`（含 quotes-update 两例）、`quoteUpdateStatus`（T168 三例），及 `duckdbSentinel`/`cronSequence`/`schedulerGate` 回归。
