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

const buildDir = resolve('dist');
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const sessionCookie = 'loopp_session';
const getSession = (request) => request.headers.cookie?.split(';').map((part) => part.trim())
  .find((part) => part.startsWith(sessionCookie + '='))?.slice(sessionCookie.length + 1);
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
    const path = new URL(request.url, 'http://localhost').pathname;
    const id = getSession(request);
    try {
      if (path.startsWith('/api/')) {
        if (path !== '/api/health') limit(request);
        const method = request.method;
        if (method === 'GET') {
          if (path === '/api/health') return json(response, 200, { status: 'ok', dataReady: true, database, voiceEnabled });
          if (path === '/api/accounts') return json(response, 200, await agent.accounts());
          if (path === '/api/session') return json(response, 200, await agent.snapshot(id));
        }
        if (method === 'POST') {
          if (!sameOrigin(request)) throw new TurnError(403, 'Open the support workspace to submit a request.');
          if (path === '/api/session') {
            const { accountId } = await body(request);
            const sessionId = await agent.createSession(accountId);
            const secure = request.socket.encrypted || new URL(request.headers.origin).protocol === 'https:';
            response.setHeader('Set-Cookie', sessionCookie + '=' + sessionId + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400' +
              (secure ? '; Secure' : ''));
            return json(response, 201, await agent.snapshot(sessionId));
          }
          if (path === '/api/fault') {
            const { fault } = await body(request);
            await agent.setFault(id, fault);
            return json(response, 200, { fault });
          }
          if (path === '/api/chat') {
            const { turnId, text } = await body(request);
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
      const file = resolve(buildDir, path === '/' ? 'index.html' : '.' + path);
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
      const id = getSession(request);
      if (request.url !== '/voice' || !sameOrigin(request) || !voiceEnabled ||
          voiceServer.clients.size >= 3 || !await agent.activeSession(id) || voiceServer.clients.size >= 3) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      limit(request);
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
