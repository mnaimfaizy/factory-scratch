import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNotesStore, NotesValidationError } from '../src/store.mjs';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function tempFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'notes-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, filePath: join(dir, 'notes.json') };
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

describe('createNotesStore', () => {
  test('throws TypeError without a valid filePath', () => {
    assert.throws(() => createNotesStore(), TypeError);
    assert.throws(() => createNotesStore({}), TypeError);
    assert.throws(() => createNotesStore({ filePath: '' }), TypeError);
    assert.throws(() => createNotesStore({ filePath: 42 }), TypeError);
  });

  test('create, get and list return well-shaped notes', async (t) => {
    const { filePath } = await tempFile(t);
    const store = createNotesStore({ filePath });

    const note = await store.create({
      title: '  Hello  ',
      body: 'World',
      tags: [' a ', 'b', 'a', 'B'],
    });
    assert.deepEqual(Object.keys(note).sort(), [
      'body',
      'createdAt',
      'id',
      'tags',
      'title',
      'updatedAt',
    ]);
    assert.match(note.id, UUID_RE);
    assert.equal(note.title, 'Hello');
    assert.equal(note.body, 'World');
    assert.deepEqual(note.tags, ['a', 'b', 'B']);
    assert.match(note.createdAt, ISO_RE);
    assert.equal(note.createdAt, note.updatedAt);

    assert.deepEqual(await store.get(note.id), note);
    assert.deepEqual(await store.list(), [note]);
  });

  test('body and tags default when omitted', async (t) => {
    const { filePath } = await tempFile(t);
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'Only title' });
    assert.equal(note.body, '');
    assert.deepEqual(note.tags, []);
  });

  test('accepts a 200-character title and an empty body', async (t) => {
    const { filePath } = await tempFile(t);
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'x'.repeat(200), body: '' });
    assert.equal(note.title.length, 200);
    assert.equal(note.body, '');
  });

  test('returned notes are copies', async (t) => {
    const { filePath } = await tempFile(t);
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'T', tags: ['x'] });
    note.title = 'changed';
    note.tags.push('y');
    const fromGet = await store.get(note.id);
    fromGet.tags.push('z');
    const [fromList] = await store.list();
    fromList.title = 'other';
    assert.deepEqual(await store.get(note.id), {
      ...note,
      title: 'T',
      tags: ['x'],
    });
  });

  test('list is ordered by createdAt then insertion order', async (t) => {
    const { filePath } = await tempFile(t);
    const store = createNotesStore({ filePath });
    const a = await store.create({ title: 'a' });
    const b = await store.create({ title: 'b' });
    const c = await store.create({ title: 'c' });
    assert.deepEqual(
      (await store.list()).map((n) => n.id),
      [a.id, b.id, c.id],
    );
  });

  test('CRUD persists across new store instances', async (t) => {
    const { dir, filePath } = await tempFile(t);

    const s1 = createNotesStore({ filePath });
    const a = await s1.create({ title: 'A', body: 'alpha', tags: ['x'] });
    const b = await s1.create({ title: 'B' });

    const s2 = createNotesStore({ filePath });
    assert.deepEqual(await s2.get(a.id), a);
    assert.deepEqual(await s2.list(), [a, b]);

    const updated = await s2.update(a.id, { title: 'A2', tags: ['y', 'y'] });
    assert.equal(updated.title, 'A2');
    assert.deepEqual(updated.tags, ['y']);

    const s3 = createNotesStore({ filePath });
    assert.deepEqual(await s3.get(a.id), updated);
    assert.equal(await s3.delete(b.id), true);

    const s4 = createNotesStore({ filePath });
    assert.equal(await s4.get(b.id), null);
    assert.deepEqual(await s4.list(), [updated]);

    // Atomic writes leave no temp files behind.
    assert.deepEqual(await readdir(dir), ['notes.json']);
  });

  test('update sets a new updatedAt and keeps id and createdAt', async (t) => {
    const { filePath } = await tempFile(t);
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'T', body: 'b' });
    const updated = await store.update(note.id, {
      body: 'new',
      id: 'hijack',
      createdAt: '1970-01-01T00:00:00.000Z',
      extra: true,
    });
    assert.equal(updated.id, note.id);
    assert.equal(updated.createdAt, note.createdAt);
    assert.equal(updated.title, 'T');
    assert.equal(updated.body, 'new');
    assert.ok(updated.updatedAt > note.updatedAt, 'updatedAt moves forward');
    assert.equal('extra' in updated, false);
  });

  test('a missing file is an empty store and is not created by reads', async (t) => {
    const { filePath } = await tempFile(t);
    const store = createNotesStore({ filePath });
    assert.deepEqual(await store.list(), []);
    assert.equal(await exists(filePath), false);
  });

  test('creates the parent directory on first write', async (t) => {
    const { dir } = await tempFile(t);
    const filePath = join(dir, 'nested', 'deeper', 'notes.json');
    const store = createNotesStore({ filePath });
    await store.create({ title: 'T' });
    assert.equal(await exists(filePath), true);
  });

  for (const [label, contents] of [
    ['unparseable JSON', '{ not json'],
    ['wrong shape', JSON.stringify({ notes: 'nope' })],
    ['wrong version', JSON.stringify({ version: 2, notes: [] })],
    ['invalid note', JSON.stringify({ version: 1, notes: [{ id: 1 }] })],
  ]) {
    test(`rejects a corrupt file (${label}) without overwriting it`, async (t) => {
      const { filePath } = await tempFile(t);
      await writeFile(filePath, contents);
      const store = createNotesStore({ filePath });
      await assert.rejects(store.list());
      await assert.rejects(store.create({ title: 'T' }));
      assert.equal(await readFile(filePath, 'utf8'), contents);
    });
  }

  describe('validation rejects without mutating stored data', () => {
    const invalid = [
      ['title', { title: '' }],
      ['title', { title: '   ' }],
      ['title', { title: 'x'.repeat(201) }],
      ['title', { title: ' ' + 'x'.repeat(201) + ' ' }],
      ['title', { title: 42 }],
      ['title', { title: null }],
      ['body', { body: 42 }],
      ['body', { body: null }],
      ['tags', { tags: 'a' }],
      ['tags', { tags: null }],
      ['tags', { tags: [''] }],
      ['tags', { tags: ['  '] }],
      ['tags', { tags: [1] }],
      ['tags', { tags: ['ok', 1] }],
    ];

    for (const [field, input] of invalid) {
      const desc = JSON.stringify(input).slice(0, 40);
      test(`create and update reject ${desc}`, async (t) => {
        const { filePath } = await tempFile(t);
        const store = createNotesStore({ filePath });
        const seed = await store.create({ title: 'Seed', body: 'b', tags: ['t'] });
        const bytesBefore = await readFile(filePath, 'utf8');
        const listBefore = await store.list();

        const createInput = { title: 'Valid', ...input };
        await assert.rejects(store.create(createInput), (err) => {
          assert.ok(err instanceof NotesValidationError);
          assert.equal(err.name, 'NotesValidationError');
          assert.equal(err.code, 'ERR_NOTE_VALIDATION');
          assert.equal(err.field, field);
          return true;
        });
        await assert.rejects(store.update(seed.id, input), (err) => {
          assert.ok(err instanceof NotesValidationError);
          assert.equal(err.field, field);
          return true;
        });

        assert.equal(await readFile(filePath, 'utf8'), bytesBefore);
        assert.deepEqual(await store.list(), listBefore);
        const reopened = createNotesStore({ filePath });
        assert.deepEqual(await reopened.list(), listBefore);
      });
    }

    test('update rejects a non-object patch', async (t) => {
      const { filePath } = await tempFile(t);
      const store = createNotesStore({ filePath });
      const seed = await store.create({ title: 'Seed' });
      for (const patch of [null, undefined, 'x', 1, ['title']]) {
        await assert.rejects(store.update(seed.id, patch), NotesValidationError);
      }
      assert.deepEqual(await store.list(), [seed]);
    });

    test('create rejects a non-object input', async (t) => {
      const { filePath } = await tempFile(t);
      const store = createNotesStore({ filePath });
      for (const input of [null, undefined, 'x', 1]) {
        await assert.rejects(store.create(input), NotesValidationError);
      }
      assert.equal(await exists(filePath), false);
    });
  });

  describe('missing ids', () => {
    test('get, update and delete return null/false without writing on a new store', async (t) => {
      const { dir, filePath } = await tempFile(t);
      const store = createNotesStore({ filePath });
      assert.equal(await store.get('nope'), null);
      assert.equal(await store.update('nope', { title: 'x' }), null);
      assert.equal(await store.delete('nope'), false);
      assert.equal(await exists(filePath), false);
      assert.deepEqual(await readdir(dir), []);
    });

    test('missing ids do not rewrite an existing file', async (t) => {
      const { filePath } = await tempFile(t);
      const store = createNotesStore({ filePath });
      await store.create({ title: 'Seed' });
      const before = await stat(filePath);
      const bytesBefore = await readFile(filePath, 'utf8');

      assert.equal(await store.update('missing', { title: 'x' }), null);
      assert.equal(await store.delete('missing'), false);
      assert.equal(await store.get('missing'), null);

      const after = await stat(filePath);
      assert.equal(after.ino, before.ino, 'file was not replaced');
      assert.equal(await readFile(filePath, 'utf8'), bytesBefore);
    });

    test('non-string ids are treated as not found', async (t) => {
      const { filePath } = await tempFile(t);
      const store = createNotesStore({ filePath });
      await store.create({ title: 'Seed' });
      for (const id of [undefined, null, 1, {}, []]) {
        assert.equal(await store.get(id), null);
        assert.equal(await store.update(id, { title: 'x' }), null);
        assert.equal(await store.delete(id), false);
      }
      assert.equal((await store.list()).length, 1);
    });

    test('deleting twice returns true then false', async (t) => {
      const { filePath } = await tempFile(t);
      const store = createNotesStore({ filePath });
      const note = await store.create({ title: 'T' });
      assert.equal(await store.delete(note.id), true);
      assert.equal(await store.delete(note.id), false);
    });
  });

  test('concurrent creates are all persisted', async (t) => {
    const { dir, filePath } = await tempFile(t);
    const store = createNotesStore({ filePath });
    const created = await Promise.all(
      Array.from({ length: 25 }, (_, i) => store.create({ title: `n${i}` })),
    );
    const reopened = createNotesStore({ filePath });
    const listed = await reopened.list();
    assert.equal(listed.length, 25);
    assert.deepEqual(
      new Set(listed.map((n) => n.id)),
      new Set(created.map((n) => n.id)),
    );
    assert.deepEqual(await readdir(dir), ['notes.json']);
  });

  test('a failed write leaves memory and disk unchanged and the queue usable', async (t) => {
    const { dir } = await tempFile(t);
    const parent = join(dir, 'sub');
    const filePath = join(parent, 'notes.json');
    const store = createNotesStore({ filePath });
    // Load succeeds against a missing file (empty store).
    assert.deepEqual(await store.list(), []);

    // Now make the parent path a regular file so the write fails.
    await writeFile(parent, '');
    await assert.rejects(store.create({ title: 'T' }));
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await readdir(dir), ['sub']);

    // After the obstacle is gone, the queue still accepts work.
    await rm(parent);
    const note = await store.create({ title: 'T2' });
    assert.deepEqual(await store.list(), [note]);
    assert.deepEqual(await readdir(parent), ['notes.json']);
  });
});
