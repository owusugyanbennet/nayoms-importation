const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const { Pool } = require('pg');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.NAYOMS_DATA_DIR ? path.resolve(process.env.NAYOMS_DATA_DIR) : path.join(__dirname, 'data');
const PRODUCTS_FILE = path.join(DATA_DIR, 'products.json');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const HTML_FILE = path.join(__dirname, 'nayoms-importation.html');
const COLLECTION_FILES = {
  products: PRODUCTS_FILE,
  orders: ORDERS_FILE,
  users: USERS_FILE,
  password_reset_requests: path.join(DATA_DIR, 'password_reset_requests.json')
};
const RESET_CODE_LIFETIME_MS = 10 * 60 * 1000;
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const sessions = new Map();
const resetCodes = new Map();
let mongoClient;
let mongoDatabase;
let postgresPool;

function readJson(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(content);
}

function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function ensureDataFiles() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const filePath of Object.values(COLLECTION_FILES)) {
    if (!fs.existsSync(filePath)) writeJson(filePath, []);
  }
}

async function connectDatabase() {
  const mongoUri = process.env.MONGODB_URI;
  const postgresUrl = process.env.NETLIFY_DB_URL;
  if (!mongoUri && !postgresUrl) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('MONGODB_URI or NETLIFY_DB_URL is required in production.');
    }
    ensureDataFiles();
    return;
  }

  if (mongoUri) {
    mongoClient = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 10000 });
    try {
      await mongoClient.connect();
      mongoDatabase = mongoClient.db(process.env.MONGODB_DB_NAME || 'nayoms_importation');
      await Promise.all([
        mongoDatabase.collection('users').createIndex({ phone: 1 }, { unique: true }),
        mongoDatabase.collection('products').createIndex({ id: 1 }, { unique: true }),
        mongoDatabase.collection('orders').createIndex({ id: 1 }, { unique: true }),
        mongoDatabase.collection('password_reset_requests').createIndex({ id: 1 }, { unique: true }),
        mongoDatabase.collection('password_reset_codes').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
        mongoDatabase.collection('sessions').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
      ]);

      const migrations = mongoDatabase.collection('migrations');
      for (const [collectionName, filePath] of Object.entries(COLLECTION_FILES)) {
        const migrationId = `json-import-${collectionName}-v1`;
        if (await migrations.findOne({ _id: migrationId })) continue;
        if (fs.existsSync(filePath)) {
          const documents = readJson(filePath);
          if (documents.length && await mongoDatabase.collection(collectionName).countDocuments() === 0) {
            await mongoDatabase.collection(collectionName).insertMany(documents);
          }
        }
        await migrations.insertOne({ _id: migrationId, completedAt: new Date() });
      }
    } catch (error) {
      await mongoClient.close();
      mongoClient = undefined;
      mongoDatabase = undefined;
      throw error;
    }
    return;
  }

  postgresPool = new Pool({ connectionString: postgresUrl, max: 2 });
  try {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS nayoms_documents (
        collection text NOT NULL,
        document_key text NOT NULL,
        document jsonb NOT NULL,
        PRIMARY KEY (collection, document_key)
      )
    `);
    await postgresPool.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS nayoms_users_phone_unique
      ON nayoms_documents ((document->>'phone'))
      WHERE collection = 'users'
    `);
    await postgresPool.query(`
      CREATE INDEX IF NOT EXISTS nayoms_documents_collection_created_idx
      ON nayoms_documents (collection, (document->>'createdAt') DESC)
    `);

    for (const [collectionName, filePath] of Object.entries(COLLECTION_FILES)) {
      const migrationId = `json-import-${collectionName}-v1`;
      if (await findDocument('migrations', { _id: migrationId })) continue;
      if (fs.existsSync(filePath)) {
        const documents = readJson(filePath);
        const { rows } = await postgresPool.query(
          'SELECT count(*)::int AS count FROM nayoms_documents WHERE collection = $1',
          [collectionName]
        );
        if (documents.length && rows[0].count === 0) {
          for (const document of documents) await insertDocument(collectionName, document);
        }
      }
      await postgresPool.query(
        `INSERT INTO nayoms_documents (collection, document_key, document)
         VALUES ('migrations', $1, $2::jsonb) ON CONFLICT DO NOTHING`,
        [migrationId, JSON.stringify({ _id: migrationId, completedAt: new Date() })]
      );
    }
  } catch (error) {
    await postgresPool.end();
    postgresPool = undefined;
    throw error;
  }
}

async function findDocuments(collectionName, query = {}) {
  if (!mongoDatabase) {
    if (postgresPool) {
      const { rows } = await postgresPool.query(
        `SELECT document FROM nayoms_documents
         WHERE collection = $1 AND document @> $2::jsonb
         ORDER BY document->>'createdAt' DESC NULLS LAST`,
        [collectionName, JSON.stringify(query)]
      );
      return rows.map((row) => row.document);
    }
    return readJson(COLLECTION_FILES[collectionName]).filter((document) =>
      Object.entries(query).every(([key, value]) => document[key] === value));
  }
  return mongoDatabase.collection(collectionName)
    .find(query, { projection: { _id: 0 } })
    .sort({ createdAt: -1 })
    .toArray();
}

async function findDocument(collectionName, query) {
  if (!mongoDatabase) {
    if (postgresPool) return (await findDocuments(collectionName, query))[0] || null;
    return (await findDocuments(collectionName, query))[0] || null;
  }
  return mongoDatabase.collection(collectionName).findOne(query, { projection: { _id: 0 } });
}

async function insertDocument(collectionName, document) {
  if (!mongoDatabase) {
    if (postgresPool) {
      const documentKey = document._id || document.id;
      if (!documentKey) throw new Error(`Document in ${collectionName} must have an id.`);
      await postgresPool.query(
        'INSERT INTO nayoms_documents (collection, document_key, document) VALUES ($1, $2, $3::jsonb)',
        [collectionName, String(documentKey), JSON.stringify(document)]
      );
      return document;
    }
    const documents = readJson(COLLECTION_FILES[collectionName]);
    documents.unshift(document);
    writeJson(COLLECTION_FILES[collectionName], documents);
    return document;
  }
  await mongoDatabase.collection(collectionName).insertOne(document);
  return document;
}

async function updateDocument(collectionName, query, updates) {
  if (!mongoDatabase) {
    if (postgresPool) {
      const { rows } = await postgresPool.query(
        `UPDATE nayoms_documents SET document = document || $3::jsonb
         WHERE collection = $1 AND document @> $2::jsonb RETURNING document`,
        [collectionName, JSON.stringify(query), JSON.stringify(updates)]
      );
      return rows[0]?.document || null;
    }
    const filePath = COLLECTION_FILES[collectionName];
    const documents = readJson(filePath);
    const index = documents.findIndex((document) =>
      Object.entries(query).every(([key, value]) => document[key] === value));
    if (index === -1) return null;
    documents[index] = { ...documents[index], ...updates };
    writeJson(filePath, documents);
    return documents[index];
  }
  await mongoDatabase.collection(collectionName).updateOne(query, { $set: updates });
  return findDocument(collectionName, query);
}

async function deleteDocument(collectionName, query) {
  if (!mongoDatabase) {
    if (postgresPool) {
      const result = await postgresPool.query(
        'DELETE FROM nayoms_documents WHERE collection = $1 AND document @> $2::jsonb',
        [collectionName, JSON.stringify(query)]
      );
      return result.rowCount > 0;
    }
    const filePath = COLLECTION_FILES[collectionName];
    const documents = readJson(filePath);
    const remaining = documents.filter((document) =>
      !Object.entries(query).every(([key, value]) => document[key] === value));
    writeJson(filePath, remaining);
    return documents.length !== remaining.length;
  }
  const result = await mongoDatabase.collection(collectionName).deleteOne(query);
  return result.deletedCount > 0;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(payload));
}

function getDiscountPercent(status) {
  return status === 'Available' || status === 'Out of Stock' ? 20 : 0;
}

function sendText(res, statusCode, payload, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, { 'Content-Type': contentType });
  res.end(payload);
}

function isValidImageEntry(entry) {
  const normalized = String(entry || '').trim();
  return Boolean(normalized && (normalized.startsWith('data:image/') || normalized.startsWith('http://') || normalized.startsWith('https://')));
}

function normalizeImages(payload, existingProduct = {}) {
  const entries = [];
  if (Array.isArray(payload.images)) {
    entries.push(...payload.images);
  } else if (payload.images) {
    entries.push(payload.images);
  }
  if (payload.image) entries.push(payload.image);
  if (payload.imageUrl) entries.push(payload.imageUrl);
  if (Array.isArray(existingProduct?.images)) entries.push(...existingProduct.images);
  if (existingProduct?.image) entries.push(existingProduct.image);

  return [...new Set(entries
    .map((entry) => String(entry).trim())
    .filter(isValidImageEntry))];
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
      if (body.length > 1024 * 1024) {
        reject(new Error('Request body is too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function normalizePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('233') && digits.length === 12) return `+${digits}`;
  if (digits.startsWith('0') && digits.length === 10) return `+233${digits.slice(1)}`;
  if (digits.length === 9) return `+233${digits}`;
  return '';
}

function isValidGhanaPhone(phone) {
  return /^\+233[2-9]\d{8}$/.test(phone);
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const digest = crypto.pbkdf2Sync(password, salt, 210000, 64, 'sha512').toString('hex');
  return { salt, digest };
}

function passwordsMatch(password, user) {
  const digest = crypto.pbkdf2Sync(password, user.passwordSalt, 210000, 64, 'sha512');
  const expected = Buffer.from(user.passwordHash, 'hex');
  return expected.length === digest.length && crypto.timingSafeEqual(expected, digest);
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    phone: user.phone,
    address: user.address || '',
    createdAt: user.createdAt
  };
}

async function getSessionUser(req) {
  const session = await getSession(req);
  if (!session || session.role !== 'customer') return null;
  return findDocument('users', { id: session.userId });
}

async function getSession(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)nayoms_session=([a-f0-9]+)/);
  if (!match) return null;
  const token = match[1];
  const session = mongoDatabase
    ? await mongoDatabase.collection('sessions').findOne({ _id: token })
    : postgresPool
      ? await findDocument('sessions', { _id: token })
      : sessions.get(token);
  if (!session || new Date(session.expiresAt).getTime() <= Date.now()) {
    if (mongoDatabase) await mongoDatabase.collection('sessions').deleteOne({ _id: token });
    else if (postgresPool) await deleteDocument('sessions', { _id: token });
    else sessions.delete(token);
    return null;
  }
  return session;
}

async function isAdmin(req) {
  return (await getSession(req))?.role === 'admin';
}

function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `nayoms_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}${secure}`);
}

function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `nayoms_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

async function createSession(user, res) {
  const token = crypto.randomBytes(32).toString('hex');
  const session = { userId: user.id, role: 'customer', expiresAt: new Date(Date.now() + SESSION_LIFETIME_MS) };
  if (mongoDatabase) await mongoDatabase.collection('sessions').insertOne({ _id: token, ...session });
  else if (postgresPool) await insertDocument('sessions', { _id: token, ...session });
  else sessions.set(token, session);
  setSessionCookie(res, token);
}

async function createAdminSession(res) {
  const token = crypto.randomBytes(32).toString('hex');
  const session = { role: 'admin', expiresAt: new Date(Date.now() + SESSION_LIFETIME_MS) };
  if (mongoDatabase) await mongoDatabase.collection('sessions').insertOne({ _id: token, ...session });
  else if (postgresPool) await insertDocument('sessions', { _id: token, ...session });
  else sessions.set(token, session);
  setSessionCookie(res, token);
}

async function sendWhatsAppResetCode(phone, code) {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const templateName = process.env.WHATSAPP_RESET_TEMPLATE_NAME || 'nayoms_password_reset';
  const language = process.env.WHATSAPP_RESET_TEMPLATE_LANGUAGE || 'en';
  const graphVersion = process.env.WHATSAPP_GRAPH_API_VERSION || 'v23.0';
  if (!phoneNumberId || !accessToken) {
    throw new Error('WhatsApp delivery is not configured. Set WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_ACCESS_TOKEN.');
  }

  const response = await fetch(`https://graph.facebook.com/${graphVersion}/${encodeURIComponent(phoneNumberId)}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: phone.replace(/^\+/, ''),
      type: 'template',
      template: {
        name: templateName,
        language: { code: language },
        components: [{
          type: 'body',
          parameters: [{ type: 'text', text: code }]
        }]
      }
    })
  });
  if (!response.ok) {
    const errorBody = await response.text();
    console.error('WhatsApp reset-code delivery failed:', response.status, errorBody);
    throw new Error('WhatsApp could not deliver the reset code. Check the WhatsApp Business API configuration and approved template.');
  }
}

function hashResetCode(code, salt) {
  return crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
}

async function saveResetCode(phone, code) {
  const salt = crypto.randomBytes(16).toString('hex');
  const challenge = {
    phone,
    salt,
    codeHash: hashResetCode(code, salt),
    attempts: 0,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + RESET_CODE_LIFETIME_MS)
  };
  if (mongoDatabase) {
    await mongoDatabase.collection('password_reset_codes').replaceOne(
      { _id: phone },
      { _id: phone, ...challenge },
      { upsert: true }
    );
  } else if (postgresPool) {
    await postgresPool.query(
      `INSERT INTO nayoms_documents (collection, document_key, document)
       VALUES ('password_reset_codes', $1, $2::jsonb)
       ON CONFLICT (collection, document_key) DO UPDATE SET document = EXCLUDED.document`,
      [phone, JSON.stringify({ _id: phone, ...challenge })]
    );
  } else {
    resetCodes.set(phone, challenge);
  }
}

async function deleteResetCode(phone) {
  if (mongoDatabase) await mongoDatabase.collection('password_reset_codes').deleteOne({ _id: phone });
  else if (postgresPool) await deleteDocument('password_reset_codes', { _id: phone });
  else resetCodes.delete(phone);
}

async function consumeResetCode(phone, code) {
  const now = new Date();
  const challenge = mongoDatabase
    ? await mongoDatabase.collection('password_reset_codes').findOne({ _id: phone, expiresAt: { $gt: now } })
    : postgresPool
      ? await findDocument('password_reset_codes', { _id: phone })
      : resetCodes.get(phone);
  if (!challenge || new Date(challenge.expiresAt).getTime() <= now.getTime()) return false;

  const submitted = Buffer.from(hashResetCode(code, challenge.salt), 'hex');
  const expected = Buffer.from(challenge.codeHash, 'hex');
  if (submitted.length !== expected.length || !crypto.timingSafeEqual(submitted, expected)) {
    if (mongoDatabase) {
      await mongoDatabase.collection('password_reset_codes').updateOne(
        { _id: phone, expiresAt: { $gt: now }, attempts: { $lt: 5 } },
        { $inc: { attempts: 1 } }
      );
      await mongoDatabase.collection('password_reset_codes').deleteOne({ _id: phone, attempts: { $gte: 5 } });
    } else if (postgresPool) {
      await postgresPool.query(
        `UPDATE nayoms_documents
         SET document = jsonb_set(document, '{attempts}', to_jsonb(COALESCE((document->>'attempts')::int, 0) + 1))
         WHERE collection = 'password_reset_codes' AND document_key = $1
           AND (document->>'expiresAt')::timestamptz > $2
           AND COALESCE((document->>'attempts')::int, 0) < 5`,
        [phone, now]
      );
      await postgresPool.query(
        `DELETE FROM nayoms_documents
         WHERE collection = 'password_reset_codes' AND document_key = $1
           AND COALESCE((document->>'attempts')::int, 0) >= 5`,
        [phone]
      );
    } else {
      challenge.attempts += 1;
      if (challenge.attempts >= 5) resetCodes.delete(phone);
    }
    return false;
  }

  if (mongoDatabase) {
    const result = await mongoDatabase.collection('password_reset_codes').deleteOne({
      _id: phone,
      codeHash: challenge.codeHash,
      expiresAt: { $gt: now },
      attempts: { $lt: 5 }
    });
    return result.deletedCount === 1;
  }
  if (postgresPool) {
    const result = await postgresPool.query(
      `DELETE FROM nayoms_documents
       WHERE collection = 'password_reset_codes' AND document_key = $1
         AND document->>'codeHash' = $2
         AND (document->>'expiresAt')::timestamptz > $3
         AND COALESCE((document->>'attempts')::int, 0) < 5`,
      [phone, challenge.codeHash, now]
    );
    return result.rowCount === 1;
  }
  resetCodes.delete(phone);
  return true;
}

function publicResetRequest(request) {
  return {
    id: request.id,
    name: request.name,
    phone: request.phone,
    reason: request.reason,
    status: request.status,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt
  };
}

async function startServer(port, options = {}) {
  await connectDatabase();
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      console.error('Request failed:', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'The server could not complete the request.' });
      else res.destroy();
    });
  });
  server.once('close', () => {
    if (mongoClient) {
      const client = mongoClient;
      mongoClient = undefined;
      mongoDatabase = undefined;
      client.close().catch((error) => console.error('Failed to close MongoDB connection:', error));
    }
  });

  async function handleRequest(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, { status: 'ok', message: 'NAYOMS API is running' });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/register') {
      try {
        const payload = await parseBody(req);
        const name = String(payload.name || '').trim();
        const phone = normalizePhone(payload.phone);
        const address = String(payload.address || '').trim();
        const password = String(payload.password || '');
        if (!name || name.length > 100 || !isValidGhanaPhone(phone)) {
          return sendJson(res, 400, { error: 'Enter your name and a valid Ghana phone number.' });
        }
        if (password.length < 8 || password.length > 128) {
          return sendJson(res, 400, { error: 'Password must be between 8 and 128 characters.' });
        }
        if (await findDocument('users', { phone })) {
          return sendJson(res, 409, { error: 'An account already exists for this phone number. Sign in or reset your password.' });
        }
        const passwordCredentials = hashPassword(password);
        const user = {
          id: `user-${crypto.randomUUID()}`,
          name,
          address,
          phone,
          passwordSalt: passwordCredentials.salt,
          passwordHash: passwordCredentials.digest,
          createdAt: new Date().toISOString()
        };
        await insertDocument('users', user);
        await createSession(user, res);
        return sendJson(res, 201, { user: publicUser(user) });
      } catch (error) {
        if (error.code === 11000 || error.code === '23505') {
          return sendJson(res, 409, { error: 'An account already exists for this phone number.' });
        }
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      try {
        const payload = await parseBody(req);
        const phone = normalizePhone(payload.phone);
        const password = String(payload.password || '');
        if (!isValidGhanaPhone(phone) || !password || password.length > 128) {
          return sendJson(res, 400, { error: 'Enter your phone number and password.' });
        }
        const user = await findDocument('users', { phone });
        if (!user || !passwordsMatch(password, user)) {
          return sendJson(res, 401, { error: 'The phone number or password is incorrect.' });
        }
        await createSession(user, res);
        return sendJson(res, 200, { user: publicUser(user) });
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/password/reset-request') {
      try {
        const payload = await parseBody(req);
        const name = String(payload.name || '').trim();
        const phone = normalizePhone(payload.phone);
        const reason = String(payload.reason || '').trim();
        if (!name || name.length > 100 || !isValidGhanaPhone(phone) || reason.length > 500) {
          return sendJson(res, 400, { error: 'Enter your name, a valid Ghana phone number, and a reason under 500 characters.' });
        }
        const user = await findDocument('users', { phone });
        if (user) {
          const duplicate = (await findDocuments('password_reset_requests', { phone }))
            .find((request) => request.status === 'pending'
              || request.status === 'sending'
              || (request.status === 'code_sent'
                && Date.now() - new Date(request.updatedAt).getTime() < RESET_CODE_LIFETIME_MS));
          if (!duplicate) {
            await insertDocument('password_reset_requests', {
              id: `reset-${crypto.randomUUID()}`,
              userId: user.id,
              name,
              phone,
              reason,
              status: 'pending',
              createdAt: new Date().toISOString()
            });
          }
        }
        return sendJson(res, 200, { message: 'If an account matches those details, your password reset request has been sent to the admin for review.' });
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/password/reset') {
      try {
        const payload = await parseBody(req);
        const phone = normalizePhone(payload.phone);
        const code = String(payload.code || '');
        const password = String(payload.password || '');
        if (!isValidGhanaPhone(phone) || !/^\d{6}$/.test(code) || password.length < 8 || password.length > 128) {
          return sendJson(res, 400, { error: 'Enter a valid phone number, 6-digit code, and password of at least 8 characters.' });
        }
        const user = await findDocument('users', { phone });
        if (!user || !await consumeResetCode(phone, code)) {
          return sendJson(res, 400, { error: 'The reset code is invalid or expired. Ask the admin to send a new code.' });
        }
        const credentials = hashPassword(password);
        await updateDocument('users', { phone }, { passwordSalt: credentials.salt, passwordHash: credentials.digest });
        const requests = await findDocuments('password_reset_requests', { phone });
        const latestRequest = requests.find((request) => request.status === 'code_sent');
        if (latestRequest) {
          await updateDocument('password_reset_requests', { id: latestRequest.id }, {
            status: 'completed',
            completedAt: new Date().toISOString()
          });
        }
        return sendJson(res, 200, { message: 'Password changed. You can now sign in.' });
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/password-reset-requests') {
      if (!await isAdmin(req)) return sendJson(res, 401, { error: 'Admin sign-in required.' });
      const requests = await findDocuments('password_reset_requests');
      return sendJson(res, 200, requests.map(publicResetRequest));
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/admin/password-reset-requests/')) {
      if (!await isAdmin(req)) return sendJson(res, 401, { error: 'Admin sign-in required.' });
      const requestId = url.pathname.split('/').pop();
      let resetRequest;
      if (mongoDatabase) {
        const claim = await mongoDatabase.collection('password_reset_requests').updateOne(
          { id: requestId, status: 'pending' },
          { $set: { status: 'sending', updatedAt: new Date().toISOString() } }
        );
        if (claim.matchedCount) resetRequest = await findDocument('password_reset_requests', { id: requestId });
      } else if (postgresPool) {
        const claim = await postgresPool.query(
          `UPDATE nayoms_documents
           SET document = document || $2::jsonb
           WHERE collection = 'password_reset_requests' AND document @> $1::jsonb
             AND document->>'status' = 'pending'
           RETURNING document`,
          [JSON.stringify({ id: requestId }), JSON.stringify({ status: 'sending', updatedAt: new Date().toISOString() })]
        );
        resetRequest = claim.rows[0]?.document || null;
      } else {
        resetRequest = await findDocument('password_reset_requests', { id: requestId });
        if (resetRequest?.status === 'pending') {
          resetRequest = await updateDocument('password_reset_requests', { id: requestId }, {
            status: 'sending',
            updatedAt: new Date().toISOString()
          });
        }
      }
      if (!resetRequest || resetRequest.status !== 'sending') {
        return sendJson(res, 404, { error: 'Pending password reset request not found.' });
      }
      const user = await findDocument('users', { id: resetRequest.userId, phone: resetRequest.phone });
      if (!user) {
        await updateDocument('password_reset_requests', { id: requestId }, {
          status: 'rejected',
          updatedAt: new Date().toISOString()
        });
        return sendJson(res, 404, { error: 'The customer account for this request no longer exists.' });
      }
      const resetCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      try {
        await saveResetCode(user.phone, resetCode);
        await sendWhatsAppResetCode(user.phone, resetCode);
        await updateDocument('password_reset_requests', { id: requestId }, {
          status: 'code_sent',
          updatedAt: new Date().toISOString()
        });
        return sendJson(res, 200, { message: 'A one-time password reset code was sent to the customer on WhatsApp.' });
      } catch (error) {
        await deleteResetCode(user.phone);
        await updateDocument('password_reset_requests', { id: requestId }, {
          status: 'pending',
          updatedAt: new Date().toISOString()
        });
        console.error('Could not send customer password reset code:', error);
        return sendJson(res, 503, { error: error.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      const user = await getSessionUser(req);
      if (!user) return sendJson(res, 401, { error: 'You are not signed in.' });
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      const cookie = req.headers.cookie || '';
      const match = cookie.match(/(?:^|;\s*)nayoms_session=([a-f0-9]+)/);
      if (match) {
        if (mongoDatabase) await mongoDatabase.collection('sessions').deleteOne({ _id: match[1] });
        else if (postgresPool) await deleteDocument('sessions', { _id: match[1] });
        else sessions.delete(match[1]);
      }
      clearSessionCookie(res);
      return sendJson(res, 200, { success: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/admin/login') {
      try {
        const configuredPassword = process.env.NAYOMS_ADMIN_PASSWORD || '';
        if (configuredPassword.length < 10) {
          return sendJson(res, 503, { error: 'Admin access is not configured. Set NAYOMS_ADMIN_PASSWORD to a value of at least 10 characters.' });
        }
        const payload = await parseBody(req);
        const submittedPassword = String(payload.password || '');
        const submitted = Buffer.from(submittedPassword);
        const expected = Buffer.from(configuredPassword);
        const matches = submitted.length === expected.length && crypto.timingSafeEqual(submitted, expected);
        if (!matches) return sendJson(res, 401, { error: 'Incorrect admin password.' });
        await createAdminSession(res);
        return sendJson(res, 200, { success: true });
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/admin/me') {
      if (!await isAdmin(req)) return sendJson(res, 401, { error: 'Admin sign-in required.' });
      return sendJson(res, 200, { authenticated: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/my/orders') {
      const user = await getSessionUser(req);
      if (!user) return sendJson(res, 401, { error: 'Please sign in to view your orders.' });
      const orders = await findDocuments('orders', { user_id: user.id });
      return sendJson(res, 200, orders);
    }

    if (req.method === 'GET' && url.pathname === '/api/products') {
      const products = await findDocuments('products');
      return sendJson(res, 200, products);
    }

    if (req.method === 'POST' && url.pathname === '/api/products') {
      if (!await isAdmin(req)) return sendJson(res, 401, { error: 'Admin sign-in required.' });
      try {
        const payload = await parseBody(req);
        const status = payload.status || 'Available';
        const discountPercent = Number(payload.discountPercent ?? getDiscountPercent(status));
        const images = normalizeImages(payload);
        const product = {
          id: `prod-${crypto.randomUUID()}`,
          name: payload.name || 'Unnamed Product',
          category: payload.category || 'Other',
          price: Number(payload.price || 0),
          status,
          discountPercent,
          description: payload.description || 'Imported product',
          emoji: payload.emoji || '📦',
          badge: payload.badge || '',
          image: images[0] || '',
          images,
          createdAt: new Date().toISOString()
        };
        await insertDocument('products', product);
        return sendJson(res, 201, product);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'PUT' && url.pathname.startsWith('/api/products/')) {
      if (!await isAdmin(req)) return sendJson(res, 401, { error: 'Admin sign-in required.' });
      try {
        const id = url.pathname.split('/').pop();
        const payload = await parseBody(req);
        const existingProduct = await findDocument('products', { id });
        if (!existingProduct) return sendJson(res, 404, { error: 'Product not found' });
        const status = payload.status || existingProduct.status || 'Available';
        const discountPercent = Number(payload.discountPercent ?? existingProduct.discountPercent ?? getDiscountPercent(status));
        const images = normalizeImages(payload, existingProduct);
        const product = {
          ...existingProduct,
          ...payload,
          status,
          discountPercent,
          image: images[0] || payload.image || existingProduct.image || '',
          images,
          updatedAt: new Date().toISOString()
        };
        await updateDocument('products', { id }, product);
        return sendJson(res, 200, product);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'DELETE' && url.pathname.startsWith('/api/products/')) {
      if (!await isAdmin(req)) return sendJson(res, 401, { error: 'Admin sign-in required.' });
      const id = url.pathname.split('/').pop();
      if (!await deleteDocument('products', { id })) return sendJson(res, 404, { error: 'Product not found' });
      return sendJson(res, 200, { success: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/orders') {
      if (!await isAdmin(req)) return sendJson(res, 401, { error: 'Admin sign-in required.' });
      const orders = await findDocuments('orders');
      return sendJson(res, 200, orders);
    }

    if (req.method === 'POST' && url.pathname === '/api/orders') {
      try {
        const user = await getSessionUser(req);
        if (!user) return sendJson(res, 401, { error: 'Please sign in before placing an order.' });
        const payload = await parseBody(req);
        if (!Array.isArray(payload.items) || payload.items.length === 0) {
          return sendJson(res, 400, { error: 'An order must contain at least one item.' });
        }
        const order = {
          id: `ord-${crypto.randomUUID()}`,
          ...payload,
          user_id: user.id,
          customer_name: user.name,
          customer_phone: user.phone,
          delivery_address: user.address || payload.delivery_address || 'To confirm',
          status: payload.status || 'Pending',
          createdAt: new Date().toISOString()
        };
        await insertDocument('orders', order);
        return sendJson(res, 201, order);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'PUT' && url.pathname.startsWith('/api/orders/')) {
      if (!await isAdmin(req)) return sendJson(res, 401, { error: 'Admin sign-in required.' });
      try {
        const id = url.pathname.split('/').pop();
        const payload = await parseBody(req);
        const existingOrder = await findDocument('orders', { id });
        if (!existingOrder) return sendJson(res, 404, { error: 'Order not found' });
        const order = {
          ...existingOrder,
          ...payload,
          status: payload.status || existingOrder.status || 'Pending',
          updatedAt: new Date().toISOString()
        };
        await updateDocument('orders', { id }, order);
        return sendJson(res, 200, order);
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return sendText(res, 200, fs.readFileSync(HTML_FILE, 'utf8'), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/nayoms-importation.html') {
      return sendText(res, 200, fs.readFileSync(HTML_FILE, 'utf8'), 'text/html; charset=utf-8');
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  server.handleRequest = handleRequest;
  if (options.listen === false) return server;

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      const fallbackPort = port + 1;
      console.warn(`Port ${port} is busy, trying ${fallbackPort}`);
      startServer(fallbackPort);
      return;
    }

    console.error(error);
    process.exit(1);
  });

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      console.log(`NAYOMS full-stack server running on http://${HOST}:${port}`);
      resolve(server);
    });
  });

  return ready;
}

if (require.main === module) {
  startServer(PORT).catch((error) => {
    console.error('Failed to start NAYOMS server:', error);
    process.exitCode = 1;
  });
}

module.exports = { startServer };
