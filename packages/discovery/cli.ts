import { parseArgs } from 'node:util';
import { defaultLimit, defaultQuery, DiscoveryError, searchBroker } from './search.ts';

try {
  const { values } = parseArgs({ options: { query: { type: 'string' }, limit: { type: 'string' } } });
  const limit = values.limit === undefined ? defaultLimit : /^\d+$/.test(values.limit) ? Number(values.limit) : NaN;
  console.log(JSON.stringify(await searchBroker(values.query ?? defaultQuery, limit), null, 2));
} catch (error) {
  const report = error instanceof DiscoveryError
    ? { error: error.code, message: error.message, http_status: error.status }
    : { error: 'invalid_arguments', message: 'Usage: node cli.ts [--query TEXT] [--limit N]' };
  console.error(JSON.stringify(report));
  process.exitCode = 1;
}
