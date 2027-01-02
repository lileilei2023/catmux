import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Tests must never reach the user's CLIs or tmux. Those about tmux pass their own settings.
const home = path.join(os.tmpdir(), `relay-test-${process.pid}`);

export default defineConfig({
  test: {
    // The helpers wait up to 15 s for a step; the 5 s a test gets by default cut them short. Without
    // a limit of its own the slowest took 3.2 s alone and 4.1 s next to another suite (load 29).
    testTimeout: 30_000,
    env: { RELAY_TMUX: '0', RELAY_STATE_DIR: path.join(home, 'state') },
  },
});
