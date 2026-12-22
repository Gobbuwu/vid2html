import { defineConfig } from 'vitest/config';

// Needs Windows, the built addon (npm run build:native) and the NVIDIA GPU.
export default defineConfig({
  test: { include: ['test/gpu/**/*.test.ts'], environment: 'node', testTimeout: 30_000, hookTimeout: 60_000 }
});
