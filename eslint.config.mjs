import { oxogConfig } from './eslint.base.mjs';

export default [
  // The tests are plain JavaScript (not type-checked), so tsconfig.json covers every linted TS file.
  ...oxogConfig({ project: ['./tsconfig.json'] }),
  {
    // Repo policy kept from the 1.x config: no stray console output in library code.
    files: ['src/**/*.ts'],
    rules: {
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
];
