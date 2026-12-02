import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node16',
  platform: 'node',
  splitting: false,
  shims: false,
  // Keep class names (ShellError, Shell, ...) intact in the bundle.
  keepNames: true,
});
