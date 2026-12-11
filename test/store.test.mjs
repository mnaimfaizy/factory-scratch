import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNotesStore, NotesValidationError } from '../src/store.mjs';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let dir;
let filePath;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'notes-store-'));
  filePath = join(dir, 'notes.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function fileExists(path) {
  try {
    await readFile(path);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

describe('createNotesStore', () => {
  test('throws TypeError without a filePath', () => {
    assert.throws(() => createNotesStore(), TypeError);
    assert.throws(() => createNotesStore({ filePath: '' }), TypeError);
    assert.throws(() => createNotesStore({ filePath: 42 }), TypeError);
  });

  test('a missing file is an empty store and is not created by reads', async () => {
    const store = createNotesStore({ filePath });
    assert.deepEqual(await store.list(), []);
    assert.equal(await store.get('nope'), null);
    assert.equal(await fileExists(filePath), false);
  });

  test('rejects a corrupt file without overwriting it', async () => {
    await writeFile(filePath, '{ not json');
    const store = createNotesStore({ filePath });
    await assert.rejects(store.list(), /not valid JSON/);
    await assert.rejects(store.create({ title: 'x' }), /not valid JSON/);
    assert.equal(await readFile(filePath, 'utf8'), '{ not json');
  });

  test('rejects a file with the wrong shape', async () => {
    await writeFile(filePath, JSON.stringify({ notes: 'nope' }));
    const store = createNotesStore({ filePath });
    await assert.rejects(store.list(), /unexpected shape/);
  });
});

describe('CRUD', () => {
  test('create returns a full note with normalized fields', async () => {
    const store = createNotesStore({ filePath });
    const note = await store.create({
      title: '  Hello  ',
      body: 'World',
      tags: [' a ', 'b', 'a', 'b ', 'c'],
    });
    assert.deepEqual(Object.keys(note).sort(), [
      'body', 'createdAt', 'id', 'tags', 'title', 'updatedAt',
    ]);
    assert.equal(typeof note.id, 'string');
    assert.ok(note.id.length > 0);
    assert.equal(note.title, 'Hello');
    assert.equal(note.body, 'World');
    assert.deepEqual(note.tags, ['a', 'b', 'c']);
    assert.match(note.createdAt, ISO_RE);
    assert.equal(note.updatedAt, note.createdAt);
  });

  test('create defaults body to empty string and tags to []', async () => {
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'Only title' });
    assert.equal(note.body, '');
    assert.deepEqual(note.tags, []);
  });

  test('tag deduplication is case-sensitive', async () => {
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 't', tags: ['A', 'a', 'A'] });
    assert.deepEqual(note.tags, ['A', 'a']);
  });

  test('get and list return copies in creation order', async () => {
    const store = createNotesStore({ filePath });
    const a = await store.create({ title: 'a' });
    const b = await store.create({ title: 'b' });
    const c = await store.create({ title: 'c' });

    assert.deepEqual(await store.get(b.id), b);
    assert.deepEqual(
      (await store.list()).map((n) => n.id),
      [a.id, b.id, c.id],
    );

    const fetched = await store.get(a.id);
    fetched.title = 'mutated';
    fetched.tags.push('x');
    const listed = await store.list();
    listed[0].title = 'mutated too';
    assert.deepEqual(await store.get(a.id), a);
  });

  test('update changes fields, keeps id/createdAt, bumps updatedAt', async () => {
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'old', body: 'b', tags: ['x'] });
    await new Promise((r) => setTimeout(r, 5));
    const updated = await store.update(note.id, {
      title: ' new ',
      tags: ['y', 'y'],
      id: 'hijack',
      createdAt: '1970-01-01T00:00:00.000Z',
      extra: true,
    });
    assert.equal(updated.id, note.id);
    assert.equal(updated.createdAt, note.createdAt);
    assert.equal(updated.title, 'new');
    assert.equal(updated.body, 'b');
    assert.deepEqual(updated.tags, ['y']);
    assert.ok(updated.updatedAt > note.updatedAt);
    assert.equal('extra' in updated, false);
    assert.deepEqual(await store.get(note.id), updated);
  });

  test('delete removes a note', async () => {
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'gone' });
    assert.equal(await store.delete(note.id), true);
    assert.equal(await store.get(note.id), null);
    assert.deepEqual(await store.list(), []);
  });
});

describe('persistence', () => {
  test('create, update and delete persist across store instances', async () => {
    const s1 = createNotesStore({ filePath });
    const a = await s1.create({ title: 'a', body: 'one', tags: ['t'] });
    const b = await s1.create({ title: 'b' });

    const s2 = createNotesStore({ filePath });
    assert.deepEqual(await s2.list(), [a, b]);

    const a2 = await s2.update(a.id, { body: 'two' });
    const s3 = createNotesStore({ filePath });
    assert.deepEqual(await s3.get(a.id), a2);

    assert.equal(await s3.delete(b.id), true);
    const s4 = createNotesStore({ filePath });
    assert.deepEqual(await s4.list(), [a2]);
    assert.equal(await s4.get(b.id), null);
  });

  test('writes are atomic: no temp files are left behind', async () => {
    const store = createNotesStore({ filePath });
    const n = await store.create({ title: 'a' });
    await store.update(n.id, { title: 'b' });
    await store.create({ title: 'c' });
    await store.delete(n.id);
    assert.deepEqual(await readdir(dir), ['notes.json']);
    const data = JSON.parse(await readFile(filePath, 'utf8'));
    assert.equal(data.version, 1);
    assert.equal(data.notes.length, 1);
  });

  test('creates the parent directory if needed', async () => {
    const nested = join(dir, 'a', 'b', 'notes.json');
    const store = createNotesStore({ filePath: nested });
    await store.create({ title: 'x' });
    assert.equal(await fileExists(nested), true);
  });

  test('concurrent creates are all persisted', async () => {
    const store = createNotesStore({ filePath });
    const created = await Promise.all(
      Array.from({ length: 25 }, (_, i) => store.create({ title: `n${i}` })),
    );
    const fresh = createNotesStore({ filePath });
    const listed = await fresh.list();
    assert.equal(listed.length, 25);
    assert.deepEqual(
      new Set(listed.map((n) => n.id)),
      new Set(created.map((n) => n.id)),
    );
    assert.deepEqual(await readdir(dir), ['notes.json']);
  });
});

describe('validation', () => {
  const invalid = [
    { field: 'title', input: { title: '' } },
    { field: 'title', input: { title: '   ' } },
    { field: 'title', input: { title: 'x'.repeat(201) } },
    { field: 'title', input: { title: 42 } },
    { field: 'title', input: { title: null } },
    { field: 'body', input: { body: 42 } },
    { field: 'body', input: { body: null } },
    { field: 'tags', input: { tags: 'a,b' } },
    { field: 'tags', input: { tags: [''] } },
    { field: 'tags', input: { tags: ['  '] } },
    { field: 'tags', input: { tags: [1] } },
    { field: 'tags', input: { tags: ['ok', null] } },
  ];

  test('a 200-character title is accepted', async () => {
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'x'.repeat(200) });
    assert.equal(note.title.length, 200);
  });

  test('create without a title rejects', async () => {
    const store = createNotesStore({ filePath });
    await assert.rejects(store.create({}), NotesValidationError);
    await assert.rejects(store.create(), NotesValidationError);
  });

  for (const { field, input } of invalid) {
    const label = JSON.stringify(input);

    test(`create rejects ${label} without mutating data`, async () => {
      const store = createNotesStore({ filePath });
      await store.create({ title: 'seed', body: 'b', tags: ['t'] });
      const bytesBefore = await readFile(filePath, 'utf8');
      const listBefore = await store.list();

      await assert.rejects(
        store.create({ title: 'valid', ...input }),
        (err) => {
          assert.ok(err instanceof NotesValidationError);
          assert.equal(err.name, 'NotesValidationError');
          assert.equal(err.code, 'ERR_NOTE_VALIDATION');
          assert.equal(err.field, field);
          return true;
        },
      );

      assert.equal(await readFile(filePath, 'utf8'), bytesBefore);
      assert.deepEqual(await store.list(), listBefore);
    });

    test(`update rejects ${label} without mutating data`, async () => {
      const store = createNotesStore({ filePath });
      const seed = await store.create({ title: 'seed', body: 'b', tags: ['t'] });
      const bytesBefore = await readFile(filePath, 'utf8');
      const listBefore = await store.list();

      await assert.rejects(store.update(seed.id, input), (err) => {
        assert.ok(err instanceof NotesValidationError);
        assert.equal(err.field, field);
        return true;
      });

      assert.equal(await readFile(filePath, 'utf8'), bytesBefore);
      assert.deepEqual(await store.list(), listBefore);
    });
  }

  test('update rejects a non-object patch', async () => {
    const store = createNotesStore({ filePath });
    const seed = await store.create({ title: 'seed' });
    await assert.rejects(store.update(seed.id, null), NotesValidationError);
    await assert.rejects(store.update(seed.id, 'x'), NotesValidationError);
  });
});

describe('missing ids', () => {
  test('get/update/delete on a missing id return null/null/false', async () => {
    const store = createNotesStore({ filePath });
    await store.create({ title: 'keep' });
    const bytesBefore = await readFile(filePath, 'utf8');

    assert.equal(await store.get('missing'), null);
    assert.equal(await store.update('missing', { title: 'x' }), null);
    assert.equal(await store.delete('missing'), false);

    assert.equal(await readFile(filePath, 'utf8'), bytesBefore);
  });

  test('non-string ids are treated as not found', async () => {
    const store = createNotesStore({ filePath });
    for (const id of [undefined, null, 42, {}]) {
      assert.equal(await store.get(id), null);
      assert.equal(await store.update(id, { title: 'x' }), null);
      assert.equal(await store.delete(id), false);
    }
  });

  test('missing ids on a new store write no file', async () => {
    const store = createNotesStore({ filePath });
    assert.equal(await store.update('missing', { title: 'x' }), null);
    assert.equal(await store.delete('missing'), false);
    assert.equal(await store.get('missing'), null);
    assert.equal(await fileExists(filePath), false);
  });
});
