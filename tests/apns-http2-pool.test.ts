import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ClientHttp2Session } from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import { afterEach, expect, test, vi } from 'vitest';
import {
  ApnsHttp2Pool,
  buildApnsJwt,
  openSanitizedConnectTunnel,
  resolveApnsProxyStrict,
  type ApnsRequest,
} from '../src/apns-http2-pool.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const config = {
  teamId: 'team',
  keyId: 'key',
  keyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
};
const origin = 'https://api.push.apple.com';
const req: ApnsRequest = {
  type: 'alert',
  topic: 'io.happyclaw.ios',
  priority: 10,
  expiration: 0,
  token: 'test',
  json: '{}',
};
const prepare = () => req;
const client = () =>
  Object.assign(new EventEmitter(), {
    close: vi.fn(),
    destroy: vi.fn(),
    setTimeout: vi.fn(),
  }) as unknown as ClientHttp2Session;
const ok = { status: 200, reason: '' };
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('ES256 JWT uses raw signature and is cached for 50 minutes', () => {
  const token = buildApnsJwt(config, 100);
  const [header, claims, signature] = token.split('.');
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
    alg: 'ES256',
    kid: 'key',
  });
  expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
    iss: 'team',
    iat: 100,
  });
  expect(
    crypto.verify(
      'sha256',
      Buffer.from(header + '.' + claims),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    ),
  ).toBe(true);
  expect(buildApnsJwt(config, 3099)).toBe(token);
  expect(buildApnsJwt(config, 3100)).not.toBe(token);
});

test('concurrent requests share the dial, isolate team/key/origin and reconnect after GOAWAY', async () => {
  const first = client();
  const dial = vi.fn(async () => client()).mockResolvedValueOnce(first);
  const pool = new ApnsHttp2Pool(dial, async () => ok);
  const send = () => pool.send(origin, config, prepare, {});
  await Promise.all([send(), send()]);
  expect(dial).toHaveBeenCalledTimes(1);
  first.emit('goaway');
  await send();
  first.emit('close');
  await send();
  expect(dial).toHaveBeenCalledTimes(2);
  await pool.send(origin, { ...config, teamId: 'other' }, prepare, {});
  await pool.send(origin, { ...config, keyId: 'other' }, prepare, {});
  await pool.send('https://api.sandbox.push.apple.com', config, prepare, {});
  expect(dial).toHaveBeenCalledTimes(5);
  pool.close();
});

test('429 and 5xx retry at 250/500 ms with fresh authorization, no third retry', async () => {
  vi.useFakeTimers();
  const times: number[] = [];
  const pool = new ApnsHttp2Pool(
    async () => client(),
    async () => {
      times.push(Date.now());
      return { status: times.length === 1 ? 429 : 503, reason: 'busy' };
    },
  );
  const guard = vi.fn(prepare);
  const start = Date.now();
  const pending = pool.send(origin, config, guard, {});
  await vi.runAllTimersAsync();
  expect((await pending).status).toBe(503);
  expect(times.map((t) => t - start)).toEqual([0, 250, 750]);
  expect(guard).toHaveBeenCalledTimes(3);
  pool.close();
});

test('invalid proxies fail closed and transport errors cannot expose credentials', async () => {
  const dial = vi.fn(async () => {
    throw new Error('private');
  });
  const pool = new ApnsHttp2Pool(dial);
  for (const HTTPS_PROXY of ['socks://host', 'http://u:bad%xx@host', 'oops']) {
    expect(await pool.send(origin, config, prepare, { HTTPS_PROXY })).toEqual({
      status: 0,
      reason: 'proxy_config_invalid',
    });
  }
  expect(dial).not.toHaveBeenCalled();
  const env = { HTTPS_PROXY: 'http://u:private@host' };
  expect(
    resolveApnsProxyStrict(origin, { ...env, NO_PROXY: '.apple.com:443' }),
  ).toEqual({ kind: 'direct' });
  expect(await pool.send(origin, config, prepare, env)).toEqual({
    status: 0,
    reason: 'transport_error',
  });
  expect(dial).toHaveBeenCalledExactlyOnceWith(
    origin,
    new URL(env.HTTPS_PROXY),
  );
});

test('CONNECT authenticates to proxy and strips response text on rejection', async () => {
  const socket = Object.assign(new EventEmitter(), {
    write: vi.fn(),
    destroy: vi.fn(),
  });
  vi.spyOn(net, 'connect').mockReturnValue(socket as unknown as net.Socket);
  const pending = openSanitizedConnectTunnel(
    new URL('http://u:p@proxy'),
    'example.com',
    443,
    2000,
  );
  socket.emit('connect');
  expect(socket.write.mock.calls[0][0]).toContain(
    'CONNECT example.com:443 HTTP/1.1',
  );
  expect(socket.write.mock.calls[0][0]).toContain(
    'Proxy-Authorization: Basic dTpw',
  );
  socket.emit('data', Buffer.from('HTTP/1.1 407 private\r\n\r\n'));
  await expect(pending).rejects.toThrow(/^proxy_connect_rejected\(407\)$/);
  expect(socket.destroy).toHaveBeenCalled();
});

test('only h2 ALPN may reach physical write', async () => {
  const socket = Object.assign(new EventEmitter(), {
    alpnProtocol: 'http/1.1',
    destroy: vi.fn((err) => socket.emit('error', err)),
  });
  vi.spyOn(tls, 'connect').mockReturnValue(socket as unknown as tls.TLSSocket);
  const guard = vi.fn(prepare);
  const result = new ApnsHttp2Pool().send(origin, config, guard, {});
  socket.emit('secureConnect');
  expect((await result).status).toBe(0);
  expect(guard).not.toHaveBeenCalled();
});
