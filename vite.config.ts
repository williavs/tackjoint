import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// ponytail: dev server only. Vite keeps a list of public files and drops a file from it when syncthing
// replaces that file, then answers with index.html. Example files are served straight from disk instead.
const examplesFromDisk: Plugin = {
  name: 'examples-from-disk',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = normalize(decodeURIComponent((req.url ?? '').split('?')[0]));
      if (!path.startsWith('/examples/')) return next();
      const file = join(server.config.publicDir, path);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return next();
      res.setHeader('Content-Type', file.endsWith('.json') ? 'application/json' : 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache');
      createReadStream(file).pipe(res);
    });
  },
};

// The dev server takes PORT from the environment. Host names it may be reached by go in a local,
// untracked `.dev-hosts` file (one per line); by address it needs none.
const devHosts = existsSync('.dev-hosts') ? readFileSync('.dev-hosts', 'utf8').split(/\s+/).filter(Boolean) : [];
export default defineConfig({
  base: process.env.BASE ?? '/',
  plugins: [examplesFromDisk],
  server: { host: true, port: Number(process.env.PORT ?? 5180), strictPort: true, allowedHosts: devHosts },
});
