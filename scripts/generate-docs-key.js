const crypto = require('node:crypto');

console.log(`DOCS_ENCRYPTION_KEY=${crypto.randomBytes(32).toString('base64')}`);
