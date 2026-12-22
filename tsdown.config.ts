import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: 'src/index.ts',
  outDir: 'dist',
  minify: true,
  sourcemap: true,
  publint: true,
  // Bundle every runtime package. The action runs without node_modules.
  // The patterns also match subpaths such as @actions/http-client/lib/auth.
  deps: { alwaysBundle: [/^@actions\//, /^undici($|\/)/] },
});
