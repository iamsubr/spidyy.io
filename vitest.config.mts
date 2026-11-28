import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts', 'tests/knowledge/**/*.test.ts'], testTimeout: 60000, hookTimeout: 60000, pool: 'forks', env: { SPIDYY_FAST_ANIM: '1', SPIDYY_HEADLESS: '1' } },
});
