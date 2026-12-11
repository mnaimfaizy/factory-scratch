/**
 * Zero-dependency JSON HTTP API for notes, built on `node:http`.
 *
 * `createServer(store)` returns an `http.Server` and never binds a port:
 * the caller decides where and when to listen.
 *
 * The store must implement this interface. Every method may be sync or
 * async; the server awaits each result.
 *
 * @typedef {{ id: string | number, [key: string]: unknown }} Note
 *
 * @typedef {object} NotesStore
 * @property {() => Note[] | Promise<Note[]>} list
 *   All notes.
 * @property {(id: string) => Note | null | undefined | Promise<Note | null | undefined>} get
 *   One note, or null/undefined when it does not exist (404).
 * @property {(data: object) => Note | Promise<Note>} create
 *   Creates a note from a JSON object and returns it, with an `id`.
 * @property {(id: string, patch: object) => Note | null | undefined | Promise<Note | null | undefined>} update
 *   Applies a partial update and returns the note, or null/undefined when it
 *   does not exist (404). The server strips `id` from the patch.
 * @property {(id: string) => boolean | Promise<boolean>} remove
 *   Deletes a note; returns false when it does not exist (404).
 */

import http from 'node:http';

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
  const payload = JSON.stringify(value);
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** @param {http.ServerResponse} res */
function send204(res) {
  res.writeHead(204);
  res.end();
}

/**
 * Reads the request body and parses it as a JSON object.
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
      reject(tooLarge());
      return;
    }

    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let done = false;

    const onData = (/** @type {Buffer} */ chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        chunks.length = 0;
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
        reject(new HttpError(400, 'Malformed JSON in request body'));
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
 * @param {string} pathname
 * @returns {{ allow: string[], id?: string } | null}
 */
function matchRoute(pathname) {
  if (pathname === '/health') return { allow: ['GET'] };
  if (pathname === '/notes') return { allow: ['GET', 'POST'] };
  const m = /^\/notes\/([^/]+)$/.exec(pathname);
  if (m) {
    let id;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      throw new HttpError(400, 'Invalid note id');
    }
    return { allow: ['GET', 'PATCH', 'DELETE'], id };
  }
  return null;
}

/**
 * @param {NotesStore} store
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handle(store, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const route = matchRoute(url.pathname);
  if (!route) throw new HttpError(404, 'Not Found');

  const method = req.method ?? 'GET';
  if (!route.allow.includes(method)) {
    throw new HttpError(405, 'Method Not Allowed', { Allow: route.allow.join(', ') });
  }

  if (url.pathname === '/health') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (route.id === undefined) {
    if (method === 'GET') {
      sendJson(res, 200, await store.list());
      return;
    }
    const data = await readJsonBody(req);
    sendJson(res, 201, await store.create(data));
    return;
  }

  const id = route.id;
  if (method === 'GET') {
    const note = await store.get(id);
    if (note == null) throw new HttpError(404, 'Note not found');
    sendJson(res, 200, note);
    return;
  }

  if (method === 'PATCH') {
    const { id: _ignored, ...patch } = await readJsonBody(req);
    const note = await store.update(id, patch);
    if (note == null) throw new HttpError(404, 'Note not found');
    sendJson(res, 200, note);
    return;
  }

  // DELETE
  const removed = await store.remove(id);
  if (!removed) throw new HttpError(404, 'Note not found');
  send204(res);
}

/**
 * Creates the notes API server. Does not listen on any port.
 *
 * @param {NotesStore} store
 * @returns {http.Server}
 */
export function createServer(store) {
  return http.createServer((req, res) => {
    handle(store, req, res).catch((err) => {
      const isHttp = err instanceof HttpError;
      const status = isHttp ? err.status : 500;
      const message = isHttp ? err.message : 'Internal Server Error';
      const headers = isHttp ? err.headers : {};

      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (status === 413) {
        // Stop buffering, but keep draining what the client is still
        // sending so the 413 reaches it instead of a connection reset.
        // `Connection: close` ends the socket once the response is written.
        req.removeAllListeners('data');
        req.resume();
      }
      sendJson(res, status, { error: message }, headers);
    });
  });
}
