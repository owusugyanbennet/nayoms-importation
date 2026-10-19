const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

function requestJson(serverUrl, pathName, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: serverUrl.port,
        path: pathName,
        method: options.method || 'GET',
        headers: options.headers || {}
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode, body: body ? JSON.parse(body) : {}, headers: res.headers });
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(JSON.stringify(options.body));
    req.end();
  });
}

test('admin can update order status and products can store image data URLs', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nayoms-test-'));
  const originalDataDir = process.env.NAYOMS_DATA_DIR;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAdminPassword = process.env.NAYOMS_ADMIN_PASSWORD;
  const originalFetch = global.fetch;
  const providerEnv = Object.fromEntries([
    'MONGODB_URI',
    'MONGODB_DB_NAME',
    'NETLIFY_DB_URL',
    'WHATSAPP_PHONE_NUMBER_ID',
    'WHATSAPP_ACCESS_TOKEN',
    'WHATSAPP_RESET_TEMPLATE_NAME',
    'WHATSAPP_RESET_TEMPLATE_LANGUAGE',
    'WHATSAPP_GRAPH_API_VERSION'
  ].map((key) => [key, process.env[key]]));
  process.env.NAYOMS_DATA_DIR = tempDir;
  process.env.NODE_ENV = 'test';
  process.env.NAYOMS_ADMIN_PASSWORD = 'testpass10';
  for (const key of Object.keys(providerEnv)) delete process.env[key];

  delete require.cache[require.resolve('../server')];
  const { startServer } = require('../server');
  process.env.NODE_ENV = 'production';
  await assert.rejects(startServer(0), /MONGODB_URI or NETLIFY_DB_URL is required in production/);
  process.env.NODE_ENV = 'test';
  const server = await startServer(0);
  const address = server.address();
  const serverUrl = { port: address.port };

  try {
    assert.equal((await requestJson(serverUrl, '/api/auth/register/request-code', {
      method: 'POST',
      body: { name: 'Test', phone: '0241234568', password: 'correct horse' }
    })).statusCode, 404);

    assert.equal((await requestJson(serverUrl, '/api/orders')).statusCode, 401);
    assert.equal((await requestJson(serverUrl, '/api/products', {
      method: 'POST',
      body: { name: 'Unauthorized item' }
    })).statusCode, 401);
    process.env.NAYOMS_ADMIN_PASSWORD = 'testpass9';
    assert.equal((await requestJson(serverUrl, '/api/admin/login', {
      method: 'POST',
      body: { password: process.env.NAYOMS_ADMIN_PASSWORD }
    })).statusCode, 503);
    process.env.NAYOMS_ADMIN_PASSWORD = 'testpass10';
    assert.equal((await requestJson(serverUrl, '/api/admin/login', {
      method: 'POST',
      body: { password: 'incorrect password' }
    })).statusCode, 401);
    const adminLoginResponse = await requestJson(serverUrl, '/api/admin/login', {
      method: 'POST',
      body: { password: process.env.NAYOMS_ADMIN_PASSWORD }
    });
    assert.equal(adminLoginResponse.statusCode, 200);
    const adminCookie = adminLoginResponse.headers['set-cookie'][0].split(';')[0];

    const { handler: netlifyApiHandler } = require('../netlify/functions/api');
    const functionLoginResponse = await netlifyApiHandler({
      httpMethod: 'POST',
      path: '/.netlify/functions/api/api/admin/login',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: process.env.NAYOMS_ADMIN_PASSWORD })
    });
    assert.equal(functionLoginResponse.statusCode, 200);
    const functionCookie = functionLoginResponse.multiValueHeaders['set-cookie'][0].split(';')[0];
    const functionSessionResponse = await netlifyApiHandler({
      httpMethod: 'GET',
      path: '/.netlify/functions/api/api/admin/me',
      headers: { cookie: functionCookie }
    });
    assert.equal(functionSessionResponse.statusCode, 200);

    const registrationResponse = await requestJson(serverUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        name: 'Ada',
        phone: '0241234567',
        address: 'Accra',
        password: 'correct horse'
      }
    });
    assert.equal(registrationResponse.statusCode, 201);
    assert.equal(registrationResponse.body.user.phone, '+233241234567');
    assert.equal(registrationResponse.body.user.passwordHash, undefined);
    const sessionCookie = registrationResponse.headers['set-cookie'][0].split(';')[0];

    const orderResponse = await requestJson(serverUrl, '/api/orders', {
      method: 'POST',
      headers: { Cookie: sessionCookie },
      body: {
        order_ref: 'ORD-TEST',
        total_amount: 100,
        status: 'Pending',
        items: [{ product_name: 'Test item', quantity: 1 }]
      }
    });
    assert.equal(orderResponse.statusCode, 201);
    assert.equal(orderResponse.body.customer_name, 'Ada');

    const privateOrdersResponse = await requestJson(serverUrl, '/api/my/orders', {
      headers: { Cookie: sessionCookie }
    });
    assert.equal(privateOrdersResponse.statusCode, 200);
    assert.equal(privateOrdersResponse.body.length, 1);
    assert.equal((await requestJson(serverUrl, '/api/my/orders')).statusCode, 401);

    const updatedOrderResponse = await requestJson(serverUrl, `/api/orders/${orderResponse.body.id}`, {
      method: 'PUT',
      headers: { Cookie: adminCookie },
      body: { status: 'Processing' }
    });
    assert.equal(updatedOrderResponse.statusCode, 200);
    assert.equal(updatedOrderResponse.body.status, 'Processing');

    const resetRequestResponse = await requestJson(serverUrl, '/api/auth/password/reset-request', {
      method: 'POST',
      body: { name: 'Ada', phone: '+233241234567', reason: 'I forgot my password.' }
    });
    assert.equal(resetRequestResponse.statusCode, 200);
    assert.equal(resetRequestResponse.body.developmentCode, undefined);
    assert.equal((await requestJson(serverUrl, '/api/admin/password-reset-requests')).statusCode, 401);
    const resetRequestsResponse = await requestJson(serverUrl, '/api/admin/password-reset-requests', {
      headers: { Cookie: adminCookie }
    });
    assert.equal(resetRequestsResponse.statusCode, 200);
    assert.equal(resetRequestsResponse.body.length, 1);
    assert.equal(resetRequestsResponse.body[0].phone, '+233241234567');
    assert.equal(resetRequestsResponse.body[0].status, 'pending');
    assert.equal(resetRequestsResponse.body[0].codeHash, undefined);
    const unconfiguredWhatsAppResponse = await requestJson(serverUrl, `/api/admin/password-reset-requests/${resetRequestsResponse.body[0].id}`, {
      method: 'POST',
      headers: { Cookie: adminCookie }
    });
    assert.equal(unconfiguredWhatsAppResponse.statusCode, 503);
    assert.equal((await requestJson(serverUrl, '/api/admin/password-reset-requests', {
      headers: { Cookie: adminCookie }
    })).body[0].status, 'pending');

    process.env.WHATSAPP_PHONE_NUMBER_ID = 'test-phone-number-id';
    process.env.WHATSAPP_ACCESS_TOKEN = 'test-whatsapp-token';
    let whatsappRequest;
    global.fetch = async (url, options) => {
      whatsappRequest = { url, options };
      return new Response(JSON.stringify({ messages: [{ id: 'test-message-id' }] }), { status: 200 });
    };
    const approveResetResponse = await requestJson(serverUrl, `/api/admin/password-reset-requests/${resetRequestsResponse.body[0].id}`, {
      method: 'POST',
      headers: { Cookie: adminCookie }
    });
    assert.equal(approveResetResponse.statusCode, 200);
    assert.equal(whatsappRequest.url, 'https://graph.facebook.com/v23.0/test-phone-number-id/messages');
    assert.equal(whatsappRequest.options.headers.Authorization, 'Bearer test-whatsapp-token');
    const whatsappPayload = JSON.parse(whatsappRequest.options.body);
    assert.equal(whatsappPayload.messaging_product, 'whatsapp');
    assert.equal(whatsappPayload.to, '233241234567');
    const resetCode = whatsappPayload.template.components[0].parameters[0].text;
    assert.match(resetCode, /^\d{6}$/);

    const passwordResetResponse = await requestJson(serverUrl, '/api/auth/password/reset', {
      method: 'POST',
      body: {
        phone: '+233241234567',
        code: resetCode === '000000' ? '000001' : '000000',
        password: 'new safe password'
      }
    });
    assert.equal(passwordResetResponse.statusCode, 400);
    const successfulPasswordResetResponse = await requestJson(serverUrl, '/api/auth/password/reset', {
      method: 'POST',
      body: {
        phone: '+233241234567',
        code: resetCode,
        password: 'new safe password'
      }
    });
    assert.equal(successfulPasswordResetResponse.statusCode, 200);
    assert.equal((await requestJson(serverUrl, '/api/auth/password/reset', {
      method: 'POST',
      body: { phone: '+233241234567', code: resetCode, password: 'another safe password' }
    })).statusCode, 400);
    assert.equal((await requestJson(serverUrl, '/api/auth/login', {
      method: 'POST',
      body: { phone: '0241234567', password: 'correct horse' }
    })).statusCode, 401);
    assert.equal((await requestJson(serverUrl, '/api/auth/login', {
      method: 'POST',
      body: { phone: '0241234567', password: 'new safe password' }
    })).statusCode, 200);

    const productResponse = await requestJson(serverUrl, '/api/products', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: {
        name: 'Premium Bag',
        category: 'Fashion',
        price: 120,
        status: 'Available',
        description: 'A test item',
        image: 'data:image/png;base64,AAAA',
        images: ['https://img/one.jpg', 'https://img/two.jpg']
      }
    });
    assert.equal(productResponse.statusCode, 201);
    assert.deepEqual(productResponse.body.images, ['https://img/one.jpg', 'https://img/two.jpg', 'data:image/png;base64,AAAA']);
    assert.equal(productResponse.body.image, 'https://img/one.jpg');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.NAYOMS_DATA_DIR;
    else process.env.NAYOMS_DATA_DIR = originalDataDir;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalAdminPassword === undefined) delete process.env.NAYOMS_ADMIN_PASSWORD;
    else process.env.NAYOMS_ADMIN_PASSWORD = originalAdminPassword;
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(providerEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
