import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  publicDir: '../../public',
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: { proxy: { '/api': 'http://127.0.0.1:18400' } },
  test: { root: '.', include: ['test/**/*.test.ts'], setupFiles: ['test/setup.ts'] },
});
