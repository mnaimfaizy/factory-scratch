import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createServer, MAX_BODY_BYTES } from '../src/server.mjs';

/** In-memory fake implementing the store interface documented in src/server.mjs. */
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

/**
 * @param {string} path
 * @param {RequestInit & { json?: unknown }} [init]
 */
async function request(path, init = {}) {
  const { json, ...rest } = init;
  const opts = { ...rest, headers: { ...(rest.headers ?? {}) } };
  if (json !== undefined) {
    opts.body = JSON.stringify(json);
    opts.headers['content-type'] = 'application/json';
  }
  const res = await fetch(base + path, opts);
  const text = await res.text();
  let body;
  if (text !== '') body = JSON.parse(text);
  return { res, text, body };
}

function assertJson(res) {
  assert.match(res.headers.get('content-type') ?? '', /^application\/json\b/);
}

function assertError(r, status) {
  assert.equal(r.res.status, status);
  assertJson(r.res);
  assert.equal(typeof r.body?.error, 'string');
  assert.ok(r.body.error.length > 0);
}

/** A body of valid JSON (`{"text":"xxx..."}`) of exactly `bytes` bytes. */
function jsonBodyOfSize(bytes) {
  const overhead = Buffer.byteLength(JSON.stringify({ text: '' }));
  const body = JSON.stringify({ text: 'x'.repeat(bytes - overhead) });
  assert.equal(Buffer.byteLength(body), bytes);
  return body;
}

describe('createServer', () => {
  it('returns an unbound http.Server', async () => {
    const { Server } = await import('node:http');
    const s = createServer(createFakeStore());
    assert.ok(s instanceof Server);
    assert.equal(s.listening, false);
  });
});

describe('GET /health', () => {
  it('returns 200 with status ok', async () => {
    const r = await request('/health');
    assert.equal(r.res.status, 200);
    assertJson(r.res);
    assert.deepEqual(r.body, { status: 'ok' });
  });

  it('returns 405 with Allow for other methods', async () => {
    const r = await request('/health', { method: 'POST' });
    assertError(r, 405);
    assert.equal(r.res.headers.get('allow'), 'GET');
  });
});

describe('notes CRUD', () => {
  let created;

  it('GET /notes lists no notes at first', async () => {
    const r = await request('/notes');
    assert.equal(r.res.status, 200);
    assertJson(r.res);
    assert.deepEqual(r.body, []);
  });

  it('POST /notes creates a note and returns 201', async () => {
    const r = await request('/notes', { method: 'POST', json: { text: 'hello' } });
    assert.equal(r.res.status, 201);
    assertJson(r.res);
    assert.equal(r.body.text, 'hello');
    assert.ok(r.body.id !== undefined);
    created = r.body;
  });

  it('GET /notes lists the created note', async () => {
    const r = await request('/notes');
    assert.equal(r.res.status, 200);
    assertJson(r.res);
    assert.deepEqual(r.body, [created]);
  });

  it('GET /notes/:id returns the note', async () => {
    const r = await request(`/notes/${created.id}`);
    assert.equal(r.res.status, 200);
    assertJson(r.res);
    assert.deepEqual(r.body, created);
  });

  it('PATCH /notes/:id updates the note and ignores id', async () => {
    const r = await request(`/notes/${created.id}`, {
      method: 'PATCH',
      json: { text: 'updated', id: 'hijack' },
    });
    assert.equal(r.res.status, 200);
    assertJson(r.res);
    assert.equal(r.body.text, 'updated');
    assert.equal(r.body.id, created.id);

    const after = await request('/notes/hijack');
    assertError(after, 404);
  });

  it('DELETE /notes/:id returns 204 with an empty body', async () => {
    const r = await request(`/notes/${created.id}`, { method: 'DELETE' });
    assert.equal(r.res.status, 204);
    assert.equal(r.text, '');

    const gone = await request(`/notes/${created.id}`);
    assertError(gone, 404);
  });
});

describe('404 Not Found', () => {
  it('GET /notes/:id for a missing note', async () => {
    assertError(await request('/notes/missing'), 404);
  });

  it('PATCH /notes/:id for a missing note', async () => {
    assertError(await request('/notes/missing', { method: 'PATCH', json: { text: 'x' } }), 404);
  });

  it('DELETE /notes/:id for a missing note', async () => {
    assertError(await request('/notes/missing', { method: 'DELETE' }), 404);
  });

  it('an unknown path', async () => {
    assertError(await request('/nope'), 404);
    assertError(await request('/notes/a/b'), 404);
  });
});

describe('405 Method Not Allowed', () => {
  it('on /notes', async () => {
    const r = await request('/notes', { method: 'DELETE' });
    assertError(r, 405);
    assert.equal(r.res.headers.get('allow'), 'GET, POST');
  });

  it('on /notes/:id', async () => {
    const r = await request('/notes/1', { method: 'POST', json: {} });
    assertError(r, 405);
    assert.equal(r.res.headers.get('allow'), 'GET, PATCH, DELETE');
  });
});

describe('400 Bad Request', () => {
  const badBodies = {
    'malformed JSON': '{"text": ',
    'an array body': '[1, 2, 3]',
    'a null body': 'null',
    'a primitive body': '"just a string"',
    'an empty body': '',
  };

  for (const [label, body] of Object.entries(badBodies)) {
    it(`POST /notes with ${label}`, async () => {
      const r = await request('/notes', {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json' },
      });
      assertError(r, 400);
    });
  }

  it('PATCH /notes/:id with malformed JSON', async () => {
    const created = await request('/notes', { method: 'POST', json: { text: 'a' } });
    const r = await request(`/notes/${created.body.id}`, {
      method: 'PATCH',
      body: 'not json',
      headers: { 'content-type': 'application/json' },
    });
    assertError(r, 400);
  });

  it('PATCH /notes/:id with an array body', async () => {
    const created = await request('/notes', { method: 'POST', json: { text: 'a' } });
    const r = await request(`/notes/${created.body.id}`, { method: 'PATCH', json: [] });
    assertError(r, 400);
  });

  it('an id that is not valid percent-encoding', async () => {
    assertError(await request('/notes/%E0%A4%A'), 400);
  });
});

describe('413 Payload Too Large', () => {
  const oversized = jsonBodyOfSize(MAX_BODY_BYTES + 1);

  it('uses a 64 KB limit', () => {
    assert.equal(MAX_BODY_BYTES, 65536);
  });

  it('POST /notes with a body over 64 KB', async () => {
    const r = await request('/notes', {
      method: 'POST',
      body: oversized,
      headers: { 'content-type': 'application/json' },
    });
    assertError(r, 413);
  });

  it('PATCH /notes/:id with a body over 64 KB', async () => {
    const created = await request('/notes', { method: 'POST', json: { text: 'a' } });
    const r = await request(`/notes/${created.body.id}`, {
      method: 'PATCH',
      body: oversized,
      headers: { 'content-type': 'application/json' },
    });
    assertError(r, 413);
  });

  it('POST /notes with a chunked body over 64 KB (no Content-Length)', async () => {
    const bytes = new TextEncoder().encode(oversized);
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 8192) controller.enqueue(bytes.slice(i, i + 8192));
        controller.close();
      },
    });
    const r = await request('/notes', {
      method: 'POST',
      body: stream,
      duplex: 'half',
      headers: { 'content-type': 'application/json' },
    });
    assertError(r, 413);
  });

  it('accepts a body of exactly 64 KB', async () => {
    const r = await request('/notes', {
      method: 'POST',
      body: jsonBodyOfSize(MAX_BODY_BYTES),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(r.res.status, 201);
    assertJson(r.res);
  });

  it('accepts a PATCH body of exactly 64 KB', async () => {
    const created = await request('/notes', { method: 'POST', json: { text: 'a' } });
    const r = await request(`/notes/${created.body.id}`, {
      method: 'PATCH',
      body: jsonBodyOfSize(MAX_BODY_BYTES),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(r.res.status, 200);
    assertJson(r.res);
  });
});

describe('500 safety net', () => {
  it('maps a store failure to 500 without leaking details', async () => {
    const failing = createServer({
      list: () => {
        throw new Error('secret internals');
      },
    });
    await new Promise((resolve) => failing.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${failing.address().port}/notes`);
      const body = await res.json();
      assert.equal(res.status, 500);
      assertJson(res);
      assert.deepEqual(body, { error: 'Internal Server Error' });
    } finally {
      failing.closeAllConnections?.();
      await new Promise((resolve) => failing.close(resolve));
    }
  });
});
