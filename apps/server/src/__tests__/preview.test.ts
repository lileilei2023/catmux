// Web pages of a chat's machine in a tab: over plain HTTP against the listening
// server, here and through an ssh whose "-O forward" is a small bridge.

import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { parseLocalAddress, previewHost, type ChatTab, type Session } from '@relay/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRelayApp, type RelayAppHandle } from '../app.js';

let home = '';
let relay: RelayAppHandle;
let port = 0;
let service: http.Server;
let servicePort = 0;
let asked: Array<{ method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }>;
let answer: (req: IncomingMessage, res: ServerResponse) => void;

const listen = (server: http.Server | net.Server, at = 0) => new Promise<number>((resolve) => {
  server.listen(at, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
});

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }
function ask(host: string, url = '/', options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method: options.method, headers: { host: `${host}:${port}`, ...options.headers }, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d: string) => { body += d; }).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}
const call = async (method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, payload?: object, code = 200) => {
  const res = await relay.app.inject({ method, url, payload });
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
function chat(remote = false): Session {
  const host = remote ? relay.db.createRemoteHost({ name: '开发机', host: '127.0.0.1', username: 'me' }) : null;
  const project = relay.db.createProject({ name: 'p', cwd: home, remote_host_id: host?.id ?? null });
  return relay.db.createSession({ project_id: project.id, runner_mode: 'native', title: 'a', cwd: home, remote_host_id: host?.id ?? null });
}
async function browse(s: Session, url: string | number = servicePort): Promise<ChatTab & { host: string }> {
  const tab: ChatTab = await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'browser' }, 201);
  expect(tab).toMatchObject({ kind: 'browser', title: '浏览器', url: null });
  return { ...await call('PATCH', `/api/tabs/${tab.id}`, { url: String(url) }), host: previewHost(tab.id) };
}
const sshLog = () => fs.readFileSync(path.join(home, 'ssh.log'), 'utf8').split('\n').filter(Boolean);

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync('/tmp/relay-p-'));
  fs.writeFileSync(path.join(home, 'bridge.mjs'), `import net from 'node:net';
const [, , file, port] = process.argv;
net.createServer((a) => { const b = net.connect(Number(port), '127.0.0.1'); a.pipe(b).pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); }).listen(file);\n`);
  // The shared connection of the real ssh holds the forwards; here one process stands for each.
  fs.writeFileSync(path.join(home, 'ssh'), `#!/bin/sh
[ -f '${home}/offline' ] && { echo 'ssh: connect to host 127.0.0.1 port 22: Connection refused' >&2; exit 255; }
act= spec= prev=
for a do case "$prev" in -O) act=$a;; -L) spec=$a;; esac; prev=$a; done
echo "\${act:-run} $spec" >> '${home}/ssh.log'
[ -n "$act" ] || exit 0
file=\${spec%%:*}; port=\${spec##*:}
if [ "$act" = forward ]; then
  '${process.execPath}' '${home}/bridge.mjs' "$file" "$port" >/dev/null 2>&1 &
  echo $! > "$file.pid"; n=0; while [ ! -S "$file" ] && [ $n -lt 100 ]; do sleep 0.05; n=$((n + 1)); done
else kill "$(cat "$file.pid")"; rm -f "$file" "$file.pid"; fi
`, { mode: 0o755 });
});
beforeEach(async () => {
  fs.writeFileSync(path.join(home, 'ssh.log'), '');
  asked = [];
  answer = (_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<h1>hello</h1>'); };
  service = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => { asked.push({ method: req.method, url: req.url, headers: req.headers, body }); answer(req, res); });
  });
  servicePort = await listen(service);
  relay = await createRelayApp({
    dbPath: ':memory:', seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false, env: { RELAY_TMUX: '0' }, port: 1,
    remoteSshOpts: { sshBinary: path.join(home, 'ssh'), controlDir: path.join(home, 'cm') },
  });
  await relay.app.listen({ host: '127.0.0.1', port: 0 });
  port = (relay.app.server.address() as net.AddressInfo).port;
});
afterEach(async () => {
  fs.rmSync(path.join(home, 'offline'), { force: true });
  await relay.close();
  service.closeAllConnections();
  await new Promise((resolve) => service.close(resolve));
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

it('takes only addresses of the machine itself', () => {
  const same = 'http://localhost:3000/';
  for (const text of ['3000', ':3000', 'localhost:3000', '127.0.0.1:3000', '0.0.0.0:3000', '[::1]:3000', 'http://localhost:3000', ' LOCALHOST:3000/ ']) expect(parseLocalAddress(text), text).toBe(same);
  expect(parseLocalAddress('3000/a?b=1#c')).toBe('http://localhost:3000/a?b=1#c');
  expect(parseLocalAddress('localhost?x')).toBe('http://localhost:80/?x');
  expect(parseLocalAddress('https://localhost')).toBe('https://localhost:443/');
  for (const text of ['', '0', '70000', 'example.com', 'example.com:3000', '10.0.0.1:3000', '127.0.0.2:3000', 'localhost.example.com:3000', 'http://a@localhost:3000',
    'http://localhost:3000@example.com/', 'file:///etc/hosts', 'javascript:1', 'localhost3000', '/a', 'localhost:3000 x']) expect(parseLocalAddress(text), text).toBeNull();
});

describe.each([['here', false], ['over ssh', true]])('a page %s', (_name, remote) => {
  it('is served as if the browser were on that machine', async () => {
    const tab = await browse(chat(remote), `${servicePort}/start`);
    expect(tab).toMatchObject({ url: `http://localhost:${servicePort}/start`, title: `localhost:${servicePort}` });
    answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
        'set-cookie': ['a=1; Domain=localhost; Path=/', 'b=2'] });
      res.end('<h1>hello</h1>');
    };
    const page = await ask(tab.host, '/start?x=1', { headers: { referer: `http://${tab.host}:${port}/before` } });
    expect(page).toMatchObject({ status: 200, body: '<h1>hello</h1>' });
    expect(page.headers['x-frame-options']).toBeUndefined();
    expect(page.headers['content-security-policy']).toBe("default-src 'self'");
    expect(page.headers['set-cookie']).toEqual(['a=1; Path=/', 'b=2']);
    expect(asked[0]).toMatchObject({ method: 'GET', url: '/start?x=1', headers: { host: `localhost:${servicePort}`, referer: `http://localhost:${servicePort}/before` } });

    await ask(tab.host, '/save', { method: 'POST', body: 'x'.repeat(200_000), headers: { origin: `http://${tab.host}:${port}`, 'content-type': 'text/plain' } });
    expect(asked[1]).toMatchObject({ method: 'POST', headers: { origin: `http://localhost:${servicePort}` } });
    expect(asked[1].body).toHaveLength(200_000);

    answer = (_req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${servicePort}/login?next=/` }); res.end(); };
    expect((await ask(tab.host)).headers.location).toBe('/login?next=/');
    answer = (_req, res) => { res.writeHead(302, { location: 'http://localhost:1/' }); res.end(); };
    expect(await ask(tab.host, '/', { headers: { accept: 'text/html' } })).toMatchObject({ status: 502, body: expect.stringContaining('localhost:1') });
    if (remote) expect(sshLog().filter((l) => l.startsWith('forward'))).toEqual([expect.stringMatching(new RegExp(`:localhost:${servicePort}$`))]);
  }, 20_000);

  it('passes WebSockets on in both directions', async () => {
    const tab = await browse(chat(remote));
    let head = '';
    service.on('upgrade', (req, socket) => {
      head = `${req.url} ${req.headers.host} ${req.headers.origin}`;
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.on('data', (d) => socket.write(`echo ${d}`)).on('end', () => socket.end()).on('error', () => {});
    });
    const socket = net.connect(port, '127.0.0.1');
    let got = '';
    socket.on('data', (d) => { got += d; }).on('error', () => {});
    socket.write(`GET /hmr HTTP/1.1\r\nHost: ${tab.host}:${port}\r\nOrigin: http://${tab.host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    await vi.waitFor(() => expect(got).toContain('101'), { timeout: 5000 });
    expect(head).toBe(`/hmr localhost:${servicePort} http://localhost:${servicePort}`);
    socket.write('one');
    await vi.waitFor(() => expect(got).toContain('echo one'));
    // It ends with its tab.
    const closed = new Promise((resolve) => socket.on('close', resolve));
    await call('DELETE', `/api/tabs/${tab.id}`);
    await closed;
  }, 20_000);

  it('says why nothing comes, and works once the service runs', async () => {
    const spare = net.createServer();
    const later = await listen(spare);
    await new Promise((resolve) => spare.close(resolve));
    const tab = await browse(chat(remote), later);
    const page = await ask(tab.host, '/', { headers: { accept: 'text/html,*/*' } });
    expect(page.status).toBe(502);
    expect(page.body).toContain(`${remote ? '「开发机」' : '本机'}的 localhost:${later} 没有回应`);
    expect(page.body).toContain('重试');
    const late = http.createServer((_req, res) => res.end('up'));
    await listen(late, later);
    try { expect((await ask(tab.host)).body).toBe('up'); } finally { late.closeAllConnections(); late.close(); }
  }, 20_000);

  it.each(['its tab', 'its chat', 'its address'])('is gone with %s', async (what) => {
    const s = chat(remote);
    const tab = await browse(s);
    // A page that never ends, as with server-sent events.
    answer = (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); };
    const endless = new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port, path: '/events', headers: { host: tab.host }, agent: false }, (res) => { res.on('data', () => {}).on('error', () => {}).on('close', resolve); });
    });
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 5000 });
    if (what === 'its tab') await call('DELETE', `/api/tabs/${tab.id}`);
    else if (what === 'its chat') await call('DELETE', `/api/sessions/${s.id}`);
    else await call('PATCH', `/api/tabs/${tab.id}`, { url: '2' });
    await endless;
    if (remote) {
      await vi.waitFor(() => expect(sshLog().at(-1)).toMatch(/^cancel /), { timeout: 5000 });
      // The bridge writes its log line before it is gone itself.
      await vi.waitFor(() => expect(fs.readdirSync(path.join(home, 'cm')).filter((f) => f.startsWith('pv-') && !f.endsWith('.pid'))).toEqual([]), { timeout: 5000 });
    }
    if (what !== 'its address') expect((await ask(tab.host)).status).toBe(404);
    expect(asked).toHaveLength(1);
  }, 20_000);
});

it('brings the way through ssh back after the shared connection was lost, and says when it cannot', async () => {
  const tab = await browse(chat(true));
  expect((await ask(tab.host)).status).toBe(200);
  const [, spec] = sshLog().find((l) => l.startsWith('forward'))!.split(' ');
  const file = spec.split(':')[0];
  process.kill(Number(fs.readFileSync(`${file}.pid`, 'utf8')));
  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.writeFileSync(path.join(home, 'offline'), '');
  expect(await ask(tab.host)).toMatchObject({ status: 502, body: expect.stringMatching(/连不上「开发机」[^]*Connection refused/) });
  fs.rmSync(path.join(home, 'offline'));
  expect((await ask(tab.host)).status).toBe(200);
}, 20_000);

it('keeps previewed pages out of Saidone', async () => {
  const tab = await browse(chat());
  const from = { origin: `http://${tab.host}:${port}` };
  const relays = (url: string, headers: Record<string, string>, method = 'GET') => ask('127.0.0.1', url, { method, headers }).then((r) => r.status);
  expect(await relays('/api/projects', {})).toBe(200);
  // fetch() and forms carry the page's origin.
  expect(await relays('/api/projects', from)).toBe(403);
  expect(await relays('/api/stream', from)).toBe(403);
  expect(await relays('/api/projects', { ...from, 'content-type': 'text/plain' }, 'POST')).toBe(403);
  // Scripts, pictures and "no-cors" requests carry none.
  for (const site of ['cross-site', 'same-site']) expect(await relays('/api/projects', { 'sec-fetch-site': site, 'sec-fetch-mode': 'no-cors' })).toBe(403);
  expect(await relays('/api/projects', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', referer: `${from.origin}/` })).toBe(403);
  expect(await relays('/api/projects', { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', referer: 'http://localhost:5173/' })).toBe(200);
  // Relay's routes do not exist under the name of a preview.
  asked = [];
  expect(await ask(tab.host, '/api/projects')).toMatchObject({ body: '<h1>hello</h1>' });
  expect(asked[0].url).toBe('/api/projects');
  expect((await ask('p0123456789abcdef.localhost', '/api/projects')).status).toBe(404);
  expect((await ask('evil.localhost', '/api/projects')).status).toBe(403);
});

it('does not lead back into Saidone', async () => {
  const s = chat();
  const tab = await browse(s);
  await call('PATCH', `/api/tabs/${tab.id}`, { url: 'localhost:1' }, 400);   // the port it was told is its own
  await call('PATCH', `/api/tabs/${tab.id}`, { url: 'http://example.com' }, 400);
  await call('PATCH', `/api/tabs/${tab.id}`, { url: String(port) });
  expect((await ask(tab.host, '/api/projects')).status).toBe(403);
  const terminal: ChatTab = await call('POST', `/api/sessions/${s.id}/tabs`, { kind: 'terminal' }, 201);
  await call('PATCH', `/api/tabs/${terminal.id}`, { url: String(servicePort) }, 400);
  expect((await ask(previewHost(terminal.id))).status).toBe(404);
});
