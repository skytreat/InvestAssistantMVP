/**
 * gzip 压缩钩子 —— 大 JSON + Accept-Encoding: gzip 时压缩；小响应/无 gzip 头时透传。
 */
import { describe, it, expect, afterAll } from 'vitest';
import Fastify from 'fastify';
import { gunzipSync } from 'node:zlib';
import { registerGzipCompression } from '../../src/lib/gzip.js';

const app = Fastify({ logger: false });
registerGzipCompression(app);
app.get('/large', async () => ({
  code: 0,
  data: { items: Array.from({ length: 500 }, (_, i) => ({ i, s: 'x'.repeat(20) })) },
}));
app.get('/small', async () => ({ code: 0, data: { ok: true } }));

afterAll(async () => {
  await app.close();
});

describe('registerGzipCompression', () => {
  it('大 JSON + gzip 头 → Content-Encoding: gzip 且解压后逐字节一致', async () => {
    const plain = await app.inject({ method: 'GET', url: '/large' });
    expect(plain.headers['content-encoding']).toBeUndefined();

    const gz = await app.inject({
      method: 'GET',
      url: '/large',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(gz.headers['content-encoding']).toBe('gzip');
    const restored = gunzipSync(gz.rawPayload).toString('utf8');
    expect(restored).toBe(plain.body);
    expect(gz.rawPayload.length).toBeLessThan(plain.rawPayload.length / 2);
  });

  // 回归（PR #211 生产事故）：既有 handler 用 reply.send() 不 return，
  // 异步 onSend 会与 handler 返回竞态导致 ERR_HTTP_HEADERS_SENT；
  // 必须用真实 listen 验证（inject 不走真实 socket，测不出来）。
  it('真实 HTTP：reply.send() 不 return 的大响应 handler 不二次发送', async () => {
    const listenApp = Fastify({ logger: false });
    registerGzipCompression(listenApp);
    listenApp.get('/large-send', async (_req, reply) => {
      reply.send({
        code: 0,
        data: { items: Array.from({ length: 500 }, (_, i) => ({ i, s: 'x'.repeat(20) })) },
      });
    });
    const addr = await listenApp.listen({ port: 0, host: '127.0.0.1' });
    try {
      const res = await fetch(`${addr}/large-send`, { headers: { 'accept-encoding': 'gzip' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-encoding')).toBe('gzip');
      const body = (await res.json()) as { code: number; data: { items: unknown[] } };
      expect(body.code).toBe(0);
      expect(body.data.items).toHaveLength(500);
    } finally {
      await listenApp.close();
    }
  });

  it('小响应不压缩', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/small',
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(res.body)).toEqual({ code: 0, data: { ok: true } });
  });
});
