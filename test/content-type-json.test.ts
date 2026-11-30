import test from 'node:test';
import assert from 'node:assert/strict';
import { startService } from './harness.ts';

// A media type is case-insensitive (RFC 9110) and a +json structured suffix is
// still JSON (RFC 6839). The runtime compared the raw header against
// 'application/json', so a client sending Application/JSON or
// application/vnd.api+json got 400 on a body the service could read.
const source = `module ct @0.1.0 {
  meta {
    owner: "@a"
  }
}

type Item = { id: uuid, name: string, qty: int }

error Invalid

service Api : http {
  uses store: kv()
  uses uuid: ids

  effects {
    allow store.insert, uuid.new
  }

  contract {
    public op create(name: string, qty: int) -> Item {
      route: "POST /items"
      effects: store.insert, uuid.new
      errors: Invalid
      post: result != null
      on error Invalid: name != null
    }
  }
}
`;

async function post(base: string, type: string, payload = JSON.stringify({ name: 'a', qty: 2 })): Promise<{ status: number; body: string }> {
  const res = await fetch(base + '/items', {
    method: 'POST',
    headers: { 'content-type': type },
    body: payload,
  });
  return { status: res.status, body: await res.text() };
}

test('a JSON body is read whatever the case or the +json suffix', async () => {
  const svc = await startService(source, { reference: true });
  try {
    for (const type of ['application/json', 'Application/JSON', 'application/vnd.api+json', 'APPLICATION/JSON; charset=utf-8']) {
      const answer = await post(svc.base, type);
      assert.equal(answer.status, 201, type + ': ' + answer.body);
      assert.equal(JSON.parse(answer.body).name, 'a', type);
    }
  } finally {
    await svc.stop();
  }
});

test('a JSON body that is not an object is refused, not read as no parameter', async () => {
  const svc = await startService(source, { reference: true });
  try {
    // The op has named parameters, so its body is a JSON object: python and go
    // already answer 400 for an array or a scalar, and node used to answer 201
    // with every parameter null.
    for (const payload of ['[1,2]', '"plain"', '3', 'null']) {
      const answer = await post(svc.base, 'application/json', payload);
      assert.equal(answer.status, 400, payload + ': ' + answer.body);
      assert.equal(JSON.parse(answer.body).error, 'Invalid', payload);
    }
  } finally {
    await svc.stop();
  }
});

test('a media type that is not JSON is still refused', async () => {
  const svc = await startService(source, { reference: true });
  try {
    // text/json is not a registered JSON type, and the two-parameter op has no
    // raw-body branch: the caller gets Invalid, not a silently stringified field.
    const answer = await post(svc.base, 'text/json');
    assert.equal(answer.status, 400, answer.body);
    assert.equal(JSON.parse(answer.body).error, 'Invalid');
  } finally {
    await svc.stop();
  }
});
