import http from 'node:http';

/**
 * Zero-dependency JSON HTTP API for notes.
 *
 * The server depends only on this store interface. Each method may be sync
 * or async; the server awaits every result.
 *
 * @typedef {{ id: string | number, [key: string]: unknown }} Note
 *
 * @typedef {object} NotesStore
 * @property {() => Note[] | Promise<Note[]>} list
 *   Returns every note.
 * @property {(id: string) => Note | null | undefined | Promise<Note | null | undefined>} get
 *   Returns the note, or null/undefined when it does not exist (404).
 * @property {(data: object) => Note | Promise<Note>} create
 *   Creates a note from a JSON object and returns it with an `id`.
 * @property {(id: string, patch: object) => Note | null | undefined | Promise<Note | null | undefined>} update
 *   Applies `patch` and returns the updated note, or null/undefined when the
 *   note does not exist (404). The server never passes an `id` in `patch`.
 * @property {(id: string) => boolean | Promise<boolean>} remove
 *   Deletes the note; returns false when it does not exist (404).
 */

/** Largest accepted request body, in bytes (64 KB). */
export const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {Record<string, string>} [headers]
   */
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} value
 * @param {Record<string, string>} [headers]
 */
function sendJson(res, status, value, headers = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** @param {http.ServerResponse} res */
function send204(res) {
  res.writeHead(204);
  res.end();
}

/**
 * Reads and parses a JSON object body, enforcing MAX_BODY_BYTES.
 *
 * @param {http.IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () =>
      new HttpError(413, `Request body exceeds ${MAX_BODY_BYTES} bytes`, {
        Connection: 'close',
      });

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      // Do not buffer it; drain whatever arrives so the client still sees the 413.
      req.resume();
      reject(tooLarge());
      return;
    }

    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let done = false;

    const onData = (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        chunks.length = 0;
        req.off('data', onData);
        req.resume();
        reject(tooLarge());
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
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        reject(new HttpError(400, 'Malformed JSON'));
        return;
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        reject(new HttpError(400, 'Request body must be a JSON object'));
        return;
      }
      resolve(value);
    });
  });
}

/**
 * @param {Record<string, unknown>} obj
 * @returns {Record<string, unknown>}
 */
function withoutId(obj) {
  const { id: _ignored, ...rest } = obj;
  return rest;
}

const NOTE_PATH = /^\/notes\/([^/]+)$/;

/**
 * Resolves a pathname to a route.
 *
 * @param {string} pathname
 * @returns {{ name: 'health' | 'notes' | 'note', allow: string[], id?: string } | null}
 */
function matchRoute(pathname) {
  if (pathname === '/health') return { name: 'health', allow: ['GET'] };
  if (pathname === '/notes') return { name: 'notes', allow: ['GET', 'POST'] };
  const m = NOTE_PATH.exec(pathname);
  if (m) {
    let id;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      throw new HttpError(400, 'Invalid note id');
    }
    return { name: 'note', allow: ['GET', 'PATCH', 'DELETE'], id };
  }
  return null;
}

/**
 * Creates (but does not bind) an HTTP server exposing the notes store.
 *
 * @param {NotesStore} store
 * @returns {http.Server}
 */
export function createServer(store) {
  if (!store) throw new TypeError('createServer(store) requires a store');

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = matchRoute(url.pathname);
      if (!route) throw new HttpError(404, 'Not Found');

      const method = req.method ?? 'GET';
      if (!route.allow.includes(method)) {
        throw new HttpError(405, 'Method Not Allowed', { Allow: route.allow.join(', ') });
      }

      if (route.name === 'health') {
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      if (route.name === 'notes') {
        if (method === 'GET') {
          sendJson(res, 200, await store.list());
          return;
        }
        const data = await readJsonBody(req);
        sendJson(res, 201, await store.create(data));
        return;
      }

      const id = /** @type {string} */ (route.id);
      if (method === 'GET') {
        const note = await store.get(id);
        if (note == null) throw new HttpError(404, 'Note not found');
        sendJson(res, 200, note);
        return;
      }
      if (method === 'PATCH') {
        const patch = withoutId(await readJsonBody(req));
        const note = await store.update(id, patch);
        if (note == null) throw new HttpError(404, 'Note not found');
        sendJson(res, 200, note);
        return;
      }
      // DELETE
      const removed = await store.remove(id);
      if (!removed) throw new HttpError(404, 'Note not found');
      send204(res);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message }, err.headers);
      } else {
        sendJson(res, 500, { error: 'Internal Server Error' });
      }
    }
  });
}
