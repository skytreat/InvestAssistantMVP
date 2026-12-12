#!/usr/bin/env bash
# tdx2db 行情更新重试包装（作为 tdx2db.service 的 ExecStart）。
#
# 为什么重试放在这一层，而不是 systemd 的 Restart=on-failure：
#   哨兵 .tdx2db-writing 由 ExecStartPre 写入、ExecStartPost/ExecStopPost 删除。
#   若交给 systemd Restart，失败后哨兵会在 RestartSec 期间消失，17:01 的 Node
#   校验可能把「等待重启」误判为「本轮已结束」，从而跳过当天的信号/除权/备份。
#   本脚本把重试包在 ExecStart 内部 ⇒ 哨兵在整个重试期间持续存在，Node 会等到最终结果。
#
# 环境变量（均可由 systemd unit 覆盖）：
#   TDX2DB_BIN               默认 /usr/local/bin/tdx2db
#   TDX2DB_DBURI             默认 duckdb:///opt/invol/IA_Prod/quotes.live.duckdb
#   TDX2DB_ATTEMPTS          默认 2（首次 + 1 次重试）
#   TDX2DB_RETRY_DELAY_SEC   默认 300（秒）
#   TDX2DB_ATTEMPT_TIMEOUT_SEC 默认 1800（单次尝试上限，避免一次挂起吃掉重试预算）
#   TDX2DB_RUN_STATUS_FILE   默认 /opt/invol/IA_Prod/.tdx2db-run-status.json
#                            （T168：逐次尝试耗时落盘，供 Node 拆分首跑/重试耗时，C8 阈值不变）
#
# 退出码：任一次成功 → 0；全部失败 → 1（由 systemd 标记 failed，Node 17:01 归集并告警）。
set -u

TDX2DB_BIN="${TDX2DB_BIN:-/usr/local/bin/tdx2db}"
TDX2DB_DBURI="${TDX2DB_DBURI:-duckdb:///opt/invol/IA_Prod/quotes.live.duckdb}"
ATTEMPTS="${TDX2DB_ATTEMPTS:-2}"
DELAY_SEC="${TDX2DB_RETRY_DELAY_SEC:-300}"
ATTEMPT_TIMEOUT_SEC="${TDX2DB_ATTEMPT_TIMEOUT_SEC:-1800}"

case "$ATTEMPTS" in
    ''|*[!0-9]*) ATTEMPTS=2 ;;
esac
[ "$ATTEMPTS" -ge 1 ] || ATTEMPTS=1

case "$DELAY_SEC" in
    ''|*[!0-9]*) DELAY_SEC=300 ;;
esac

case "$ATTEMPT_TIMEOUT_SEC" in
    ''|*[!0-9]*) ATTEMPT_TIMEOUT_SEC=1800 ;;
esac
[ "$ATTEMPT_TIMEOUT_SEC" -ge 1 ] || ATTEMPT_TIMEOUT_SEC=1800

STATUS_FILE="${TDX2DB_RUN_STATUS_FILE:-/opt/invol/IA_Prod/.tdx2db-run-status.json}"
RUN_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ATTEMPTS_JSON="[]"

write_run_status() {
    status_tmp="${STATUS_FILE}.tmp.$$"
    status_finished="$1"
    if [ -n "$status_finished" ]; then
        finished_json="\"$status_finished\""
    else
        finished_json="null"
    fi
    mkdir -p "$(dirname "$STATUS_FILE")" 2>/dev/null || return 0
    printf '{"startedAt":"%s","finishedAt":%s,"attempts":%s,"updatedAt":"%s"}\n' \
        "$RUN_STARTED_AT" "$finished_json" "$ATTEMPTS_JSON" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        > "$status_tmp" 2>/dev/null || return 0
    mv "$status_tmp" "$STATUS_FILE" 2>/dev/null || return 0
}

append_attempt_json() {
    attempt_no="$1"
    attempt_started="$2"
    attempt_finished="$3"
    attempt_duration="$4"
    attempt_rc="$5"
    entry="{\"attempt\":${attempt_no},\"startedAt\":\"${attempt_started}\",\"finishedAt\":\"${attempt_finished}\",\"durationSec\":${attempt_duration},\"exitCode\":${attempt_rc}}"
    if [ "$attempt_no" -eq 1 ]; then
        ATTEMPTS_JSON="[${entry}]"
    else
        ATTEMPTS_JSON="$(printf %s "$ATTEMPTS_JSON" | sed 's/\]$//'),${entry}]"
    fi
}

run_once() {
    if command -v timeout >/dev/null 2>&1; then
        timeout --signal=TERM --kill-after=30 "$ATTEMPT_TIMEOUT_SEC" \
            "$TDX2DB_BIN" cron --dburi "$TDX2DB_DBURI"
    else
        "$TDX2DB_BIN" cron --dburi "$TDX2DB_DBURI"
    fi
}

echo "[tdx2db-run] 开始：最多 ${ATTEMPTS} 次尝试，单次上限 ${ATTEMPT_TIMEOUT_SEC}s，失败间隔 ${DELAY_SEC}s"
write_run_status ""

attempt=1
while [ "$attempt" -le "$ATTEMPTS" ]; do
    echo "[tdx2db-run] 第 ${attempt}/${ATTEMPTS} 次执行"
    attempt_started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    attempt_started_epoch="$(date +%s)"
    run_once
    rc=$?
    attempt_finished_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    attempt_finished_epoch="$(date +%s)"
    attempt_duration=$((attempt_finished_epoch - attempt_started_epoch))
    append_attempt_json "$attempt" "$attempt_started_at" "$attempt_finished_at" "$attempt_duration" "$rc"
    write_run_status ""
    if [ "$rc" -eq 0 ]; then
        echo "[tdx2db-run] 第 ${attempt} 次成功"
        write_run_status "$attempt_finished_at"
        exit 0
    fi
    echo "[tdx2db-run] 第 ${attempt} 次失败（exit=${rc}）" >&2
    if [ "$attempt" -lt "$ATTEMPTS" ]; then
        echo "[tdx2db-run] ${DELAY_SEC}s 后重试" >&2
        sleep "$DELAY_SEC"
    fi
    attempt=$((attempt + 1))
done

echo "[tdx2db-run] 全部 ${ATTEMPTS} 次尝试均失败" >&2
write_run_status "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
exit 1
