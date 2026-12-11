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
      const existing = notes.get(id);
      if (!existing) return null;
      const note = { ...existing, ...patch, id };
      notes.set(id, note);
      return note;
    },
    remove: (id) => notes.delete(id),
  };
}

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
    init.body = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    init.headers = { 'Content-Type': 'application/json' };
  }
  const res = await fetch(base + path, init);
  const text = await res.text();
  const json = text === '' ? undefined : JSON.parse(text);
  return { res, json, text };
}

function assertJson(res) {
  assert.match(res.headers.get('content-type'), /^application\/json\b/);
}

async function assertError(promise, status) {
  const { res, json } = await promise;
  assert.equal(res.status, status);
  assertJson(res);
  assert.equal(typeof json.error, 'string');
  assert.ok(json.error.length > 0);
  return res;
}

describe('createServer', () => {
  it('does not bind a port', () => {
    const s = createServer(createFakeStore());
    assert.equal(s.listening, false);
    assert.equal(s.address(), null);
  });
});

describe('routes', () => {
  let created;

  it('GET /health returns 200', async () => {
    const { res, json } = await request('GET', '/health');
    assert.equal(res.status, 200);
    assertJson(res);
    assert.deepEqual(json, { status: 'ok' });
  });

  it('GET /notes returns an empty list at first', async () => {
    const { res, json } = await request('GET', '/notes');
    assert.equal(res.status, 200);
    assertJson(res);
    assert.deepEqual(json, []);
  });

  it('POST /notes creates a note with 201', async () => {
    const { res, json } = await request('POST', '/notes', { title: 'a', text: 'hello' });
    assert.equal(res.status, 201);
    assertJson(res);
    assert.equal(json.title, 'a');
    assert.equal(json.text, 'hello');
    assert.ok(json.id);
    created = json;
  });

  it('GET /notes lists the created note', async () => {
    const { res, json } = await request('GET', '/notes');
    assert.equal(res.status, 200);
    assertJson(res);
    assert.deepEqual(json, [created]);
  });

  it('GET /notes/:id returns the note', async () => {
    const { res, json } = await request('GET', `/notes/${created.id}`);
    assert.equal(res.status, 200);
    assertJson(res);
    assert.deepEqual(json, created);
  });

  it('GET /notes/:id returns 404 for a missing note', async () => {
    await assertError(request('GET', '/notes/missing'), 404);
  });

  it('PATCH /notes/:id updates the note and keeps its id', async () => {
    const { res, json } = await request('PATCH', `/notes/${created.id}`, { text: 'bye', id: 'x' });
    assert.equal(res.status, 200);
    assertJson(res);
    assert.deepEqual(json, { ...created, text: 'bye' });
  });

  it('PATCH /notes/:id returns 404 for a missing note', async () => {
    await assertError(request('PATCH', '/notes/missing', { text: 'x' }), 404);
  });

  it('DELETE /notes/:id returns 204 with an empty body', async () => {
    const { res, text } = await request('DELETE', `/notes/${created.id}`);
    assert.equal(res.status, 204);
    assert.equal(text, '');
    const after = await request('GET', `/notes/${created.id}`);
    assert.equal(after.res.status, 404);
  });

  it('DELETE /notes/:id returns 404 for a missing note', async () => {
    await assertError(request('DELETE', '/notes/missing'), 404);
  });

  it('returns 404 for an unknown path', async () => {
    await assertError(request('GET', '/nope'), 404);
    await assertError(request('GET', '/notes/1/extra'), 404);
  });

  it('returns 405 with Allow for a wrong method on /notes', async () => {
    const res = await assertError(request('DELETE', '/notes'), 405);
    assert.equal(res.headers.get('allow'), 'GET, POST');
  });

  it('returns 405 with Allow for a wrong method on /notes/:id', async () => {
    const res = await assertError(request('POST', '/notes/1'), 405);
    assert.equal(res.headers.get('allow'), 'GET, PATCH, DELETE');
  });

  it('returns 405 with Allow for a wrong method on /health', async () => {
    const res = await assertError(request('POST', '/health', {}), 405);
    assert.equal(res.headers.get('allow'), 'GET');
  });
});

describe('request bodies', () => {
  let noteId;

  before(async () => {
    const { json } = await request('POST', '/notes', { text: 'body tests' });
    noteId = json.id;
  });

  it('rejects malformed JSON with 400', async () => {
    await assertError(request('POST', '/notes', '{"text":'), 400);
    await assertError(request('PATCH', `/notes/${noteId}`, 'not json'), 400);
  });

  it('rejects non-object JSON with 400', async () => {
    await assertError(request('POST', '/notes', '[1,2]'), 400);
    await assertError(request('POST', '/notes', 'null'), 400);
    await assertError(request('POST', '/notes', '"text"'), 400);
    await assertError(request('PATCH', `/notes/${noteId}`, '42'), 400);
  });

  it('rejects an empty body with 400', async () => {
    await assertError(request('POST', '/notes', ''), 400);
  });

  it('rejects an invalid percent-encoded id with 400', async () => {
    await assertError(request('GET', '/notes/%E0%A4%A'), 400);
  });

  it('rejects a POST body over 64 KB with 413', async () => {
    const body = Buffer.alloc(MAX_BODY_BYTES + 1, 'a');
    await assertError(request('POST', '/notes', body), 413);
  });

  it('rejects a PATCH body over 64 KB with 413', async () => {
    const body = Buffer.alloc(MAX_BODY_BYTES + 1, 'a');
    await assertError(request('PATCH', `/notes/${noteId}`, body), 413);
  });

  it('accepts a valid JSON body of exactly 64 KB', async () => {
    const prefix = '{"text":"';
    const suffix = '"}';
    const filler = 'a'.repeat(MAX_BODY_BYTES - prefix.length - suffix.length);
    const body = prefix + filler + suffix;
    assert.equal(Buffer.byteLength(body), MAX_BODY_BYTES);
    const { res, json } = await request('POST', '/notes', body);
    assert.equal(res.status, 201);
    assertJson(res);
    assert.equal(json.text.length, filler.length);
  });

  it('server still serves requests after a 413', async () => {
    const { res } = await request('GET', '/health');
    assert.equal(res.status, 200);
  });
});
