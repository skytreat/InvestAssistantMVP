# 部署指南

服务器：OCI 云数据库 ARM 2C12G Ubuntu 24.04

代码路径：`/opt/invol/InvestAssistantMVP`

运行目录：`/opt/invol/IA_Prod/app`（后端 dist + prod `node_modules` + `packages/core`）

DuckDB 行情库：`/opt/invol/IA_Prod/quotes.duckdb`

SQLite 业务库：`/opt/invol/IA_Prod/data/business.db`

前端静态产物：`/opt/invol/IA_Prod/frontend/dist`

> **2026-10-23 生产部署修订**
>
> - 后端不再只复制 `dist`：运行目录同时包含生产 `node_modules` 与 `packages/core/dist`，
>   避免 `ERR_MODULE_NOT_FOUND` / `@invest/core` 缺失。
> - 生产配置**只读取** `/opt/invol/IA_Prod/.env.local`，部署脚本不再用仓库内 `.env.local` 覆盖。
> - 后端/前端均先写 staging 再原子切换；健康检查失败自动回滚到 `app.old`。
> - Caddy 为可选前置依赖；未安装或未提供 `CADDY_DOMAIN` / `CADDY_EMAIL` 时跳过，不再中断部署。
> - `tdx2db.service` 的写窗口哨兵与 `ExecStopPost` 故障清理已纳入仓库。

## 前置条件

- Ubuntu 24.04，root 权限
- Node.js ≥22（脚本仅在缺失时安装 22；不会把更高版本降级）
- `tdx2db` 预编译二进制（脚本首次自动安装，可按 `TDX2DB_VERSION` 指定版本）
- 生产环境文件 `/opt/invol/IA_Prod/.env.local`（首次执行会生成模板或迁移旧配置并停止）
- Caddy（可选；需要 HTTPS 时安装，并准备域名与 ACME 邮箱）
- 如使用 Caddy：DNS 已指向服务器，80/443 已放行

## 一键部署

```bash
cd /opt/invol/InvestAssistantMVP

# 第一次执行：生成模板，或从旧 /opt/invol/.env.local 迁移后退出
sudo bash deploy/deploy.sh

# 填写生产配置（至少 JWT_SECRET；建议填 TUSHARE_TOKEN）
sudo vim /opt/invol/IA_Prod/.env.local

# 再次执行
sudo bash deploy/deploy.sh
```

需要 HTTPS 时：

```bash
sudo CADDY_DOMAIN=invest.example.com \
     CADDY_EMAIL=admin@example.com \
     bash deploy/deploy.sh
```

脚本自动完成：

1. 安装系统依赖；Node 缺失时安装 22；首次安装 tdx2db
2. 创建 `invol` 用户和 `/opt/invol/IA_Prod/{data,backup,secrets,plugins,frontend}` 目录
3. 校验 `/opt/invol/IA_Prod/.env.local`（不覆盖生产文件，不复制开发机配置）
4. `npm ci` → 根目录 `npm run build`（core → backend → frontend）→ `npm prune --omit=dev`
   （在仓库目录构建，不触碰 `/opt/invol/IA_Prod/app` 的运行副本，构建期间服务照常可用）
5. 组装 `/opt/invol/IA_Prod/app`，验证所有生产依赖（含 native 模块）可加载
6. 原子切换后端与前端产物
7. 安装 systemd units、启动 timer、首次初始化 DuckDB（如缺库）
8. 启动 Fastify 并做 `/api/health` 健康检查；失败自动回滚 `app.old`
9. Caddy 已安装且提供域名/邮箱时渲染配置并校验；否则跳过

常用选项：

```bash
# 复用已有 dist / node_modules（不重新 npm ci/build）
sudo bash deploy/deploy.sh --skip-build

# 指定 tdx2db 版本 / 校验压缩包（可选）
sudo TDX2DB_VERSION=v2026.8.12 TDX2DB_SHA256=<sha256> bash deploy/deploy.sh
```

## 目录布局

```text
/opt/invol/
├── InvestAssistantMVP/      # 代码仓库（git pull 的位置）
└── IA_Prod/                 # 生产运行根目录
    ├── app/                 # 后端运行目录（root 只读，systemd WorkingDirectory）
    │   ├── dist/            # apps/backend/dist
    │   ├── node_modules/    # 生产依赖（含 native）
    │   ├── packages/core/   # @invest/core package.json + dist
    │   └── package.json     # apps/backend/package.json（type=module）
    ├── app.old/             # 上一版本，健康检查失败时自动回滚
    ├── data/business.db     # SQLite 业务库（invol 可写）
    ├── backup/              # 17:05 备份目录（invol 可写）
    ├── plugins/strategies/  # 自定义插件（invol 可写）
    ├── secrets/             # 敏感文件（700 invol）
    ├── frontend/dist/       # Caddy 静态根
    ├── frontend/dist.old/   # 上一版本前端
    ├── quotes.duckdb        # 只读快照（Fastify/插件/C1-C12 读取；ADR-034）
    ├── quotes.live.duckdb   # tdx2db 唯一写入目标（读者不打开）
    ├── quotes.duckdb.prev   # 上一版快照（硬链接，保留一份）
    ├── .quotes-generation   # 快照代际标记（读者据此重开）
    ├── .quotes.live.lock    # quotes-update 写者互斥锁（flock）
    ├── .tdx2db-run-status.json # 逐次尝试耗时（T168，C8 拆分观测）
    ├── .tdx2db-writing      # tdx2db 写窗口哨兵（运行中存在；阶段 2 删除）
    ├── .deployed-sha        # 最近一次成功部署的 commit（CD 幂等标记）
    └── .env.local           # 生产环境变量（600 invol）
```

## 环境变量

生产文件固定为 `/opt/invol/IA_Prod/.env.local`：

```bash
# JWT 签名密钥（必填；生成：openssl rand -hex 32）
JWT_SECRET=<64位随机十六进制>

# Tushare API Token（C11/C12 校验使用）
TUSHARE_TOKEN=<token>

SQLITE_DB_PATH=/opt/invol/IA_Prod/data/business.db
DUCKDB_PATH=/opt/invol/IA_Prod/quotes.duckdb
BACKUP_DIR=/opt/invol/IA_Prod/backup

# 可选：回测/纸面账本库（默认与 SQLITE_DB_PATH 同目录的 backtest.db）
# BACKTEST_DB_PATH=/opt/invol/IA_Prod/data/backtest.db

# 可选
# PLUGIN_ALLOWED_PATH=/opt/invol/IA_Prod/plugins/strategies
# TDX2DB_WRITE_SENTINEL=/opt/invol/IA_Prod/.tdx2db-writing
# ADR-034 快照模式（完成 live 拆分并验证后置 1；置 1 后读者不再随写窗口 503）
# QUOTES_SNAPSHOT_MODE=1
# TDX2DB_DBURI=duckdb:///opt/invol/IA_Prod/quotes.live.duckdb
# DUCKDB_GENERATION_FILE=/opt/invol/IA_Prod/.quotes-generation
# 发布后结构探测自动回退（默认 structural；off 关闭）
# QUOTES_AUTO_REVERT_ON=structural
# 发布成功后 best-effort 重启 quack.service（默认关闭）
# QUOTES_RESTART_QUACK=0
# ENABLE_QUOTE_BACKUP=false
# LOG_LEVEL=info

# 企业微信机器人 Webhook（可选；留空 = 不推送）
# 行情链路失败（tdx2db 未生效 / 无数据 / C1-C12 ERROR）与 Fastify 进程失败时推送。
# WECOM_WEBHOOK_URL=https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxxxxxx
# ALERT_ENABLED=true
# ALERT_TIMEOUT_MS=5000
# 告警发送失败时的重试（默认 3 次，间隔 1000ms）
# ALERT_RETRY_ATTEMPTS=3
# ALERT_RETRY_DELAY_MS=1000

# Fastify 固定监听 127.0.0.1，仅端口可改
PORT=8080
```

> `HOST` 不是有效配置项：`apps/backend/src/server.ts` 固定监听 `127.0.0.1`。
> 不要把仓库内开发用 `.env.local` 复制到生产。
> `deploy.sh` 会拒绝 `SQLITE_DB_PATH` / `DUCKDB_PATH` / `BACKUP_DIR` 不在
> `/opt/invol/IA_Prod` 下的配置，避免旧路径下误建空库。

## 从旧目录迁移（`/opt/invol` → `/opt/invol/IA_Prod`）

首次切到 `IA_Prod` 时，如果脚本发现旧库仍在 `/opt/invol/data/business.db`、
`/opt/invol/business.db`、`/opt/invol/quotes.duckdb` 或
`/opt/invol/data/quotes.duckdb`，而新目录还没有对应文件，会**停止并提示迁移**，
不会创建空库覆盖。

如果旧生产配置在 `/opt/invol/.env.local`，第一次执行部署脚本会先把它复制到
`/opt/invol/IA_Prod/.env.local` 并改写路径，然后退出。核对配置后，停服迁移数据：

```bash
sudo systemctl stop invest-assistant.service tdx2db-update.timer tdx2db.service

sudo install -d -o invol -g invol -m 750 \
  /opt/invol/IA_Prod/data \
  /opt/invol/IA_Prod/backup \
  /opt/invol/IA_Prod/plugins/strategies
sudo install -d -o invol -g invol -m 700 /opt/invol/IA_Prod/secrets

# SQLite（连同 -wal / -shm）与 DuckDB（连同 .wal）一起迁移
sudo mv /opt/invol/data/business.db* /opt/invol/IA_Prod/data/
# 若旧业务库在 /opt/invol/business.db，则改为：
# sudo mv /opt/invol/business.db* /opt/invol/IA_Prod/data/
sudo mv /opt/invol/quotes.duckdb* /opt/invol/IA_Prod/
# 若旧行情库在 data/ 下，则改为：sudo mv /opt/invol/data/quotes.duckdb* /opt/invol/IA_Prod/

# 备份、插件、secrets：先复制并核对，确认后再清理旧副本
sudo cp -a /opt/invol/backup/. /opt/invol/IA_Prod/backup/
sudo cp -a /opt/invol/plugins/strategies/. /opt/invol/IA_Prod/plugins/strategies/
sudo cp -a /opt/invol/secrets/. /opt/invol/IA_Prod/secrets/

sudo chown -R invol:invol /opt/invol/IA_Prod/{data,backup,plugins,secrets}
sudo chmod 600 /opt/invol/IA_Prod/data/business.db* /opt/invol/IA_Prod/quotes.duckdb*
```

迁移完成后重新执行 `sudo bash deploy/deploy.sh`。旧目录建议保留一段时间，
确认新目录数据完整、服务正常后再清理。

## Systemd 管理

### Fastify 后端

```bash
sudo systemctl status invest-assistant
sudo systemctl restart invest-assistant
sudo journalctl -u invest-assistant -f

# 健康检查（端口默认读 /opt/invol/IA_Prod/.env.local 的 PORT）
bash deploy/healthcheck.sh
```

### asset_class 初判回填（ADR-026，一次性操作）

`invest-assistant.service` 已内置 `Environment=ASSET_CLASS_SYNC_MODE=execute`（ADR-026：
券商导入 / 手工录入后自动增量补齐 `asset_class`）。**首次上线本版本后需跑一次全量回填**，
把历史业务标的判完（此后新标的自动补齐，无需再手动跑）：

```bash
cd /opt/invol/IA_Prod/app
# 先 dry-run 看预览（只读，不写库）
npx tsx src/cli/assetClassSync.ts
# 确认后 execute（自动先 backup 业务库再写；--all 全量审计，缺省只扫「还没定论」的候选）
npx tsx src/cli/assetClassSync.ts --execute
```

REPO_CODES 盲区（`204005/006/009`、`131812~131818`，行情层无 K 线）规则判不出，
若业务样本中出现，用管理端 `setManualClass` 手工补 `cash`（V3-B5 既有登记）。

### 信号定级 / 冷却回填（ADR-029，一次性操作）

> 背景：2026-11-14 生产实测发现**实时链路从不写 `grade` / `expires_at` / `cooldown_until`**
> （定级函数只被区间回放链路调用）⇒ 信号页分级默认档把全部行滤掉、持仓组/自选组两 Tab 全空。
> 本版本起 17:02 实时链路与 admin 手动触发**已补齐**定级/冷却；**上线本版本时需跑一次历史回填**，
> 把上线前生成的信号补上档位与有效期。

```bash
cd /opt/invol/IA_Prod/app
# 先 dry-run 看预览（只读，不写库；默认处理库里所有有信号的交易日）
npx tsx src/cli/assignSignalGrades.ts
# 只看某几天
npx tsx src/cli/assignSignalGrades.ts --from 2026-11-12 --to 2026-11-13
# 确认后 execute（自动先 backup 业务库再写）
npx tsx src/cli/assignSignalGrades.ts --execute
```

> ⚠️ 监控类信号（如 `position_risk_alert`，`sub_category='risk'`）**无 strength ⇒ 保持未分级**，
> 这是既定口径（无强度不定档），回填后它们仍只在「全部」档可见。
> 回填口径与在线链路**同源**（`computeSignalGrades` 只读预览 = `assignSignalGrades` 落库结果）。

### DuckDB 行情更新

```bash
sudo systemctl status tdx2db-update.timer
sudo systemctl list-timers tdx2db-update.timer
sudo journalctl -u tdx2db.service -f
```

`tdx2db.service` 在写库前后创建/删除 `/opt/invol/IA_Prod/.tdx2db-writing`；
`ExecStopPost` 在 tdx2db 失败时也会清理哨兵，避免 Fastify 永久等待写窗口。

**失败自动重试**：`tdx2db.service` 的 `ExecStart` 是 `/usr/local/bin/quotes-update`
（内部 `flock` → `tdx2db-run` 写 live → `quotes-publish` 派生只读快照；锁被占用以
75 退出视为跳过）。`tdx2db-run`（源文件 `deploy/tdx2db-run.sh`）默认 **2 次尝试、
间隔 300 秒**。重试在同一个 ExecStart 内完成 ⇒ 哨兵在整个重试期间持续存在，17:01 的 Node 校验会等到最终一次
尝试结束；重试成功则当天的信号/除权/备份继续执行，两次都失败才写
`tdx2db_update/ERROR` 并推送企业微信。可在 unit 中调整：

```ini
Environment=TDX2DB_ATTEMPTS=2            # 总尝试次数（含首次）
Environment=TDX2DB_RETRY_DELAY_SEC=300   # 失败后的等待秒数
Environment=TDX2DB_ATTEMPT_TIMEOUT_SEC=1800 # 单次尝试上限，超时按失败处理
```

> ⚠️ 不要改用 systemd 的 `Restart=on-failure`：它在 `RestartSec` 期间会先删哨兵，
> Node 可能把「等待重启」误判为本轮已结束而跳过当天链路（ADR-031）。

### 行情快照发布与回滚（ADR-034）

读写分离后，发布链路固定为：tdx2db 只写 `quotes.live.duckdb` →
`quotes-publish` 同目录生成临时快照（`COPY FROM DATABASE`）→ 结构门校验
（能打开、无 `.wal`、必需表/视图、`max(date)` 与源一致、关键表非空、最新日无重复、复权因子最新日与日线最新日一致、单标的因子覆盖齐全、除权日因子跳变符合恒等式）
→ 硬链接保留 `quotes.duckdb.prev` → 原子 `rename` → 写 `.quotes-generation`。
权限统一 `invol:invol` `0600`（ADR-009）。发布后还会再探测一遍 serve：
仅确定性结构硬失败才自动回退 `.prev`（`QUOTES_AUTO_REVERT_ON=structural`，
默认开；1 小时冷却防反复回退），C1-C12 一律不触发回退。

首次拆分（停掉 Fastify 与 timer 后执行，保留完整历史、不空库重建）：

```bash
sudo systemctl stop invest-assistant.service
sudo systemctl stop tdx2db-update.timer
sudo -u invol /usr/local/bin/quotes-migrate --source /opt/invol/IA_Prod/quotes.duckdb
# 在 .env.local 置 QUOTES_SNAPSHOT_MODE=1 后重启后端并恢复 timer
```

未拆分（live 不存在）时 `quotes-update` 自动退化为旧模式直写 serve，不发布快照；
拆分完成后自动进入读写分离。手动补跑（管理端）同样走 `quotes-update`，
锁被占用返回 HTTP 409「行情更新进行中」。

人工回滚（任意时刻，回到上一版快照）：

```bash
sudo -u invol /usr/bin/node /opt/invol/IA_Prod/app/dist/cli/quotePublish.js revert
```

回滚演练（隔离目录，勿在生产直接注入坏快照）：用临时 live/serve 目录跑一次
`publish`，再人为让发布后探测失败，确认自动回退到 `.prev` 且代际标记为 `revert`；
然后执行人工 `revert` 再确认一次。三条路径（校验门拦截 / 发布后自动回退 / 人工回滚）
均有单测覆盖（`quoteSnapshot.test.ts`）。

### 企业微信失败告警

配置 `WECOM_WEBHOOK_URL` 后，两条路径会推送到企业微信群机器人：

| 触发 | 来源 | 说明 |
|---|---|---|
| 行情链路失败 | Fastify 17:01 校验终态（tdx2db 自动重试耗尽后） | `UPDATE_FAILED` / `NO_DATA_AFTER_RERUN` / `WAIT_TIMEOUT` / C1-C12 ERROR；仅工作日推送，同一交易日去重 |
| Fastify 进程失败 | systemd `OnFailure` | `invest-assistant.service` 最终失败时由 `invest-alert@.service` 调用 `/usr/local/bin/invest-wecom-alert.mjs` |

告警发送本身也会重试：默认 3 次、间隔 1 秒（`ALERT_RETRY_ATTEMPTS` /
`ALERT_RETRY_DELAY_MS`）；全部失败才写 `alert/ERROR` 日志，且不占用当天去重名额，
后续阶段仍可再次推送。

```bash
# 手动验证 webhook（不要把真实 URL 写进 shell 历史）
source /opt/invol/IA_Prod/.env.local
curl -sS -X POST "$WECOM_WEBHOOK_URL" \
  -H 'Content-Type: application/json' \
  -d '{"msgtype":"text","text":{"content":"InvestAssistant 测试告警"}}'

# 查看告警单元
sudo systemctl status 'invest-alert@invest-assistant.service'
sudo journalctl -u 'invest-alert@invest-assistant.service' -n 50 --no-pager
```

> `WECOM_WEBHOOK_URL` 是凭据：只放在 `/opt/invol/IA_Prod/.env.local`（600 invol），
> 不要提交到仓库、不要打印到日志或前端。`ALERT_ENABLED=false` 可临时关闭应用层推送。

### Caddy

```bash
sudo systemctl status caddy
sudo caddy validate --config /etc/caddy/Caddyfile
sudo journalctl -u caddy -f
```

脚本只在 Caddy 已安装且提供 `CADDY_DOMAIN` / `CADDY_EMAIL` 时渲染
`deploy/Caddyfile` 并重启 Caddy。`deploy/Caddyfile` 是模板，不能直接复制使用。

## 17:00-17:15 Cron 链路

> ⚠️ **时区（T108）**：服务器系统时区是 `Etc/UTC`，因此 timer 与 6 段 Fastify cron
> **都显式指定 `Asia/Shanghai`**。不要依赖服务器本地时区；也不要修改系统时区
> （SQLite 的 `datetime('now','localtime')` 依赖它）。

```text
17:00（北京时间）systemd timer -> quotes-update（flock → tdx2db 写 live 并失败自动重试 1 次 → 因子落后日线时限时自愈重跑 1 次（`QUOTES_FACTOR_HEAL_TIMEOUT_SEC`，默认 1200s）→ publish 派生只读快照；未拆分时回退直写 serve）
17:01（北京时间）Fastify cron -> 读取 tdx2db 结果并写 system_log，然后 C1-C12 数据校验
17:02（北京时间）Fastify cron -> 插件信号生成（依赖 DuckDB）
17:03（北京时间）Fastify cron -> 除权事件同步
17:04（北京时间）Fastify cron -> 纸面账户日更（结算 T → 决策 T+1）
17:05（北京时间）Fastify cron -> 热备份（SQLite 恒常执行；DuckDB COPY TO 受 ENABLE_QUOTE_BACKUP 控制，多对象逐个导出、部分失败记 WARN 不拖垮整备份）
17:15（北京时间）Fastify cron -> 模拟回测（串行跑启用 profile；子进程执行，不阻塞 API）
```

行情备份对象清单（`QUOTE_BACKUP_OBJECTS`，各产出 `<对象>.<日期>.parquet`，保留 7 天）：
`v_stock_qfq`、`v_etf_qfq`、`raw_gbbq`、`raw_holidays`、`raw_symbol_class`。

Fastify 在 17:00 窗口内的行为取决于模式：旧模式（未设 `QUOTES_SNAPSHOT_MODE`）下，
检测到哨兵后会释放 DuckDB 读连接、窗口内查询返回 503，外部写完成后惰性重建；
快照模式下读者只读 serve 快照，不碰 live，窗口内查询不中断（发布后经代际标记重开）。
Node 自己触发补跑走 `rerunQuoteUpdate()`：统一入口为 `quotes-update`（与定时共享
flock，忙碌返回 409）；旧模式下入口先进写窗口让锁，快照模式不进窗口（ADR-012/034）。

> **等待写窗口**：17:01 校验会轮询 `.tdx2db-writing`（哨兵缺失时回退 systemd 的 RUNNING 状态），默认最长等待 **115 分钟**
> （`tdx2db.service` 的 `TimeoutStartSec=6000` = 100 分钟，覆盖「2 次尝试 × 30 分钟
> + 5 分钟重试间隔 + 因子自愈 20 分钟 + ExecStartPre」，再留 15 分钟余量；可用
> `TDX2DB_SENTINEL_WAIT_MS` 覆盖）。后续各段通过串行队列等待前一段完成，
> 因此 tdx2db 即使运行 10+ 分钟，六段也会在更新结束后按
> 「校验 → 信号 → 除权 → 纸面日更 → 备份 → 模拟回测」执行，而不是在 17:01-17:15 各自撞写窗口。

**更新结果可见性（T105/T106）**：17:01 会执行 `systemctl show tdx2db.service`，把
`Result` / `ExecMainStatus` / 起止时间写入 `system_log`（`log_type=tdx2db_update`）。
两次尝试都失败或未触发时校验会跳过，但会写 `datacheck/ERROR`，不会再出现「无数据却 ERROR=0 WARN=0」。
若更新状态为成功但当日无数据，会先自动补跑一次；补跑后仍无数据才判 ERROR。
管理端 Dashboard 在 admin 登录后会显示当日 ERROR 红色横幅；配置 `WECOM_WEBHOOK_URL`
后重试耗尽后的终态还会推送到企业微信（见「企业微信失败告警」）。

### T102 真机反向验证（手工 gate）

验证「探针不是恒绿」：停掉 timer 后运行层探针（`cronSequence.test.ts` 运行层三条）
必须变红，恢复后必须变绿。单测内不执行此验证（恒 skip，已登记 `skip-allowlist.json`），
按以下步骤在部署机手工执行并留档（命令输出粘贴到验收记录）：

```bash
# 1) 基线：三条探针应全 PASS（在部署机跑该测试文件的运行层用例，或逐条执行下方等价命令）
systemctl is-enabled tdx2db-update.timer            # 期望输出: enabled（注：is-enabled 只看启用状态，停用≠取消启用）
systemctl list-timers tdx2db-update.timer --no-pager   # NEXT 为下一工作日 17:00 (Asia/Shanghai)
journalctl -u tdx2db.service --no-pager -n 5          # 应见 Finished tdx2db.service

# 2) 停 timer（反向验证本体）
sudo systemctl stop tdx2db-update.timer

# 3) 复核：list-timers 应无 NEXT（或显示无下次触发）；当日停机时段内 journalctl 不应新增 Finished 记录
systemctl list-timers tdx2db-update.timer --no-pager

# 4) 恢复并确认变绿
sudo systemctl start tdx2db-update.timer
systemctl list-timers tdx2db-update.timer --no-pager   # NEXT 恢复
```

> ⚠️ `is-enabled` 在 `stop` 后仍为 `enabled`（启用与运行是两个状态）——敏感探针是
> `list-timers` 的 NEXT 与 journalctl 新记录，不要用 is-enabled 一条判反向验证结果。

## CD（每日定时部署）

> 2026-11-10 新增，2026-11-11 修订。日常发布走 GitHub Actions `CD Production`；手工升级仍可用 `deploy/deploy.sh`。

### 架构

```text
GitHub Actions  schedule 18:00 UTC（次日 02:00 Asia/Shanghai）+ workflow_dispatch
  ├─ gate：解析目标 SHA，要求该 SHA 存在 push 到 main 的成功 CI（未完成时最多等 20 分钟）
  └─ deploy：SSH 到生产机执行 /usr/local/sbin/invest-deploy <sha>
       ├─ setsid 脱离 SSH 会话，日志写 /var/log/invest-deploy/
       ├─ flock 串行（与手工 deploy.sh 共用 /run/invest-deploy.lock）
       ├─ .deployed-sha 相同 -> no-op（不构建、不重启，窗口内也直接成功）
       ├─ 工作日 16:55-17:45 与 .tdx2db-writing 期间拒绝
       ├─ git fetch origin main -> 校验 SHA 在 main 上 -> git reset --hard
       ├─ deploy/deploy.sh（构建 / 原子切换 / 健康检查 / 失败自恢复 app.old）
       └─ 应用+前端切换成功即写 .deployed-sha；Caddy 在其后，配置失败不改 marker
```

- **只部署 main HEAD**：schedule 的目标是触发时刻的 main HEAD；dispatch 留空也是「运行时刻的 main HEAD」。
  若 HEAD 的 CI 红或没有 push 触发的 CI 记录，当晚直接跳过，**不会**自动回退到「上一个绿提交」。
- dispatch 旧 SHA 只用于**临时**回滚；次日 schedule 会重新部署 main HEAD（见「升级与回滚」）。
- 构建必须在 ARM 生产机执行：`better-sqlite3`、DuckDB 是平台原生模块，
  不能在 x86 runner 上构建后搬运 `node_modules`。
- 仓库为 public，生产机 `git fetch` 无需额外凭证。
- scheduled workflow 连续 60 天无仓库活动会被 GitHub 自动禁用，重新启用即可。
- GitHub 的 cron 是尽力而为，可能延迟数小时（实测 schedule run 晚点至次日上午 UTC 才创建），02:00（Asia/Shanghai）只是目标时刻；服务端窗口守卫只在工作日拦截，晚点到工作日 16:55–17:45 会被跳过，到周六则会直接部署。
- SSH 断线不会中断部署：wrapper 用 `setsid` 把部署放进独立会话，Actions 侧可能显示失败，
  但服务端会继续完成；下一次 CD 因 `.deployed-sha` 相同而 no-op。
- wrapper 日志：`/var/log/invest-deploy/<UTC 时间>-<sha7>.log`，部署结束后整段回传 Actions 日志。

### 一次性配置

1. 生成 CD 专用密钥（私钥只放 GitHub secret）：

```bash
ssh-keygen -t ed25519 -C "cd-invest" -f cd-invest -N ""
```

2. 在生产机安装接收端（创建 `deployer` 用户、wrapper、sudoers、authorized_keys）：

```bash
cd /opt/invol/InvestAssistantMVP
sudo bash deploy/install-cd-host.sh --public-key-file /tmp/cd-invest.pub
```

> `/usr/local/sbin/invest-deploy` 是**安装时拷贝**，CD 不会自动更新它。
> 修改 `deploy/invest-deploy.sh`（或 sudoers/authorized_keys）后必须重新执行
> `install-cd-host.sh`，否则生产机仍跑旧 wrapper。重复执行只替换脚本管理的
> authorized_keys 条目，手工添加的其他 key 会保留。

3. GitHub：`Settings -> Environments -> production`
   - secrets：`DEPLOY_SSH_KEY`（私钥全文）、`DEPLOY_KNOWN_HOSTS`（`ssh-keyscan -t ed25519 <host>` 输出）
   - variables：`DEPLOY_HOST`、`DEPLOY_USER`（默认 `deployer`）

4. 手动演练：`Actions -> CD Production -> Run workflow`，SHA 留空即部署 main HEAD。

### 行为与安全

| 项 | 说明 |
|---|---|
| 触发 | 每天 02:00（Asia/Shanghai，前一日 18:00 UTC），或手动 dispatch |
| 目标 | 只部署 main HEAD；dispatch 可指定 main 上任意有 push CI 的 SHA |
| 门禁 | 目标 SHA 必须存在 push 到 main 的成功 CI；失败/取消/超时都不部署 |
| 幂等 | `.deployed-sha` 相同直接退出，不构建、不重启 |
| 并发 | GitHub `concurrency: cd-production` + 服务端 `flock`（手工 `deploy.sh` 同锁）双保险 |
| 权限 | SSH 用户 `deployer` 只能运行 root 所有的 `/usr/local/sbin/invest-deploy`（无参数）；`restrict` 禁 pty/转发 |
| 断线 | wrapper 用 `setsid` 脱离 SSH 会话；部署继续，日志落盘 |
| 失败恢复 | `deploy.sh` 在停服到健康检查通过之间由 EXIT trap 兜底恢复 `app.old` |
| 回滚 | 自动回滚只到 `app.old`；手工回滚见「升级与回滚」，必须先复位 marker |

安全边界：拿到 `DEPLOY_SSH_KEY` 等价于「可把 origin/main 上任意提交部署到生产」，
但无法执行任意 shell；密钥只存于 `production` environment，建议定期轮换。

信任边界：仓库目录 `/opt/invol/InvestAssistantMVP` 属主是运行用户 `invol`，CD 以 root
执行其中的 `deploy/deploy.sh`。`git reset --hard` **不会**清理未跟踪/被忽略文件
（如仓库级 `.npmrc`、`node_modules`），因此能控制 `invol` 账号或仓库目录的人，
可在下一次 CD 获得 root 执行能力。缓解措施：`invol` 只用于运行服务与拉代码，
不共享登录凭据、不在仓库目录手工放置脚本；如需更严格，可改为 npm 阶段以
`invol` 身份执行并校验 ignored 文件。

### 故障排查（CD）

| 症状 | 排查 |
|---|---|
| `缺少 secret DEPLOY_SSH_KEY` | environment `production` 未配置 secret |
| SSH `Permission denied` | `authorized_keys` 是否含 forced command；`sudo -l -U deployer` 是否只有一条 |
| `inside market-data window` / `tdx2db write window` | 正常避让；在窗口外手动 dispatch |
| `目标 SHA 没有 push 到 main 的 CI 运行记录` | 该 SHA 是历史中间提交或 CI 未触发；改用 main HEAD，或 `git revert` 产生新提交 |
| `commit is not on origin/main` | 目标 SHA 未合入 main（或被 force-push），拒绝部署 |
| `deploy finished but marker is ...` | `deploy.sh` 未走到成功结尾；查 `journalctl -u invest-assistant` 与 `/var/log/invest-deploy/` |
| Actions 显示 SSH 失败但服务端日志仍在写 | 连接断线；等部署完成后查 marker，下一次 CD 会 no-op |

> 2026-11-11 实测：仓库路径是 symlink（`/opt/invol/InvestAssistantMVP -> /data/invol/InvestAssistantMVP`）时，
> root 下 `git -c safe.directory=<逻辑路径>` 会报 dubious ownership，marker 写不出来，CD 报 `exit 6`。
> 现在 CD 由 wrapper 通过 `IA_DEPLOY_SHA` 直接传目标 SHA；手工执行 `deploy.sh` 时用 `pwd -P` 的物理路径兜底。

## 升级与回滚

日常升级由 CD 完成（合入 main 后次日 02:00 Asia/Shanghai 自动部署，或手动 dispatch 立即部署）。
手工升级：拉取代码后直接执行 `sudo bash deploy/deploy.sh`。脚本会构建新产物，
切换后端目录并重启（仅在切换瞬间短暂停服）；健康检查失败会自动恢复 `app.old`，
停服到健康检查通过之间的其他失败也会由 EXIT trap 触发同样的恢复。

### 回滚语义（重要）

CD 只部署 main HEAD，**没有**「自动回退到上一个绿提交」的行为。三种回滚方式：

| 方式 | 做法 | 持续时间 |
|---|---|---|
| 自动 | `deploy.sh` 健康检查失败 -> `app.old` | 单次部署内 |
| 临时 | `CD Production` dispatch 上一版完整 SHA | 到下一次 schedule（次日 02:00） |
| 持久 | 在 main 上 `git revert` 产生新提交，CI 绿后由 CD 部署 | 永久 |

也可用 `Actions -> CD Production -> Disable workflow` 暂停定时任务。

**dispatch 回滚是临时的**：marker 变为旧版本 A 后，次日 schedule 的 target 是 main HEAD B
（B ≠ A），会重新部署被回滚的版本。持久回滚必须走 `git revert` 或先禁用 schedule。

**手工 `app.old` 回滚后必须复位 marker**，否则 CD 看到 `.deployed-sha` 仍等于 main HEAD，
会一直 no-op 并报 `already deployed`：

```bash
sudo systemctl stop invest-assistant
sudo rm -rf /opt/invol/IA_Prod/app
sudo mv /opt/invol/IA_Prod/app.old /opt/invol/IA_Prod/app
sudo systemctl start invest-assistant
sudo journalctl -u invest-assistant -n 50 --no-pager

# 复位 marker（二选一）：
# a) 删除 -> 下一次 CD 会重新部署 main HEAD（适用于 main 已修复/你就是要继续前进）
sudo rm -f /opt/invol/IA_Prod/.deployed-sha

# b) 写入当前实际运行的 SHA -> CD 认为该版本已部署而 no-op
#    （适用于临时回滚后先禁用 schedule，等 git revert 再恢复）
echo <实际运行的完整sha> | sudo tee /opt/invol/IA_Prod/.deployed-sha
sudo chown invol:invol /opt/invol/IA_Prod/.deployed-sha
```

前端回滚（手工后端回滚后通常一并执行）：

```bash
sudo rm -rf /opt/invol/IA_Prod/frontend/dist
sudo mv /opt/invol/IA_Prod/frontend/dist.old /opt/invol/IA_Prod/frontend/dist
sudo systemctl restart caddy
```

tdx2db 是外部 Go 二进制，不随代码版本变化；升级需手动替换
`/usr/local/bin/tdx2db` 后重启 timer。

## 故障排查

| 症状 | 可能原因 | 排查 |
|------|----------|------|
| `ERR_MODULE_NOT_FOUND` | `/opt/invol/IA_Prod/app` 缺少 node_modules 或 core | `ls /opt/invol/IA_Prod/app/node_modules/fastify`；重新执行部署（不要用 `--skip-build` 除非产物完整） |
| 后端启动失败 | `.env.local` 缺失/权限错 | `ls -l /opt/invol/IA_Prod/.env.local`；`journalctl -u invest-assistant -n 50` |
| 健康检查失败 | 端口被占 / SQLite 不可写 | `curl http://127.0.0.1:8080/api/health`；检查 `PORT`、`data/` 权限 |
| 纸面账户/回测报 `unable to open database file` | `backtest.db` 路径解析错（打包产物下若未与 `SQLITE_DB_PATH` 同目录会落到 `/data`） | `ls -l /opt/invol/IA_Prod/data/backtest.db*`；确认属主 `invol`；必要时显式设 `BACKTEST_DB_PATH=/opt/invol/IA_Prod/data/backtest.db` 后重启 |
| DuckDB 连接失败 | 行情库不存在 / 权限错 | `ls -l /opt/invol/IA_Prod/quotes.duckdb`；确认属主 `invol` 且模式 `600` |
| 备份任务失败 | `/opt/invol/IA_Prod/backup` 不可写 | `sudo -u invol touch /opt/invol/IA_Prod/backup/.probe` |
| 行情接口一直提示更新中 | 哨兵残留 | `ls -l /opt/invol/IA_Prod/.tdx2db-writing`；查看 `journalctl -u tdx2db`，确认无 tdx2db 运行后可手动删除 |
| Caddy 502 | Fastify 没起来 | `curl http://127.0.0.1:8080/api/health` |
| SPA 首页 404 | Caddy root / try_files 错 | `caddy validate --config /etc/caddy/Caddyfile`；检查 `/opt/invol/IA_Prod/frontend/dist/index.html` |
| `/api/*` 返回 SPA HTML | Caddy 路由顺序错 | `handle /api/*` 必须放在兜底 `handle` 之前 |
| 定时任务未运行 | timer 未启用 | `systemctl is-enabled tdx2db-update.timer`；`systemctl list-timers` |
