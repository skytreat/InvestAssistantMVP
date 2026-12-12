/**
 * API 响应 gzip 压缩（无新增依赖，用 node:zlib）。
 *
 * 背景：模拟回测详情等接口返回数百 KB 纯 JSON（逐日净值+全量成交），
 * 且此前全链路（Fastify → Caddy → 公网）均未压缩，弱网下下载超过前端
 * axios 10s 超时即整页报「加载失败」。gzip 后同类响应约为 1/6 大小。
 *
 * 规则（保守，避免影响小响应与既有契约）：
 * - 仅当请求 Accept-Encoding 含 gzip、响应为 JSON、且 body ≥ 1KB 时压缩；
 * - 已有 Content-Encoding 的响应不重复压缩；
 * - 不改响应体语义：解压后与未压缩逐字节一致，且移除 Content-Length 交由 Fastify 重算。
 *
 * 同步实现是刻意的（PR #211 生产事故）：本仓既有 handler 大量使用
 * `reply.send(...)` 不 return 的写法，这要求 onSend 在 handler 执行栈内同步完成；
 * 若钩子 await 异步 gzip，handler 会先返回，Fastify 随后二次发送并抛
 * ERR_HTTP_HEADERS_SENT（inject 测试不走真实 socket，测不出来）。
 * 同步 gzip 对 <1MB 响应仅数毫秒 CPU，换取与既有 handler 的时序兼容。
 */
import { gzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';

const MIN_COMPRESS_BYTES = 1024;

export function registerGzipCompression(app: FastifyInstance): void {
  app.addHook('onSend', (request, reply, payload, done) => {
    const acceptEncoding = String(request.headers['accept-encoding'] ?? '');
    if (!acceptEncoding.includes('gzip') || reply.getHeader('content-encoding')) {
      done(null, payload);
      return;
    }

    const contentType = String(reply.getHeader('content-type') ?? '');
    if (!contentType.includes('application/json')) {
      done(null, payload);
      return;
    }

    let body: Buffer | null = null;
    if (typeof payload === 'string') body = Buffer.from(payload, 'utf8');
    else if (Buffer.isBuffer(payload)) body = payload;
    if (body === null || body.length < MIN_COMPRESS_BYTES) {
      done(null, payload);
      return;
    }

    try {
      const compressed = gzipSync(body);
      if (compressed.length >= body.length) {
        done(null, payload);
        return;
      }
      reply.header('content-encoding', 'gzip');
      reply.removeHeader('content-length');
      done(null, compressed);
    } catch {
      // 压缩异常时透传原响应，绝不因压缩失败打断业务响应
      done(null, payload);
    }
  });
}
