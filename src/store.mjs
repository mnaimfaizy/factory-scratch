// A zero-dependency notes store backed by a single JSON file.
//
// Every mutation is serialized through an in-process queue and persisted
// atomically: the next state is written to a temp file in the same directory,
// fsynced, then renamed over the target. In-memory state only changes after
// the rename succeeds.
//
// Not supported: several processes writing the same file. There is no
// cross-process lock, so concurrent writers from different processes can lose
// updates (the last rename wins).

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

const FILE_VERSION = 1;
const TITLE_MAX = 200;

export class NotesValidationError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'NotesValidationError';
    this.code = 'ERR_NOTE_VALIDATION';
    this.field = field;
  }
}

function validateTitle(title) {
  if (typeof title !== 'string') {
    throw new NotesValidationError('title', 'title must be a string');
  }
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new NotesValidationError('title', 'title must not be empty');
  }
  if (trimmed.length > TITLE_MAX) {
    throw new NotesValidationError('title', `title must be at most ${TITLE_MAX} characters`);
  }
  return trimmed;
}

function validateBody(body) {
  if (typeof body !== 'string') {
    throw new NotesValidationError('body', 'body must be a string');
  }
  return body;
}

function validateTags(tags) {
  if (!Array.isArray(tags)) {
    throw new NotesValidationError('tags', 'tags must be an array');
  }
  const seen = new Set();
  const out = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') {
      throw new NotesValidationError('tags', 'every tag must be a string');
    }
    const trimmed = tag.trim();
    if (trimmed.length === 0) {
      throw new NotesValidationError('tags', 'tags must not be empty');
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidStoredNote(note) {
  return (
    isPlainObject(note) &&
    typeof note.id === 'string' &&
    note.id.length > 0 &&
    typeof note.title === 'string' &&
    typeof note.body === 'string' &&
    Array.isArray(note.tags) &&
    note.tags.every((t) => typeof t === 'string') &&
    typeof note.createdAt === 'string' &&
    typeof note.updatedAt === 'string'
  );
}

function pick(note) {
  return {
    id: note.id,
    title: note.title,
    body: note.body,
    tags: [...note.tags],
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

export function createNotesStore({ filePath } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('createNotesStore: filePath must be a non-empty string');
  }

  /** @type {Map<string, object>} insertion-ordered */
  let notes = new Map();
  let loadPromise = null;
  let queue = Promise.resolve();
  let dirReady = false;

  function load() {
    if (!loadPromise) {
      loadPromise = (async () => {
        let raw;
        try {
          raw = await readFile(filePath, 'utf8');
        } catch (err) {
          if (err && err.code === 'ENOENT') return;
          throw err;
        }
        let data;
        try {
          data = JSON.parse(raw);
        } catch (err) {
          throw new Error(`notes store: ${filePath} is not valid JSON: ${err.message}`);
        }
        if (
          !isPlainObject(data) ||
          data.version !== FILE_VERSION ||
          !Array.isArray(data.notes)
        ) {
          throw new Error(
            `notes store: ${filePath} has an unexpected shape (expected { version: ${FILE_VERSION}, notes: [...] })`,
          );
        }
        const loaded = new Map();
        for (const note of data.notes) {
          if (!isValidStoredNote(note) || loaded.has(note.id)) {
            throw new Error(`notes store: ${filePath} contains an invalid or duplicate note`);
          }
          loaded.set(note.id, pick(note));
        }
        notes = loaded;
      })();
    }
    return loadPromise;
  }

  async function persist(nextNotes) {
    if (!dirReady) {
      await mkdir(dirname(filePath), { recursive: true });
      dirReady = true;
    }
    const state = { version: FILE_VERSION, notes: [...nextNotes.values()] };
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(tmpPath, 'wx');
      await handle.writeFile(JSON.stringify(state, null, 2), 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(tmpPath, filePath);
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  // Run fn exclusively after loading. fn returns { next, result } where next is
  // the new Map to persist, or undefined to skip writing.
  function mutate(fn) {
    const run = queue.then(async () => {
      await load();
      const { next, result } = fn(notes);
      if (next !== undefined) {
        await persist(next);
        notes = next;
      }
      return result;
    });
    // Keep the queue alive after a failure so later calls still run.
    queue = run.catch(() => {});
    return run;
  }

  function nowIso(previous) {
    // Guarantee updatedAt moves forward even within the same millisecond.
    let now = Date.now();
    if (previous !== undefined) {
      const prev = Date.parse(previous);
      if (Number.isFinite(prev) && now <= prev) now = prev + 1;
    }
    return new Date(now).toISOString();
  }

  return {
    async create(input) {
      if (!isPlainObject(input)) {
        throw new NotesValidationError('title', 'note input must be an object');
      }
      const title = validateTitle(input.title);
      const body = input.body === undefined ? '' : validateBody(input.body);
      const tags = input.tags === undefined ? [] : validateTags(input.tags);

      return mutate((current) => {
        const ts = nowIso();
        const note = { id: randomUUID(), title, body, tags, createdAt: ts, updatedAt: ts };
        const next = new Map(current);
        next.set(note.id, note);
        return { next, result: pick(note) };
      });
    },

    async get(id) {
      await load();
      if (typeof id !== 'string') return null;
      const note = notes.get(id);
      return note ? pick(note) : null;
    },

    async list() {
      await load();
      // Map preserves insertion order; sort is stable, so ties keep it.
      return [...notes.values()]
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
        .map(pick);
    },

    async update(id, patch) {
      if (!isPlainObject(patch)) {
        throw new NotesValidationError('id', 'patch must be an object');
      }
      const changes = {};
      if (patch.title !== undefined) changes.title = validateTitle(patch.title);
      if (patch.body !== undefined) changes.body = validateBody(patch.body);
      if (patch.tags !== undefined) changes.tags = validateTags(patch.tags);

      return mutate((current) => {
        if (typeof id !== 'string' || !current.has(id)) {
          return { next: undefined, result: null };
        }
        const prev = current.get(id);
        const note = { ...prev, ...changes, updatedAt: nowIso(prev.updatedAt) };
        const next = new Map(current);
        next.set(id, note);
        return { next, result: pick(note) };
      });
    },

    async delete(id) {
      return mutate((current) => {
        if (typeof id !== 'string' || !current.has(id)) {
          return { next: undefined, result: false };
        }
        const next = new Map(current);
        next.delete(id);
        return { next, result: true };
      });
    },
  };
}
