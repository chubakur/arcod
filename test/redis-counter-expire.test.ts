// B270: the counter ttl is one PEXPIRE at the raw key. The live redis run is
// skipped without a broker, so this drives the emitted RedisStore with a fake
// socket and pins the wire: key unchanged, ttl in milliseconds.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from '../src/parser.ts';
import { emitService } from '../src/emit/service.ts';

interface FakeSocket {
  destroyed: boolean;
  handlers: Record<string, (chunk?: Buffer) => void>;
  writes: string[];
  on(event: string, handler: (chunk?: Buffer) => void): void;
  write(text: string): void;
  destroy(): void;
}

const spec = await readFile(new URL('../examples/onetimemessage/main.arc', import.meta.url), 'utf8');

function loadStore() {
  const source = emitService(parse(spec, 'main.arc'));
  const start = source.indexOf('function parseReply(');
  const end = source.indexOf('class MemoryStore');
  assert.ok(start > 0 && end > start, 'redis client is part of a kv service');
  const chunk = source.slice(start, end);
  const sockets: FakeSocket[] = [];
  const net = {
    createConnection(_options: unknown, connected: () => void) {
      const socket: FakeSocket = {
        destroyed: false,
        handlers: {},
        writes: [],
        on(event, handler) {
          socket.handlers[event] = handler;
        },
        write(text) {
          socket.writes.push(text);
        },
        destroy() {
          if (socket.destroyed) return;
          socket.destroyed = true;
          socket.handlers.close?.();
        },
      };
      sockets.push(socket);
      setTimeout(() => {
        if (!socket.destroyed) connected();
      }, 0);
      return socket;
    },
  };
  const factory = new Function('net', 'Buffer', 'setTimeout', 'clearTimeout',
    chunk + '\nreturn { RedisStore };');
  const RedisStore = (factory(net, Buffer, setTimeout, clearTimeout) as {
    RedisStore: new (host: string, port: number, timeoutMs?: number) => {
      expire(key: string, ttlMs: number): Promise<number>;
    };
  }).RedisStore;
  return { RedisStore, sockets };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

test('the counter ttl travels as one PEXPIRE at the raw key (B270)', async () => {
  const { RedisStore, sockets } = loadStore();
  const store = new RedisStore('kv', 6379);
  const pending = store.expire('dedup:job-1', 1500);
  await tick();
  assert.equal(sockets.length, 1);
  assert.match(sockets[0].writes[0], /PEXPIRE/);
  assert.match(sockets[0].writes[0], /dedup:job-1/);
  assert.match(sockets[0].writes[0], /1500/, 'the ttl is sent in milliseconds');
  sockets[0].handlers.data?.(Buffer.from(':1\r\n'));
  assert.equal(await pending, 1);
});

test('a zero ttl sends nothing and answers 0, as redis would for a missing key (B270)', async () => {
  const { RedisStore, sockets } = loadStore();
  const store = new RedisStore('kv', 6379);
  assert.equal(await store.expire('dedup:job-1', 0), 0);
  assert.equal(sockets.length, 0, 'no command is sent for a zero ttl');
});
