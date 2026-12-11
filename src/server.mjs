import http from 'node:http';

/**
 * Zero-dependency JSON HTTP API for notes.
 *
 * The server depends only on a store object with this interface. Each method
 * may be sync or async; the server awaits every result.
 *
 * @typedef {{ id: string | number, [key: string]: unknown }} Note
 *
 * @typedef {object} NotesStore
 * @property {() => Note[] | Promise<Note[]>} list
 *   Returns all notes.
 * @property {(id: string) => Note | null | undefined | Promise<Note | null | undefined>} get
 *   Returns the note, or null/undefined when it does not exist (404).
 * @property {(data: object) => Note | Promise<Note>} create
 *   Creates a note from a JSON object and returns it with an `id`.
 * @property {(id: string, patch: object) => Note | null | undefined | Promise<Note | null | undefined>} update
 *   Applies a partial update and returns the note, or null/undefined when it
 *   does not exist (404). The server strips `id` from the patch.
 * @property {(id: string) => boolean | Promise<boolean>} remove
 *   Deletes the note; returns false when it does not exist (404).
 */

export const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function send204(res) {
  res.writeHead(204);
  res.end();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.pause();
      reject(new HttpError(413, 'Payload Too Large', { Connection: 'close' }));
      return;
    }

    const chunks = [];
    let size = 0;
    let done = false;

    const onData = (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        req.off('data', onData);
        req.pause();
        reject(new HttpError(413, 'Payload Too Large', { Connection: 'close' }));
        return;
      }
      chunks.push(chunk);
    };

    req.on('data', onData);
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') {
        reject(new HttpError(400, 'Request body must be a JSON object'));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new HttpError(400, 'Malformed JSON'));
        return;
      }
      if (!isPlainObject(parsed)) {
        reject(new HttpError(400, 'Request body must be a JSON object'));
        return;
      }
      resolve(parsed);
    });
  });
}

function withoutId(obj) {
  const { id, ...rest } = obj;
  return rest;
}

const routes = [
  {
    pattern: /^\/health$/,
    methods: {
      GET: async (_req, res) => sendJson(res, 200, { status: 'ok' }),
    },
  },
  {
    pattern: /^\/notes$/,
    methods: {
      GET: async (_req, res, store) => sendJson(res, 200, await store.list()),
      POST: async (req, res, store) => {
        const data = await readJsonBody(req);
        const note = await store.create(withoutId(data));
        sendJson(res, 201, note);
      },
    },
  },
  {
    pattern: /^\/notes\/([^/]+)$/,
    methods: {
      GET: async (_req, res, store, id) => {
        const note = await store.get(id);
        if (note == null) throw new HttpError(404, 'Note not found');
        sendJson(res, 200, note);
      },
      PATCH: async (req, res, store, id) => {
        const patch = await readJsonBody(req);
        const note = await store.update(id, withoutId(patch));
        if (note == null) throw new HttpError(404, 'Note not found');
        sendJson(res, 200, note);
      },
      DELETE: async (_req, res, store, id) => {
        const removed = await store.remove(id);
        if (!removed) throw new HttpError(404, 'Note not found');
        send204(res);
      },
    },
  },
];

async function handle(req, res, store) {
  const { pathname } = new URL(req.url, 'http://localhost');

  for (const route of routes) {
    const match = route.pattern.exec(pathname);
    if (!match) continue;

    const handler = Object.hasOwn(route.methods, req.method)
      ? route.methods[req.method]
      : undefined;
    if (!handler) {
      throw new HttpError(405, 'Method Not Allowed', {
        Allow: Object.keys(route.methods).join(', '),
      });
    }

    let id;
    if (match[1] !== undefined) {
      try {
        id = decodeURIComponent(match[1]);
      } catch {
        throw new HttpError(400, 'Invalid note id');
      }
    }
    await handler(req, res, store, id);
    return;
  }

  throw new HttpError(404, 'Not Found');
}

/**
 * Create the notes HTTP server. Does not bind a port; the caller does.
 *
 * @param {NotesStore} store
 * @returns {http.Server}
 */
export function createServer(store) {
  return http.createServer((req, res) => {
    handle(req, res, store).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message }, err.headers);
        if (err.status === 413) {
          // Discard the rest of the upload after the response is written,
          // so the client sees the 413 rather than a reset.
          res.on('finish', () => req.resume());
        }
      } else {
        sendJson(res, 500, { error: 'Internal Server Error' });
      }
    });
  });
}
