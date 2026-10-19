const { Readable } = require('node:stream');
const { startServer } = require('../../server');

let backendPromise;

async function getBackend() {
  if (!backendPromise) {
    if (process.env.NODE_ENV !== 'test') {
      if (!process.env.MONGODB_URI && !process.env.NETLIFY_DB_URL) {
        throw new Error('Netlify Database must be provisioned or MONGODB_URI configured.');
      }
      process.env.NODE_ENV = 'production';
    }
    backendPromise = startServer(0, { listen: false });
  }
  return backendPromise;
}

function getRequestPath(event) {
  const functionPrefix = '/.netlify/functions/api';
  const eventPath = event.path || '/';
  if (eventPath.startsWith(`${functionPrefix}/api/`)) {
    return eventPath.slice(functionPrefix.length);
  }
  if (eventPath === `${functionPrefix}/api`) return '/api';
  if (eventPath.startsWith(`${functionPrefix}/`)) {
    return `/api/${eventPath.slice(functionPrefix.length + 1)}`;
  }
  return eventPath;
}

function getQueryString(event) {
  if (event.rawQuery) return event.rawQuery.replace(/^\?/, '');
  const query = event.multiValueQueryStringParameters || event.queryStringParameters || {};
  const params = new URLSearchParams();
  for (const [key, values] of Object.entries(query)) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (value !== null && value !== undefined) params.append(key, String(value));
    }
  }
  return params.toString();
}

function createRequest(event) {
  const body = event.body
    ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8')
    : Buffer.alloc(0);
  const request = Readable.from(body.length ? [body] : []);
  const headers = event.headers || {};
  request.method = event.httpMethod || 'GET';
  request.url = getRequestPath(event);
  const queryString = getQueryString(event);
  if (queryString) request.url += `?${queryString}`;
  request.headers = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])
  );
  return request;
}

function createResponse() {
  const chunks = [];
  const headers = {};
  return {
    chunks,
    headers,
    headersSent: false,
    statusCode: 200,
    writeHead(statusCode, responseHeaders = {}) {
      this.statusCode = statusCode;
      for (const [name, value] of Object.entries(responseHeaders)) {
        headers[name.toLowerCase()] = value;
      }
      this.headersSent = true;
    },
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    end(chunk = '') {
      if (chunk !== '') chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.finished = true;
    },
    destroy(error) {
      this.destroyed = true;
      this.error = error;
    }
  };
}

exports.handler = async (event) => {
  try {
    const backend = await getBackend();
    const request = createRequest(event);
    const response = createResponse();
    await backend.handleRequest(request, response);

    const responseHeaders = { ...response.headers };
    const setCookie = responseHeaders['set-cookie'];
    delete responseHeaders['set-cookie'];
    return {
      statusCode: response.statusCode,
      headers: responseHeaders,
      ...(setCookie ? {
        multiValueHeaders: { 'set-cookie': Array.isArray(setCookie) ? setCookie : [setCookie] }
      } : {}),
      body: Buffer.concat(response.chunks).toString('utf8')
    };
  } catch (error) {
    console.error('Netlify API function failed:', error);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'The server could not complete the request.' })
    };
  }
};