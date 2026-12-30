import http from 'node:http';
import { expect, it } from 'vitest';
import { createRelayApp } from '../app.js';

it('shuts down while a browser still holds the event stream', async () => {
  const handle = await createRelayApp({ dbPath: ':memory:', seedDefaultProject: false, startCron: false });
  const address = await handle.app.listen({ host: '127.0.0.1', port: 0 });
  const ended = new Promise<void>((resolve, reject) => {
    http.get(`${address}/api/stream`, (res) => {
      res.once('data', () => { void handle.close().then(resolve, reject); });
      res.on('error', () => {});
    }).on('error', reject);
  });
  await ended;
  expect(handle.app.server.listening).toBe(false);
}, 4000);
