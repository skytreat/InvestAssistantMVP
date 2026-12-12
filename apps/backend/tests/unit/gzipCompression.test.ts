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
