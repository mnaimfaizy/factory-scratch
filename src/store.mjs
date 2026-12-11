// A zero-dependency notes store backed by a single JSON file.
//
// Every change is written atomically: the next state goes to a temp file in
// the same directory, which is then renamed over the store file. The
// in-memory state is updated only after the rename succeeds, so a failed
// write leaves both the file and memory as they were.
//
// Limitation: mutations are serialized within one process only. Several
// processes writing the same file are not coordinated, and the last rename
// wins, so concurrent writers in different processes can lose updates.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

const FILE_VERSION = 1;
const MAX_TITLE_LENGTH = 200;

export class NotesValidationError extends Error {
  /**
   * @param {string} message
   * @param {'title' | 'body' | 'tags' | 'id' | null} field
   */
  constructor(message, field) {
    super(message);
    this.name = 'NotesValidationError';
    this.code = 'ERR_NOTE_VALIDATION';
    this.field = field;
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateTitle(title) {
  if (typeof title !== 'string') {
    throw new NotesValidationError('title must be a string', 'title');
  }
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new NotesValidationError('title must not be empty', 'title');
  }
  if (trimmed.length > MAX_TITLE_LENGTH) {
    throw new NotesValidationError(
      `title must be at most ${MAX_TITLE_LENGTH} characters`,
      'title',
    );
  }
  return trimmed;
}

function validateBody(body) {
  if (typeof body !== 'string') {
    throw new NotesValidationError('body must be a string', 'body');
  }
  return body;
}

function validateTags(tags) {
  if (!Array.isArray(tags)) {
    throw new NotesValidationError('tags must be an array', 'tags');
  }
  const seen = new Set();
  const result = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') {
      throw new NotesValidationError('every tag must be a string', 'tags');
    }
    const trimmed = tag.trim();
    if (trimmed.length === 0) {
      throw new NotesValidationError('tags must not be empty', 'tags');
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function isStoredNote(note) {
  return (
    isPlainObject(note) &&
    typeof note.id === 'string' &&
    note.id.length > 0 &&
    typeof note.title === 'string' &&
    typeof note.body === 'string' &&
    Array.isArray(note.tags) &&
    note.tags.every((tag) => typeof tag === 'string') &&
    typeof note.createdAt === 'string' &&
    typeof note.updatedAt === 'string'
  );
}

function parseStoreFile(text, filePath) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`notes store file ${filePath} is not valid JSON`, {
      cause: error,
    });
  }
  if (
    !isPlainObject(data) ||
    data.version !== FILE_VERSION ||
    !Array.isArray(data.notes)
  ) {
    throw new Error(
      `notes store file ${filePath} does not have the expected shape { version: ${FILE_VERSION}, notes: [...] }`,
    );
  }
  const notes = new Map();
  for (const note of data.notes) {
    if (!isStoredNote(note)) {
      throw new Error(`notes store file ${filePath} contains an invalid note`);
    }
    if (notes.has(note.id)) {
      throw new Error(
        `notes store file ${filePath} contains a duplicate note id`,
      );
    }
    notes.set(note.id, {
      id: note.id,
      title: note.title,
      body: note.body,
      tags: [...note.tags],
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    });
  }
  return notes;
}

async function writeFileAtomic(filePath, contents) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await open(tempPath, 'wx');
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * @param {{ filePath: string }} options
 */
export function createNotesStore({ filePath } = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('filePath must be a non-empty string');
  }

  /** @type {Map<string, object> | null} */
  let notes = null;
  /** @type {Promise<void> | null} */
  let loading = null;
  // Tail of the mutation queue. It never rejects, so one failed mutation
  // does not block the ones queued after it.
  let queue = Promise.resolve();

  function load() {
    if (!loading) {
      loading = (async () => {
        let text;
        try {
          text = await readFile(filePath, 'utf8');
        } catch (error) {
          if (error && error.code === 'ENOENT') {
            notes = new Map();
            return;
          }
          throw error;
        }
        notes = parseStoreFile(text, filePath);
      })();
      // A failed load is not memoized, so a later call can try again once
      // the file has been fixed. The file itself is never overwritten here.
      loading.catch(() => {
        loading = null;
      });
    }
    return loading;
  }

  function serialize(next) {
    return JSON.stringify(
      { version: FILE_VERSION, notes: [...next.values()] },
      null,
      2,
    );
  }

  // Runs `fn` after every earlier mutation has finished. `fn` receives the
  // current notes and returns { next, result }; when `next` is set it is
  // persisted and then committed to memory.
  function mutate(fn) {
    const run = queue.then(async () => {
      await load();
      const { next, result } = fn(notes);
      if (next) {
        await writeFileAtomic(filePath, serialize(next));
        notes = next;
      }
      return result;
    });
    queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  function sortedNotes() {
    // Array.prototype.sort is stable, so notes with equal createdAt keep
    // their insertion order.
    return [...notes.values()].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
    );
  }

  return {
    async create(input) {
      if (!isPlainObject(input)) {
        throw new NotesValidationError('note input must be an object', null);
      }
      const title = validateTitle(input.title);
      const body = input.body === undefined ? '' : validateBody(input.body);
      const tags = input.tags === undefined ? [] : validateTags(input.tags);

      return mutate((current) => {
        const now = new Date().toISOString();
        const note = {
          id: randomUUID(),
          title,
          body,
          tags,
          createdAt: now,
          updatedAt: now,
        };
        const next = new Map(current);
        next.set(note.id, note);
        return { next, result: structuredClone(note) };
      });
    },

    async get(id) {
      await load();
      if (typeof id !== 'string') return null;
      const note = notes.get(id);
      return note ? structuredClone(note) : null;
    },

    async list() {
      await load();
      return sortedNotes().map((note) => structuredClone(note));
    },

    async update(id, patch) {
      if (!isPlainObject(patch)) {
        throw new NotesValidationError('patch must be an object', null);
      }
      const changes = {};
      if (Object.hasOwn(patch, 'title')) {
        changes.title = validateTitle(patch.title);
      }
      if (Object.hasOwn(patch, 'body')) {
        changes.body = validateBody(patch.body);
      }
      if (Object.hasOwn(patch, 'tags')) {
        changes.tags = validateTags(patch.tags);
      }

      return mutate((current) => {
        if (typeof id !== 'string' || !current.has(id)) {
          return { next: null, result: null };
        }
        const existing = current.get(id);
        const note = {
          ...existing,
          ...changes,
          id: existing.id,
          createdAt: existing.createdAt,
          updatedAt: new Date().toISOString(),
        };
        const next = new Map(current);
        next.set(id, note);
        return { next, result: structuredClone(note) };
      });
    },

    async delete(id) {
      return mutate((current) => {
        if (typeof id !== 'string' || !current.has(id)) {
          return { next: null, result: false };
        }
        const next = new Map(current);
        next.delete(id);
        return { next, result: true };
      });
    },
  };
}
