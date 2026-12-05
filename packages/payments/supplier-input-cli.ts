import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { readEstimateFile } from './read-estimate-file.ts';
import { readRhizoCatalog } from './rhizo-catalog.ts';
import { openSupplierFixtureJournal, recordSupplierFixtureReceipt } from './supplier-fixture-receipt.ts';
import { previewFixtureSupplier, readFixtureSupplierOffer, screenRhizoAdvertisement } from './supplier-input-preview.ts';
import { decideSupplierOffers } from './supplier-offer-decision.ts';
import { discoverSupplierOffers } from './supplier-offer-discovery.ts';

function localArchive(file: string, maxBytes: number) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Expected a local fixture file.');
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > maxBytes) throw new Error('Fixture file exceeds the input limit.');
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}

const [mode, admission, costs, input, receipt, artifact, mirror, journal] = process.argv.slice(2);
const flags = process.argv.length;
try {
  if (mode === 'catalog' && (flags === 3 || flags === 6)) {
    const report = await readRhizoCatalog();
    console.log(JSON.stringify(flags === 3 ?
      { ...report, decision: 'deny', reason: report.price ? 'downstream_terms_unconfirmed' : 'catalog_unavailable' } :
      screenRhizoAdvertisement(readEstimateFile(admission), readEstimateFile(costs), readEstimateFile(input), report)));
    process.exitCode = report.price ? 0 : 1;
  } else if (mode === 'discover' && flags === 3) {
    const report = await discoverSupplierOffers();
    console.log(JSON.stringify(report));
    process.exitCode = report.candidates.some(candidate => candidate.status === 'unavailable') ? 1 : 0;
  } else if (mode === 'decide' && flags >= 6 && flags <= 8) {
    const offers = process.argv.slice(6).map(path => {
      try { return readEstimateFile(path, true); }
      catch { return null; }
    });
    const report = decideSupplierOffers(readEstimateFile(admission, true), readEstimateFile(costs), readEstimateFile(input), offers);
    console.log(JSON.stringify(report));
    process.exitCode = report.decision === 'accept' ? 0 : 1;
  } else if (mode === 'fixture' && (flags === 6 || flags === 10)) {
    const offer = readFixtureSupplierOffer(readEstimateFile(input));
    const preview = previewFixtureSupplier(readEstimateFile(admission), readEstimateFile(costs), offer);
    if (flags === 6) console.log(JSON.stringify(preview));
    else {
      const archivedReceipt = readEstimateFile(receipt);
      const archivedArtifact = localArchive(artifact, 65_536);
      const archivedMirror = new TextDecoder('utf-8', { fatal: true }).decode(localArchive(mirror, 256 * 1024));
      const db = openSupplierFixtureJournal(journal);
      try {
        const report = await recordSupplierFixtureReceipt(db, preview, offer, archivedReceipt, archivedArtifact, archivedMirror);
        console.log(JSON.stringify({ preview, fulfillment: report }));
        if (report.status !== 'recorded' && report.status !== 'replayed') process.exitCode = 1;
      } finally { db.close(); }
    }
  } else {
    console.error('Usage: node supplier-input-cli.ts catalog [ADMISSION COSTS USD_RATE] | discover | decide ADMISSION COSTS OWNER_POLICY [OFFER ...] | fixture ADMISSION COSTS OFFER [RECEIPT ARTIFACT MIRROR FIXTURE_JOURNAL]');
    process.exitCode = 2;
  }
} catch {
  const scope = mode === 'catalog' ? 'public_catalog' : mode === 'discover' ? 'public_advertisements' :
    mode === 'decide' ? 'decision' : 'fixture';
  console.log(JSON.stringify({ scope, status: 'invalid_or_unavailable_input' }));
  process.exitCode = 2;
}
