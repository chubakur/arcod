// B235: the fake redis brokers in the Python tests used to decode each TCP
// chunk as a string and compare a bulk size (bytes) with string length, so a
// multi-byte character on a chunk boundary shifted the next frame. This test
// drives the shared reader the way a socket does: one byte at a time, with a
// payload whose bytes and characters differ.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readRespCommand, respCommand, respReader } from './resp.ts';

const ARGS = ['RPUSH', 'arcod:q:заказы', JSON.stringify({ payload: { name: 'Ёж', note: '中文字符' } })];

test('resp: a command split at every byte offset is read once it is whole', () => {
  const frame = respCommand(ARGS);
  const reader = respReader();
  const seen: string[][] = [];
  for (const byte of frame) {
    seen.push(...reader.feed(Buffer.from([byte])));
  }
  assert.deepEqual(seen, [ARGS]);
});

test('resp: a multi-byte character split across two chunks does not shift the next frame', () => {
  const frame = respCommand(ARGS);
  const text = Buffer.from('заказы', 'utf8');
  // Cut inside the two bytes of 'з' (the first character of the key): the
  // string-length reader would see one character instead of two bytes.
  const cut = frame.indexOf(text) + 1;
  const reader = respReader();
  const first = reader.feed(frame.subarray(0, cut));
  assert.deepEqual(first, []);
  assert.deepEqual(reader.feed(frame.subarray(cut)), [ARGS]);
});

test('resp: two commands in one chunk are both returned', () => {
  const one = respCommand(['PING']);
  const two = respCommand(['GET', 'к:v']);
  const reader = respReader();
  assert.deepEqual(reader.feed(Buffer.concat([one, two])), [['PING'], ['GET', 'к:v']]);
});

test('resp: a partial frame is buffered, not guessed', () => {
  const frame = respCommand(['SET', 'k', 'значение']);
  assert.equal(readRespCommand(frame.subarray(0, frame.length - 3)), null);
  assert.equal(readRespCommand(Buffer.from('*2\r\n$3\r\nSE', 'utf8')), null);
});

test('resp: a frame that does not start with an array is an error', () => {
  assert.throws(() => readRespCommand(Buffer.from('+PONG\r\n', 'utf8')), /expected an array/);
  assert.throws(() => readRespCommand(Buffer.from('*1\r\n+PONG\r\n', 'utf8')), /expected a bulk string/);
});

test('resp: a bulk whose declared size is larger than the bytes is still incomplete', () => {
  const frame = Buffer.from('*1\r\n$99\r\nab\r\n', 'utf8');
  assert.equal(readRespCommand(frame), null);
});
