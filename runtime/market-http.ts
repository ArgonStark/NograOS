import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

export function openMarketDatabase(
  file: string,
  initialize: (db: DatabaseSync) => void,
) {
  const directory = dirname(file);
  const owner = process.getuid?.();
  const dir = lstatSync(directory);
  if (
    !isAbsolute(file) || !dir.isDirectory() || owner === undefined ||
    dir.uid !== owner || dir.mode & 0o077
  ) {
    throw new Error(
      'Use an absolute market database path with an owner-only parent directory.',
    );
  }
  const fd = openSync(
    file,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== owner || stat.mode & 0o077) {
      throw new Error('Expected owner-only SQLite storage.');
    }
  } finally {
    closeSync(fd);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    initialize(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function createMarketServer(
  config: { origin: string },
  handle: (request: Request) => Promise<Response>,
  quotePath: string,
  privateWorker = false,
  nativeClaims = false,
) {
  const maxBodyBytes = privateWorker ? 128 * 1024 : 32 * 1024;
  let windowMinute = -1;
  const traffic = new Map<string, number>();
  function quota(group: string, claimedPeer: string) {
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== windowMinute) {
      windowMinute = minute;
      traffic.clear();
    }
    const peer = isIP(claimedPeer) ? claimedPeer : 'loopback';
    const total = traffic.get(group) ?? 0;
    const key = group + '/' + peer;
    const count = traffic.get(key) ?? 0;
    const [globalCap, peerCap] = privateWorker
      ? [240, 240]
      : group === 'quote'
      ? [12, 3]
      : group === 'payment'
      ? [48, 12]
      : [120, 45];
    if (total >= globalCap || count >= peerCap) return false;
    traffic.set(group, total + 1);
    traffic.set(key, count + 1);
    return true;
  }
  const server = createServer({
    maxHeaderSize: 72 * 1024,
    headersTimeout: 5000,
    requestTimeout: 10000,
    connectionsCheckingInterval: 1000,
  }, async (req, res) => {
    try {
      if (
        Object.values(req.headersDistinct).some((items) => items?.length !== 1) ||
        req.headers.host?.toLowerCase() !== new URL(config.origin).host ||
        req.headers['transfer-encoding'] || !req.url?.startsWith('/') ||
        req.url.startsWith('//')
      ) {
        res.writeHead(400, { connection: 'close' }).end();
        return;
      }
      const isClaim = nativeClaims &&
        /^\/api\/mainnet\/inference\/orders\/mn_[a-zA-Z0-9_-]{1,61}\/claim$/
          .test(req.url);
      const size = req.headers['content-length'] ?? '0';
      if (
        !/^(?:0|[1-9]\d{0,6})$/.test(size) ||
        Number(size) > (isClaim ? 256 : maxBodyBytes) ||
        (size !== '0' &&
          (req.method !== 'POST' || (req.url !== quotePath && !isClaim)))
      ) {
        res.writeHead(413, { connection: 'close' }).end();
        return;
      }
      const group = req.url === quotePath ? 'quote' : (req.url.endsWith('/payment') || isClaim) ? 'payment' : 'status';
      if (!quota(group, req.headers['x-nogra-peer']?.toString() ?? '')) {
        res.writeHead(429, {
          'cache-control': 'no-store',
          'retry-after': '60',
          connection: 'close',
        }).end();
        return;
      }
      const chunks: Buffer[] = [];
      let seen = 0;
      for await (const chunk of req) {
        seen += chunk.length;
        if (seen > maxBodyBytes) {
          res.writeHead(413, { connection: 'close' }).end();
          return;
        }
        chunks.push(chunk);
      }
      const response = await handle(
        new Request(config.origin + req.url, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: seen ? new Uint8Array(Buffer.concat(chunks)) : undefined,
        }),
      );
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        'cache-control': 'no-store',
        'content-length': body.length,
      });
      res.end(body);
    } catch {
      res.writeHead(503, { 'cache-control': 'no-store' }).end();
    }
  });
  server.maxHeadersCount = 0;
  server.on(
    'checkContinue',
    (_req, res) => res.writeHead(417, { connection: 'close' }).end(),
  );
  server.on(
    'checkExpectation',
    (_req, res) => res.writeHead(417, { connection: 'close' }).end(),
  );
  return server;
}
