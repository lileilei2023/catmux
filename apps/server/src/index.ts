import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RELAY_SERVER_HOST, RELAY_SERVER_PORT } from '@relay/shared';
import { createRelayApp, refuseRequest, servePage, type CreateRelayAppOptions, type RelayAppHandle } from './app.js';
import { ApiSdkRunner } from './runners/api-sdk/index.js';
import {
  NativeCliObserverRunner,
  createNativeCliObserverRunner,
  removeProjectClaudeHooks,
} from './runners/native/index.js';
import {
  RemoteNativeCliRunner,
  createRemoteNativeCliRunner,
  probeRemoteHost,
  removeRemoteClaudeHooks,
} from './runners/remote/index.js';
import { HookRoute, loadHookToken } from './runners/hook-route.js';
import { Place } from './place/index.js';
import { relayStateDir, tmuxOptionsFromEnv } from './runners/tmux.js';
import {
  CronScheduler,
  TaskAdmissionError,
  TaskOrchestrator,
  decomposeBriefDeterministic,
  decomposeTasksWithClarifications,
  detectDependencyCycles,
} from './scheduler/index.js';

export const SERVER_BIND = { host: RELAY_SERVER_HOST, port: RELAY_SERVER_PORT };

export { createRelayApp, type CreateRelayAppOptions, type RelayAppHandle };
export { RelayDatabase, DEFAULT_RELAY_DB_PATH } from './db/database.js';
export { SseHub } from './sse.js';
export { MockRunner } from './runners/mock.js';
export { ApiSdkRunner };
export {
  NativeCliObserverRunner,
  createNativeCliObserverRunner,
  removeProjectClaudeHooks,
};
export {
  RemoteNativeCliRunner,
  createRemoteNativeCliRunner,
  probeRemoteHost,
  removeRemoteClaudeHooks,
};
export {
  TaskOrchestrator,
  TaskAdmissionError,
  CronScheduler,
  decomposeBriefDeterministic,
  decomposeTasksWithClarifications,
  detectDependencyCycles,
};
export { RunnerRegistry, RunnerComplianceError, hasValidApiSdkCredentials } from './runners/registry.js';

export async function startServer(
  options: CreateRelayAppOptions = {},
): Promise<RelayAppHandle & { address: string }> {
  const env = options.env ?? process.env;
  const port =
    options.port ??
    (env.RELAY_PORT
      ? Number.parseInt(env.RELAY_PORT, 10) || RELAY_SERVER_PORT
      : RELAY_SERVER_PORT);
  const hookToken = options.hookToken ?? loadHookToken(options.dbPath, env);

  const useMock = options.useMockNative === true || env.RELAY_USE_MOCK_RUNNER === '1';
  const runners = { ...options.runners };
  if (!runners.native && !useMock) {
    runners.native = createNativeCliObserverRunner({
      claudeProjectsRoot: options.claudeProjectsRoot,
      tmux: tmuxOptionsFromEnv(env),
      hooks: new HookRoute({ token: hookToken, port, stateDir: relayStateDir(env) }),
      statusLine: true,
    });
  }

  const handle = await createRelayApp({
    ...options,
    env,
    port,
    hookToken,
    runners,
    useMockNative: useMock,
  });
  const address = await handle.app.listen({
    host: RELAY_SERVER_HOST,
    port,
  });

  return { ...handle, address };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  // It may be started through a link to the current version.
  try { return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isMainModule()) {
  const port = Number.parseInt(process.env.RELAY_PORT ?? '', 10) || RELAY_SERVER_PORT;
  const say = (server: RelayAppHandle & { address: string }) => {
    const modeLabel = process.env.RELAY_USE_MOCK_RUNNER === '1' ? 'mock-native' : 'native-cli';
    console.log(`[relay-server] listening on ${server.address} (runner=${modeLabel})`);
    console.log(`[relay-server] db: ${server.db.dbPath}`);
    console.log(
      `[relay-server] reconciled: ${server.reconcileResult.interruptedSessions.length} sessions, ${server.reconcileResult.interruptedTasks.length} tasks`,
    );
    console.log(
      `[relay-server] hook endpoint: http://${RELAY_SERVER_HOST}:${process.env.RELAY_PORT ?? RELAY_SERVER_PORT}/api/hooks/claude`,
    );
  };
  const resident = process.env.SAIDONE_RESIDENT === '1';
  const begin = async (): Promise<{ close: () => Promise<void> }> => {
    const serve = async (place?: Place) => {
      const server = await startServer({ logger: false, place });
      say(server);
      return server;
    };
    // Put here by another computer, which also decides when it goes back.
    if (resident) return serve();
    const place = new Place({ port, env: process.env, serve, page: servePage, refused: refuseRequest,
      stuck: (why) => { console.error(`[relay-server] not running after a switch: ${why}`); process.exit(1); } });
    await place.start();
    if (!place.here) console.log(`[relay-server] listening on http://${RELAY_SERVER_HOST}:${port} for Saidone on ${place.info().device?.name ?? 'another machine'}`);
    return place;
  };
  begin()
    .then((server) => {
      const shutdown = async (signal: string) => {
        console.log(`[relay-server] received ${signal}, shutting down...`);
        await server.close();
        process.exit(0);
      };
      process.on('SIGINT', () => void shutdown('SIGINT'));
      process.on('SIGTERM', () => void shutdown('SIGTERM'));
    })
    .catch((err) => {
      console.error('[relay-server] failed to start:', err);
      process.exit(1);
    });
}
