import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { NotesValidationError, createNotesStore } from '../src/store.mjs';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function tempStorePath(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'notes-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'notes.json');
}

async function readBytes(filePath) {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

test('createNotesStore rejects a missing or empty filePath', () => {
  assert.throws(() => createNotesStore(), TypeError);
  assert.throws(() => createNotesStore({}), TypeError);
  assert.throws(() => createNotesStore({ filePath: '' }), TypeError);
  assert.throws(() => createNotesStore({ filePath: 42 }), TypeError);
});

test('create, get and list return well-formed notes', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });

  const note = await store.create({
    title: '  Groceries  ',
    body: 'milk, eggs',
    tags: [' food ', 'home', 'food', 'home '],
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
  assert.equal(note.title, 'Groceries');
  assert.equal(note.body, 'milk, eggs');
  assert.deepEqual(note.tags, ['food', 'home']);
  assert.match(note.createdAt, ISO_RE);
  assert.equal(note.updatedAt, note.createdAt);

  const minimal = await store.create({ title: 'Just a title' });
  assert.equal(minimal.body, '');
  assert.deepEqual(minimal.tags, []);

  assert.deepEqual(await store.get(note.id), note);
  assert.deepEqual(await store.list(), [note, minimal]);
});

test('returned notes are copies that cannot change stored state', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });

  const note = await store.create({ title: 'Original', tags: ['a'] });
  note.title = 'Changed';
  note.tags.push('b');

  const fetched = await store.get(note.id);
  assert.equal(fetched.title, 'Original');
  assert.deepEqual(fetched.tags, ['a']);

  fetched.tags.push('c');
  const [listed] = await store.list();
  listed.title = 'Changed again';
  assert.deepEqual(await store.get(note.id), {
    ...fetched,
    tags: ['a'],
  });
});

test('CRUD changes persist across new store instances', async (t) => {
  const filePath = await tempStorePath(t);

  const first = await createNotesStore({ filePath }).create({
    title: 'First',
    body: 'one',
    tags: ['x'],
  });
  const second = await createNotesStore({ filePath }).create({
    title: 'Second',
  });

  let reopened = createNotesStore({ filePath });
  assert.deepEqual(await reopened.get(first.id), first);
  assert.deepEqual(await reopened.list(), [first, second]);

  const updated = await reopened.update(first.id, {
    title: 'First (edited)',
    tags: ['y', 'z'],
  });

  reopened = createNotesStore({ filePath });
  assert.deepEqual(await reopened.get(first.id), updated);
  assert.equal(updated.body, 'one');

  assert.equal(await reopened.delete(second.id), true);

  reopened = createNotesStore({ filePath });
  assert.equal(await reopened.get(second.id), null);
  assert.deepEqual(await reopened.list(), [updated]);

  const onDisk = JSON.parse(await readFile(filePath, 'utf8'));
  assert.equal(onDisk.version, 1);
  assert.deepEqual(onDisk.notes, [updated]);
});

test('writes are atomic and leave no temp files behind', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });

  const a = await store.create({ title: 'A' });
  await store.create({ title: 'B' });
  await store.update(a.id, { body: 'changed' });
  await store.delete(a.id);

  assert.deepEqual(await readdir(path.dirname(filePath)), ['notes.json']);
});

test('creates the parent directory on the first write', async (t) => {
  const base = await tempStorePath(t);
  const filePath = path.join(path.dirname(base), 'nested', 'deeper', 'notes.json');
  const store = createNotesStore({ filePath });

  const note = await store.create({ title: 'Nested' });
  assert.deepEqual(await createNotesStore({ filePath }).get(note.id), note);
});

test('a failed write leaves memory and disk unchanged', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });
  assert.deepEqual(await store.list(), []);

  // A directory at filePath makes the final rename fail.
  await mkdir(filePath);
  await assert.rejects(store.create({ title: 'Will not persist' }));

  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await readdir(path.dirname(filePath)), ['notes.json']);
  assert.deepEqual(await readdir(filePath), []);

  // The queue keeps working after a failure.
  await rm(filePath, { recursive: true });
  const note = await store.create({ title: 'Persists' });
  assert.deepEqual(await createNotesStore({ filePath }).list(), [note]);
});

test('a missing file loads as an empty store without writing', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });

  assert.deepEqual(await store.list(), []);
  assert.equal(await store.get('anything'), null);
  assert.equal(await readBytes(filePath), null);
});

test('a corrupt file is rejected and never overwritten', async (t) => {
  for (const contents of [
    '{ not json',
    '[]',
    '{"version":2,"notes":[]}',
    '{"version":1}',
    '{"version":1,"notes":[{"id":"x"}]}',
  ]) {
    const filePath = await tempStorePath(t);
    await writeFile(filePath, contents);
    const store = createNotesStore({ filePath });

    await assert.rejects(store.list(), Error);
    await assert.rejects(store.get('x'), Error);
    await assert.rejects(store.create({ title: 'New' }), Error);
    await assert.rejects(store.update('x', { title: 'New' }), Error);
    await assert.rejects(store.delete('x'), Error);

    assert.equal(await readFile(filePath, 'utf8'), contents);
    assert.deepEqual(await readdir(path.dirname(filePath)), ['notes.json']);
  }
});

test('update sets a new updatedAt and keeps id and createdAt', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });

  const note = await store.create({ title: 'Before', body: 'b', tags: ['t'] });
  await delay(5);
  const updated = await store.update(note.id, {
    title: 'After',
    id: 'hijacked',
    createdAt: '2000-01-01T00:00:00.000Z',
    unknown: true,
  });

  assert.equal(updated.id, note.id);
  assert.equal(updated.createdAt, note.createdAt);
  assert.match(updated.updatedAt, ISO_RE);
  assert.ok(updated.updatedAt > note.updatedAt);
  assert.equal(updated.title, 'After');
  assert.equal(updated.body, 'b');
  assert.deepEqual(updated.tags, ['t']);
  assert.equal('unknown' in updated, false);
  assert.equal(await store.get('hijacked'), null);
  assert.deepEqual(await store.get(note.id), updated);
});

const invalidCases = [
  { field: 'title', patch: { title: '' } },
  { field: 'title', patch: { title: '   ' } },
  { field: 'title', patch: { title: 'x'.repeat(201) } },
  { field: 'title', patch: { title: 42 } },
  { field: 'title', patch: { title: null } },
  { field: 'body', patch: { body: 42 } },
  { field: 'body', patch: { body: null } },
  { field: 'tags', patch: { tags: 'not-an-array' } },
  { field: 'tags', patch: { tags: [''] } },
  { field: 'tags', patch: { tags: ['  '] } },
  { field: 'tags', patch: { tags: [1] } },
  { field: 'tags', patch: { tags: null } },
];

function describeCase({ patch }) {
  return JSON.stringify(patch, (key, value) =>
    typeof value === 'string' && value.length > 20
      ? `${value.length} chars`
      : value,
  );
}

for (const testCase of invalidCases) {
  test(`create rejects invalid input ${describeCase(testCase)}`, async (t) => {
    const filePath = await tempStorePath(t);
    const store = createNotesStore({ filePath });
    await store.create({ title: 'Existing', tags: ['keep'] });

    const bytesBefore = await readBytes(filePath);
    const listBefore = await store.list();

    await assert.rejects(
      store.create({ title: 'Valid title', ...testCase.patch }),
      (error) => {
        assert.ok(error instanceof NotesValidationError);
        assert.equal(error.name, 'NotesValidationError');
        assert.equal(error.code, 'ERR_NOTE_VALIDATION');
        assert.equal(error.field, testCase.field);
        return true;
      },
    );

    assert.deepEqual(await readBytes(filePath), bytesBefore);
    assert.deepEqual(await store.list(), listBefore);
    assert.deepEqual(await createNotesStore({ filePath }).list(), listBefore);
  });

  test(`update rejects invalid input ${describeCase(testCase)}`, async (t) => {
    const filePath = await tempStorePath(t);
    const store = createNotesStore({ filePath });
    const note = await store.create({ title: 'Existing', tags: ['keep'] });

    const bytesBefore = await readBytes(filePath);
    const listBefore = await store.list();

    await assert.rejects(store.update(note.id, testCase.patch), (error) => {
      assert.ok(error instanceof NotesValidationError);
      assert.equal(error.code, 'ERR_NOTE_VALIDATION');
      assert.equal(error.field, testCase.field);
      return true;
    });

    assert.deepEqual(await readBytes(filePath), bytesBefore);
    assert.deepEqual(await store.list(), listBefore);
    assert.deepEqual(await createNotesStore({ filePath }).list(), listBefore);
  });
}

test('create and update reject a non-object input', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });
  const note = await store.create({ title: 'Existing' });
  const bytesBefore = await readBytes(filePath);

  for (const bad of [undefined, null, 'title', 42, ['title']]) {
    await assert.rejects(store.create(bad), NotesValidationError);
    await assert.rejects(store.update(note.id, bad), NotesValidationError);
  }

  assert.deepEqual(await readBytes(filePath), bytesBefore);
  assert.deepEqual(await store.list(), [note]);
});

test('missing ids return null or false without throwing or writing', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });

  for (const id of ['missing', '', undefined, null, 42, {}]) {
    assert.equal(await store.get(id), null);
    assert.equal(await store.update(id, { title: 'New' }), null);
    assert.equal(await store.delete(id), false);
  }
  assert.equal(await readBytes(filePath), null);

  const note = await store.create({ title: 'Existing' });
  const bytesBefore = await readBytes(filePath);
  assert.equal(await store.update('missing', { title: 'New' }), null);
  assert.equal(await store.delete('missing'), false);
  assert.deepEqual(await readBytes(filePath), bytesBefore);
  assert.deepEqual(await store.list(), [note]);

  assert.equal(await store.delete(note.id), true);
  assert.equal(await store.delete(note.id), false);
});

test('concurrent creates are all persisted', async (t) => {
  const filePath = await tempStorePath(t);
  const store = createNotesStore({ filePath });

  const created = await Promise.all(
    Array.from({ length: 25 }, (_, i) => store.create({ title: `Note ${i}` })),
  );

  const ids = new Set(created.map((note) => note.id));
  assert.equal(ids.size, 25);

  const reloaded = await createNotesStore({ filePath }).list();
  assert.equal(reloaded.length, 25);
  assert.deepEqual(new Set(reloaded.map((note) => note.id)), ids);
  assert.deepEqual(await readdir(path.dirname(filePath)), ['notes.json']);
});
