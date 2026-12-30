import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Tests must never reach the user's CLIs or tmux. Those about tmux pass their own settings.
const home = path.join(os.tmpdir(), `relay-test-${process.pid}`);

export default defineConfig({
  test: { env: { RELAY_TMUX: '0', RELAY_STATE_DIR: path.join(home, 'state') } },
});
