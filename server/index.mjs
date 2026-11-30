import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { openVoice } from './voice.mjs';
import { connect, migrate, seed } from './data.mjs';
import { embeddingProvider, ingest } from './policies.mjs';
import { textProvider } from './model.mjs';
import { createAgent, TurnError } from './agent.mjs';
import { adminAuth, adminCookie, adminSessionSeconds } from './admin-auth.mjs';

const buildDir = resolve('dist');
const appRoutes = new Set(['/', '/admin', '/admin/', '/demo', '/demo/']);
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const sessionCookie = 'loopp_session';
const getCookie = (request, name) => request.headers.cookie?.split(';').map((part) => part.trim())
  .find((part) => part.startsWith(name + '='))?.slice(name.length + 1);
function setCookie(request, response, name, value, maxAge) {
  const secure = request.socket.encrypted || new URL(request.headers.origin).protocol === 'https:';
  response.setHeader('Set-Cookie', name + '=' + value + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + maxAge +
    (secure ? '; Secure' : ''));
}
function sameOrigin(request) {
  try {
    const origin = new URL(request.headers.origin);
    return ['http:', 'https:'].includes(origin.protocol) && origin.host === request.headers.host;
  } catch {
    return false;
  }
}
function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}
async function body(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '')) throw new TurnError(415, 'Send a JSON request.');
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) {
      request.resume();
      throw new TurnError(413, 'Request body is too large.');
    }
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new TurnError(400, 'Invalid JSON.');
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new TurnError(400, 'Expected a JSON object.');
  return value;
}

export function supportServer(agent, { env = process.env, voiceOptions, allowVoiceWithoutKey = false } = {}) {
  const voiceEnabled = Boolean(env.OPENAI_API_KEY) || allowVoiceWithoutKey;
  const database = env.DATABASE_URL?.trim() ? 'postgres' : 'pglite';
  const staff = adminAuth(env.LOOPP_ADMIN_KEY);
  const queueSince = env.LOOPP_STAFF_QUEUE_SINCE?.trim();
  const queueSinceMs = queueSince ? Date.parse(queueSince) : null;
  if (queueSinceMs !== null && !Number.isFinite(queueSinceMs)) {
    throw new Error('LOOPP_STAFF_QUEUE_SINCE must be a valid ISO timestamp.');
  }
  const staffQueueSince = queueSinceMs === null ? null : new Date(queueSinceMs).toISOString();
  const { requestStore } = agent;
  const sessionIdFor = (request) => requestStore.resolveAccess(getCookie(request, sessionCookie));
  async function openRequest(request, response, id, status) {
    const snapshot = await agent.snapshot(id);
    setCookie(request, response, sessionCookie, await requestStore.issueAccess(id), 86_400);
    return json(response, status, snapshot);
  }

  const requests = new Map();
  let nextCleanup = Date.now() + 60_000;
  function limit(request) {
    const time = Date.now();
    if (time >= nextCleanup) {
      for (const [key, entry] of requests) if (entry.until <= time) requests.delete(key);
      nextCleanup = time + 60_000;
    }
    const address = env.RENDER === 'true' ? request.headers['x-forwarded-for']?.split(',').at(-1)?.trim() : null;
    const key = address || request.socket.remoteAddress;
    const entry = requests.get(key);
    if (!entry || entry.until <= time) {
      requests.set(key, { count: 1, until: time + 60_000 });
      return;
    }
    if (++entry.count > 90) throw new TurnError(429, 'Too many requests. Try again in a minute.');
  }
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const path = url.pathname;
      if (path.startsWith('/api/')) {
        if (path !== '/api/health') limit(request);
        const method = request.method;
        if (method === 'POST' && !sameOrigin(request)) throw new TurnError(403, 'Open the support workspace to submit a request.');
        if (path.startsWith('/api/admin/')) {
          const authenticated = staff.verify(getCookie(request, adminCookie));
          if (path === '/api/admin/session' && method === 'GET') {
            return json(response, 200, { enabled: staff.enabled, authenticated });
          }
          if (path === '/api/admin/session' && method === 'POST') {
            const { key } = await body(request);
            if (!staff.matches(key)) throw new TurnError(401, 'Invalid staff access key.');
            setCookie(request, response, adminCookie, staff.issue(), adminSessionSeconds);
            return json(response, 200, { enabled: staff.enabled, authenticated: true });
          }
          if (!authenticated) throw new TurnError(401, 'Sign in to the staff workspace.');
          if (path === '/api/admin/logout' && method === 'POST') {
            setCookie(request, response, adminCookie, '', 0);
            return json(response, 200, { authenticated: false });
          }
          if (path === '/api/admin/requests' && method === 'GET') {
            return json(response, 200, await requestStore.list(url.searchParams.get('status') ?? 'all', staffQueueSince));
          }
          const match = path.match(/^\/api\/admin\/requests\/([^/]+)$/);
          if (match && method === 'GET') return json(response, 200, await requestStore.detail(match[1]));
          if (match && method === 'POST') {
            await requestStore.update(match[1], await body(request));
            return json(response, 200, await requestStore.detail(match[1]));
          }
          return json(response, 404, { error: 'Unknown staff endpoint.' });
        }
        if (method === 'GET') {
          if (path === '/api/health') return json(response, 200, { status: 'ok', dataReady: true, database, voiceEnabled });
          if (path === '/api/accounts') return json(response, 200, await agent.accounts());
          if (path === '/api/session') return json(response, 200, await agent.snapshot(await sessionIdFor(request)));
        }
        if (method === 'POST') {
          if (path === '/api/session') {
            const { accountId } = await body(request);
            return await openRequest(request, response, await agent.createSession(accountId), 201);
          }
          if (path === '/api/requests/resume') {
            const { code } = await body(request);
            const id = await requestStore.resume(code);
            if (!id || !await agent.activeSession(id)) throw new TurnError(404, 'That resume code could not be found.');
            return await openRequest(request, response, id, 200);
          }
          if (path === '/api/requests/resume-code') {
            const id = await sessionIdFor(request);
            if (!await agent.activeSession(id)) throw new TurnError(404, 'Open a support request before creating a code.');
            return json(response, 200, { code: await requestStore.generateCode(id) });
          }
          if (path === '/api/fault') {
            const { fault } = await body(request);
            await agent.setFault(await sessionIdFor(request), fault);
            return json(response, 200, { fault });
          }
          if (path === '/api/chat') {
            const { turnId, text } = await body(request);
            const id = await sessionIdFor(request);
            const abort = new AbortController();
            response.once('close', () => abort.abort());
            await agent.runTurn({ sessionId: id, turnId, mode: 'chat', text, signal: abort.signal, send(event) {
              if (!response.headersSent) response.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
                'X-Accel-Buffering': 'no',
              });
              response.write('id: ' + event.turnId + ':' + event.sequence + '\nevent: ' + event.type +
                '\ndata: ' + JSON.stringify(event) + '\n\n');
            } });
            return response.end();
          }
        }
        return json(response, 404, { error: 'Unknown support endpoint.' });
      }
      if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
      const file = resolve(buildDir, appRoutes.has(path) ? 'index.html' : '.' + path);
      if (!file.startsWith(buildDir + sep) || !contentTypes[extname(file)]) return response.writeHead(404).end();
      try {
        const contents = await readFile(file);
        response.writeHead(200, { 'Content-Type': contentTypes[extname(file)] }).end(contents);
      } catch {
        response.writeHead(404).end();
      }
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) return response.end();
      if (error instanceof TurnError) return json(response, error.status, { error: error.message });
      console.error('Support request failed', error.code ?? error.name);
      json(response, 503, { error: 'Support is temporarily unavailable. Try again.' });
    }
  });
  server.requestTimeout = 15_000;
  const voiceServer = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  server.on('upgrade', async (request, socket, head) => {
    const preventCrash = () => socket.destroy();
    socket.on('error', preventCrash);
    try {
      if (request.url !== '/voice' || !sameOrigin(request) || !voiceEnabled || voiceServer.clients.size >= 3) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      limit(request);
      const id = await sessionIdFor(request);
      if (!await agent.activeSession(id) || voiceServer.clients.size >= 3) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      if (socket.destroyed) return;
      voiceServer.handleUpgrade(request, socket, head, (client) => {
        socket.off('error', preventCrash);
        openVoice(client, {
          apiKey: env.OPENAI_API_KEY,
          transcribeModel: env.OPENAI_TRANSCRIBE_MODEL || 'gpt-live-transcribe',
          speechModel: env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts',
          runTurn: (turn) => agent.runTurn({ ...turn, sessionId: id }),
          recordAudio: (turnId, metrics) => agent.recordAudio(id, turnId, metrics),
        }, voiceOptions);
      });
    } catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    }
  });
  server.on('close', () => voiceServer.close());
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (process.env.RENDER === 'true' && !databaseUrl) {
    throw new Error('DATABASE_URL is required on Render. Configure the service with its internal PostgreSQL URL.');
  }
  const db = await connect({ url: databaseUrl });
  try {
    const embedding = embeddingProvider();
    await migrate(db);
    await seed(db, undefined, { refresh: false });
    await ingest(db, embedding);
    const server = supportServer(createAgent(db, { embedding, model: textProvider() }));
    const port = Number(process.env.PORT || 3000);
    server.listen(port, '0.0.0.0', () => console.log('Loopp Support listening on port', port));
    const close = () => server.close(() => void db.close());
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (error) {
    console.error('Could not initialize support data:', error.code ?? error.name);
    await db.close();
    process.exitCode = 1;
  }
}
