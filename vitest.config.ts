import { defineConfig } from 'vitest/config';

// test/unit needs no GPU. test/gpu runs the real addon and Electron and needs the NVIDIA adapter.
export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node'
  }
});
