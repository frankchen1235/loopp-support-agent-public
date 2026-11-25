import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { WebSocketServer } from 'ws';
import { openVoice } from './voice.mjs';

if (existsSync('.env')) process.loadEnvFile('.env');

const buildDir = resolve('dist');
const accounts = JSON.parse(await readFile(new URL('../fixtures/accounts.json', import.meta.url)));
const accountsForClient = accounts.map(({ id, name, tier, contractStatus }) => ({
  id, name, tier, contractStatus,
}));
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const voiceEnabled = Boolean(process.env.OPENAI_API_KEY);

const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (request.method !== 'GET') {
    response.writeHead(405, { Allow: 'GET' }).end();
    return;
  }
  if (path === '/api/health' || path === '/api/accounts') {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(path === '/api/health' ? { status: 'ok', voiceEnabled } : accountsForClient));
    return;
  }
  const file = resolve(buildDir, path === '/' ? 'index.html' : '.' + path);
  if (!file.startsWith(buildDir + sep) || !contentTypes[extname(file)]) {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(file);
    response.writeHead(200, { 'Content-Type': contentTypes[extname(file)] }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});

const voiceServer = new WebSocketServer({ noServer: true, maxPayload: 8192 });
server.on('upgrade', (request, socket, head) => {
  let allowedOrigin = false;
  try {
    allowedOrigin = new URL(request.headers.origin).host === request.headers.host;
  } catch {
    // Browser connections must include a valid origin.
  }
  if (request.url !== '/voice' || !allowedOrigin || !voiceEnabled || voiceServer.clients.size >= 3) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  voiceServer.handleUpgrade(request, socket, head, (client) => openVoice(client, {
    apiKey: process.env.OPENAI_API_KEY,
    transcribeModel: process.env.OPENAI_TRANSCRIBE_MODEL || 'gpt-live-transcribe',
    speechModel: process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts',
  }));
});

const port = Number(process.env.PORT || 3000);
server.listen(port, '0.0.0.0', () => console.log('Loopp Support listening on port', port));
