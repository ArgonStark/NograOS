import { readFileSync } from 'node:fs';

const source = new URL('../../../contracts/', import.meta.url);
const manifest = new URL('../../../runtime/public-contract-files.json', import.meta.url);
const contentTypes = { json: 'application/json', md: 'text/markdown', csv: 'text/csv' };

export function publicContractDevServer() {
  return {
    name: 'public-contract-files',
    configureServer(server) {
      const paths = JSON.parse(readFileSync(manifest, 'utf8'));
      server.middlewares.use('/contracts', (req, res, next) => {
        const name = req.url.split('?', 1)[0].slice(1);
        if (!paths.includes(name) || req.method !== 'GET') return next();
        res.setHeader('Content-Type', contentTypes[name.split('.').pop()] + '; charset=utf-8');
        res.end(readFileSync(new URL(name, source)));
      });
    },
  };
}
