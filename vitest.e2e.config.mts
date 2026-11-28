import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['tests/end-to-end/**/*.test.ts'], testTimeout: 240000, hookTimeout: 120000, pool: 'forks', env: { SPIDYY_FAST_ANIM: '1', SPIDYY_HEADLESS: '1' }, fileParallelism: false },
});
