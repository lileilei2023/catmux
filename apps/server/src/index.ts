import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELAY_SERVER_HOST, RELAY_SERVER_PORT } from '@relay/shared';
import { createRelayApp, type CreateRelayAppOptions, type RelayAppHandle } from './app.js';
import { ApiSdkRunner } from './runners/api-sdk/index.js';
import {
  NativeCliObserverRunner,
  createNativeCliObserverRunner,
  generateClaudeHooksConfig,
  installProjectClaudeHooks,
  uninstallProjectClaudeHooks,
} from './runners/native/index.js';
import {
  RemoteNativeCliRunner,
  createRemoteNativeCliRunner,
  installRemoteClaudeHooks,
  probeRemoteHost,
} from './runners/remote/index.js';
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
  generateClaudeHooksConfig,
  installProjectClaudeHooks,
  uninstallProjectClaudeHooks,
};
export {
  RemoteNativeCliRunner,
  createRemoteNativeCliRunner,
  installRemoteClaudeHooks,
  probeRemoteHost,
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
  const hookToken =
    options.hookToken ?? env.RELAY_HOOK_TOKEN ?? randomBytes(24).toString('hex');
  const hookUrl = `http://${RELAY_SERVER_HOST}:${port}/api/hooks/claude`;

  const useMock = options.useMockNative === true || env.RELAY_USE_MOCK_RUNNER === '1';
  const runners = { ...options.runners };
  if (!runners.native && !useMock) {
    runners.native = createNativeCliObserverRunner({
      autoInstallHooks:
        env.RELAY_AUTO_INSTALL_HOOKS === '1'
          ? { hookUrl, hookToken }
          : undefined,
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
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  startServer({ logger: false })
    .then((server) => {
      const modeLabel = process.env.RELAY_USE_MOCK_RUNNER === '1' ? 'mock-native' : 'native-cli';
      console.log(`[relay-server] listening on ${server.address} (runner=${modeLabel})`);
      console.log(`[relay-server] db: ${server.db.dbPath}`);
      console.log(
        `[relay-server] reconciled: ${server.reconcileResult.interruptedSessions.length} sessions, ${server.reconcileResult.interruptedTasks.length} tasks`,
      );
      console.log(
        `[relay-server] hook endpoint: http://${RELAY_SERVER_HOST}:${process.env.RELAY_PORT ?? RELAY_SERVER_PORT}/api/hooks/claude`,
      );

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
