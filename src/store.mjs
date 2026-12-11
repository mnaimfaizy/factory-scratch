// A zero-dependency notes store backed by a single JSON file.
//
// Writes are atomic within one process: each mutation writes a temp file in
// the same directory and renames it over the target. Several processes writing
// the same file are not supported (the last rename wins and earlier updates
// can be lost).

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

const FILE_VERSION = 1;
const MAX_TITLE_LENGTH = 200;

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
  if (trimmed.length > MAX_TITLE_LENGTH) {
    throw new NotesValidationError(
      'title',
      `title must be at most ${MAX_TITLE_LENGTH} characters`,
    );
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
  const result = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') {
      throw new NotesValidationError('tags', 'each tag must be a string');
    }
    const trimmed = tag.trim();
    if (trimmed.length === 0) {
      throw new NotesValidationError('tags', 'tags must not be empty');
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidStoredNote(note) {
  return (
    isPlainObject(note) &&
    typeof note.id === 'string' &&
    typeof note.title === 'string' &&
    typeof note.body === 'string' &&
    Array.isArray(note.tags) &&
    note.tags.every((t) => typeof t === 'string') &&
    typeof note.createdAt === 'string' &&
    typeof note.updatedAt === 'string'
  );
}

export function createNotesStore({ filePath } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('createNotesStore: filePath must be a non-empty string');
  }

  /** @type {Promise<Map<string, object>> | null} */
  let loading = null;
  /** @type {Map<string, object>} */
  let notes;
  // Serializes mutations so concurrent calls cannot interleave.
  let queue = Promise.resolve();

  function load() {
    if (!loading) {
      loading = (async () => {
        let text;
        try {
          text = await readFile(filePath, 'utf8');
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            notes = new Map();
            return notes;
          }
          throw err;
        }
        let data;
        try {
          data = JSON.parse(text);
        } catch (err) {
          throw new Error(`Notes file ${filePath} is not valid JSON`, { cause: err });
        }
        if (
          !isPlainObject(data) ||
          data.version !== FILE_VERSION ||
          !Array.isArray(data.notes) ||
          !data.notes.every(isValidStoredNote)
        ) {
          throw new Error(`Notes file ${filePath} has an unexpected shape`);
        }
        const map = new Map();
        for (const note of data.notes) {
          map.set(note.id, structuredClone(note));
        }
        notes = map;
        return notes;
      })();
      // Allow a later call to retry if loading failed (e.g. after the file is fixed).
      loading.catch(() => {
        loading = null;
      });
    }
    return loading;
  }

  async function persist(nextNotes) {
    const state = { version: FILE_VERSION, notes: [...nextNotes.values()] };
    const json = JSON.stringify(state, null, 2) + '\n';
    await mkdir(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(tmpPath, 'w');
      try {
        await handle.writeFile(json, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmpPath, filePath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  // Runs `fn` exclusively. `fn` receives the current notes and returns
  // { next, result }; `next` (a new Map) is persisted and committed, or, when
  // absent, nothing is written.
  function mutate(fn) {
    const run = queue.then(async () => {
      await load();
      const { next, result } = fn(notes);
      if (next) {
        await persist(next);
        notes = next;
      }
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  function sortedNotes(map) {
    // Map preserves insertion order and Array#sort is stable, so ties on
    // createdAt keep insertion order.
    return [...map.values()].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
    );
  }

  function nowIso(previous) {
    const now = new Date().toISOString();
    return previous && now < previous ? previous : now;
  }

  return {
    async create(input = {}) {
      if (!isPlainObject(input)) {
        throw new NotesValidationError('title', 'note input must be an object');
      }
      const title = validateTitle(input.title);
      const body = input.body === undefined ? '' : validateBody(input.body);
      const tags = input.tags === undefined ? [] : validateTags(input.tags);
      return mutate((current) => {
        const now = nowIso();
        const note = { id: randomUUID(), title, body, tags, createdAt: now, updatedAt: now };
        const next = new Map(current);
        next.set(note.id, note);
        return { next, result: structuredClone(note) };
      });
    },

    async get(id) {
      await queue;
      await load();
      if (typeof id !== 'string') return null;
      const note = notes.get(id);
      return note ? structuredClone(note) : null;
    },

    async list() {
      await queue;
      await load();
      return sortedNotes(notes).map((note) => structuredClone(note));
    },

    async update(id, patch) {
      if (!isPlainObject(patch)) {
        throw new NotesValidationError('patch', 'patch must be an object');
      }
      const changes = {};
      if (patch.title !== undefined) changes.title = validateTitle(patch.title);
      if (patch.body !== undefined) changes.body = validateBody(patch.body);
      if (patch.tags !== undefined) changes.tags = validateTags(patch.tags);
      return mutate((current) => {
        if (typeof id !== 'string' || !current.has(id)) {
          return { result: null };
        }
        const existing = current.get(id);
        const updated = {
          ...existing,
          ...changes,
          id: existing.id,
          createdAt: existing.createdAt,
          updatedAt: nowIso(existing.updatedAt),
        };
        const next = new Map(current);
        next.set(id, updated);
        return { next, result: structuredClone(updated) };
      });
    },

    async delete(id) {
      return mutate((current) => {
        if (typeof id !== 'string' || !current.has(id)) {
          return { result: false };
        }
        const next = new Map(current);
        next.delete(id);
        return { next, result: true };
      });
    },
  };
}
