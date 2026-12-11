import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, MAX_BODY_BYTES } from '../src/server.mjs';

function createFakeStore() {
  const notes = new Map();
  let nextId = 1;
  return {
    list: () => [...notes.values()],
    get: (id) => notes.get(id),
    create: async (data) => {
      const note = { ...data, id: String(nextId++) };
      notes.set(note.id, note);
      return note;
    },
    update: (id, patch) => {
      const note = notes.get(id);
      if (!note) return undefined;
      const updated = { ...note, ...patch, id };
      notes.set(id, updated);
      return updated;
    },
    remove: (id) => notes.delete(id),
  };
}

/** A JSON object body serialised to exactly `bytes` bytes. */
function jsonBodyOfSize(bytes) {
  const shell = JSON.stringify({ text: '' });
  return JSON.stringify({ text: 'x'.repeat(bytes - shell.length) });
}

describe('notes HTTP API', () => {
  let server;
  let base;

  before(async () => {
    server = createServer(createFakeStore());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  async function request(method, path, body) {
    const init = { method };
    if (body !== undefined) {
      init.body = body;
      init.headers = { 'Content-Type': 'application/json' };
    }
    const res = await fetch(base + path, init);
    const text = await res.text();
    return { res, text, json: text ? JSON.parse(text) : undefined };
  }

  function assertJson(res) {
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
  }

  async function assertError(method, path, body, status) {
    const r = await request(method, path, body);
    assert.equal(r.res.status, status);
    assertJson(r.res);
    assert.equal(typeof r.json.error, 'string');
    assert.ok(r.json.error.length > 0);
    return r;
  }

  it('createServer does not bind a port', () => {
    const s = createServer(createFakeStore());
    assert.equal(s.listening, false);
    assert.equal(s.address(), null);
  });

  it('GET /health returns 200 ok', async () => {
    const { res, json } = await request('GET', '/health');
    assert.equal(res.status, 200);
    assertJson(res);
    assert.deepEqual(json, { status: 'ok' });
  });

  it('runs the full note lifecycle', async () => {
    let r = await request('GET', '/notes');
    assert.equal(r.res.status, 200);
    assertJson(r.res);
    assert.deepEqual(r.json, []);

    r = await request('POST', '/notes', JSON.stringify({ text: 'hello' }));
    assert.equal(r.res.status, 201);
    assertJson(r.res);
    assert.equal(r.json.text, 'hello');
    const id = r.json.id;
    assert.ok(id);

    r = await request('GET', '/notes');
    assert.equal(r.res.status, 200);
    assert.deepEqual(r.json, [{ text: 'hello', id }]);

    r = await request('GET', `/notes/${id}`);
    assert.equal(r.res.status, 200);
    assertJson(r.res);
    assert.deepEqual(r.json, { text: 'hello', id });

    r = await request('PATCH', `/notes/${id}`, JSON.stringify({ text: 'bye', id: 'hijack' }));
    assert.equal(r.res.status, 200);
    assertJson(r.res);
    assert.deepEqual(r.json, { text: 'bye', id });

    r = await request('DELETE', `/notes/${id}`);
    assert.equal(r.res.status, 204);
    assert.equal(r.text, '');

    await assertError('GET', `/notes/${id}`, undefined, 404);
  });

  it('returns 404 for missing notes', async () => {
    await assertError('GET', '/notes/missing', undefined, 404);
    await assertError('PATCH', '/notes/missing', JSON.stringify({ text: 'x' }), 404);
    await assertError('DELETE', '/notes/missing', undefined, 404);
  });

  it('returns 404 for unknown paths', async () => {
    await assertError('GET', '/nope', undefined, 404);
    await assertError('GET', '/notes/a/b', undefined, 404);
  });

  it('returns 405 with Allow for unsupported methods', async () => {
    let r = await assertError('DELETE', '/notes', undefined, 405);
    assert.equal(r.res.headers.get('allow'), 'GET, POST');
    r = await assertError('POST', '/notes/1', JSON.stringify({}), 405);
    assert.equal(r.res.headers.get('allow'), 'GET, PATCH, DELETE');
    r = await assertError('POST', '/health', undefined, 405);
    assert.equal(r.res.headers.get('allow'), 'GET');
  });

  it('returns 400 for malformed or non-object JSON', async () => {
    const created = await request('POST', '/notes', JSON.stringify({ text: 'a' }));
    const id = created.json.id;
    for (const body of ['{not json', '[1,2]', 'null', '42', '"text"', '']) {
      await assertError('POST', '/notes', body, 400);
      await assertError('PATCH', `/notes/${id}`, body, 400);
    }
  });

  it('returns 400 for an undecodable note id', async () => {
    await assertError('GET', '/notes/%E0%A4%A', undefined, 400);
  });

  it('returns 413 for bodies over 64 KB', async () => {
    const created = await request('POST', '/notes', JSON.stringify({ text: 'a' }));
    const id = created.json.id;
    const oversized = jsonBodyOfSize(MAX_BODY_BYTES + 1);
    assert.equal(Buffer.byteLength(oversized), MAX_BODY_BYTES + 1);
    await assertError('POST', '/notes', oversized, 413);
    await assertError('PATCH', `/notes/${id}`, oversized, 413);
  });

  it('returns 413 for an oversized chunked body', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(16 * 1024));
    let sent = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (sent >= 5) return controller.close();
        sent++;
        controller.enqueue(chunk);
      },
    });
    const res = await fetch(`${base}/notes`, { method: 'POST', body: stream, duplex: 'half' });
    assert.equal(res.status, 413);
    assertJson(res);
    assert.equal(typeof (await res.json()).error, 'string');
  });

  it('accepts a body of exactly 64 KB', async () => {
    const atLimit = jsonBodyOfSize(MAX_BODY_BYTES);
    assert.equal(Buffer.byteLength(atLimit), MAX_BODY_BYTES);
    const r = await request('POST', '/notes', atLimit);
    assert.equal(r.res.status, 201);
    const p = await request('PATCH', `/notes/${r.json.id}`, atLimit);
    assert.equal(p.res.status, 200);
  });

  it('returns 500 without leaking details when the store throws', async () => {
    const broken = createServer({
      list: () => {
        throw new Error('secret detail');
      },
    });
    await new Promise((resolve) => broken.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${broken.address().port}/notes`);
      assert.equal(res.status, 500);
      assertJson(res);
      assert.deepEqual(await res.json(), { error: 'Internal Server Error' });
    } finally {
      broken.closeAllConnections?.();
      await new Promise((resolve) => broken.close(resolve));
    }
  });
});
