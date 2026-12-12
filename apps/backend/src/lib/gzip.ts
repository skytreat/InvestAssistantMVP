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
 */
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';

const gzipAsync = promisify(gzip);
const MIN_COMPRESS_BYTES = 1024;

export function registerGzipCompression(app: FastifyInstance): void {
  app.addHook('onSend', async (request, reply, payload) => {
    const acceptEncoding = String(request.headers['accept-encoding'] ?? '');
    if (!acceptEncoding.includes('gzip')) return payload;
    if (reply.getHeader('content-encoding')) return payload;

    const contentType = String(reply.getHeader('content-type') ?? '');
    if (!contentType.includes('application/json')) return payload;

    let body: Buffer | null = null;
    if (typeof payload === 'string') body = Buffer.from(payload, 'utf8');
    else if (Buffer.isBuffer(payload)) body = payload;
    if (body === null || body.length < MIN_COMPRESS_BYTES) return payload;

    const compressed = await gzipAsync(body);
    if (compressed.length >= body.length) return payload;
    reply.header('content-encoding', 'gzip');
    reply.removeHeader('content-length');
    return compressed;
  });
}
