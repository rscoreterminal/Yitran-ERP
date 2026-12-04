const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MIME_TYPES = new Map([
  ['pdf', 'application/pdf'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
]);

function sniffDocument(buffer) {
  if (buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'application/pdf';
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  return null;
}

function validateDocument(buffer) {
  if (!Buffer.isBuffer(buffer)) throw Object.assign(new Error('Document data must be binary.'), { statusCode: 400 });
  if (buffer.length === 0) throw Object.assign(new Error('The document is empty.'), { statusCode: 400 });
  if (buffer.length > MAX_DOCUMENT_BYTES) throw Object.assign(new Error('Documents must be 2 MB or smaller.'), { statusCode: 413 });
  const mime = sniffDocument(buffer);
  if (!mime) throw Object.assign(new Error('Only PDF, JPEG, and PNG documents are allowed.'), { statusCode: 415 });
  if (mime === 'application/pdf') {
    const pdf = buffer.toString('latin1');
    if (/\/(?:JavaScript|JS|Launch|OpenAction)\b/i.test(pdf)) {
      throw Object.assign(new Error('PDF contains an unsupported active-content feature.'), { statusCode: 400 });
    }
  }
  return mime;
}

function createDocumentStore({ pool, directory }) {
  async function saveDocument({ ownerId, kind, buffer }) {
    const mime = validateDocument(buffer);
    const id = crypto.randomUUID();
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const document = { id, ownerId, kind, mime, size: buffer.length, sha256, data: buffer, createdAt: new Date().toISOString() };

    if (pool) {
      await pool.query(
        `INSERT INTO documents (id, owner_id, kind, mime, size, sha256, data, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, ownerId, kind, mime, buffer.length, sha256, buffer, document.createdAt],
      );
    } else {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(directory, `${id}.json`), JSON.stringify({
        ...document,
        data: buffer.toString('base64'),
      }), { mode: 0o600, flag: 'wx' });
    }
    return id;
  }

  async function readDocument(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
    let row;
    if (pool) {
      const result = await pool.query('SELECT id, owner_id, kind, mime, size, sha256, data, created_at FROM documents WHERE id = $1', [id]);
      row = result.rows[0];
      if (row) row = {
        ...row,
        ownerId: row.owner_id,
        createdAt: row.created_at,
        data: Buffer.from(row.data),
      };
    } else {
      try {
        row = JSON.parse(await fs.readFile(path.join(directory, `${id}.json`), 'utf8'));
        row.data = Buffer.from(row.data, 'base64');
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    }
    if (!row) return null;
    const buffer = row.data;
    const digest = crypto.createHash('sha256').update(buffer).digest('hex');
    if (digest !== row.sha256) {
      throw Object.assign(new Error('Document integrity check failed.'), { code: 'DOCUMENT_INTEGRITY_ERROR' });
    }
    return { ...row, buffer, mime: sniffDocument(buffer) };
  }

  async function deleteDocument(id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return;
    if (pool) {
      await pool.query('DELETE FROM documents WHERE id = $1', [id]);
      return;
    }
    try {
      await fs.unlink(path.join(directory, `${id}.json`));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  return { saveDocument, readDocument, deleteDocument };
}

let configuredStore;

function configureDocumentStore(options) {
  configuredStore = options && typeof options.saveDocument === 'function'
    ? options
    : createDocumentStore(options);
  return configuredStore;
}

function defaultStore() {
  if (!configuredStore) configuredStore = createDocumentStore({
    directory: path.join(__dirname, 'data', 'documents'),
  });
  return configuredStore;
}

module.exports = {
  createDocumentStore,
  configureDocumentStore,
  saveDocument: (options) => defaultStore().saveDocument(options),
  readDocument: (id) => defaultStore().readDocument(id),
  deleteDocument: (id) => defaultStore().deleteDocument(id),
  MAX_DOCUMENT_BYTES,
  MIME_TYPES,
  sniffDocument,
  validateDocument,
};
