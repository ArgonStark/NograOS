import { isQuoteOrderId } from '../packages/payments/quote-admission.ts';
import { checkoutConfig, configuredFacilitator } from './checkout-http.ts';
import { inspectExtractionReadiness, openReadinessDatabase } from './extraction-readiness.ts';
import { fixtureReadinessDependencies } from './extraction-readiness-fixture.ts';

const [file, orderId, provider, config, flag, fixtureFile] = process.argv.slice(2);
if (![6, 8].includes(process.argv.length) || !file || !isQuoteOrderId(orderId) || !config ||
    (provider !== 'blocky402' && provider !== 'amnt' && provider !== 'self-hosted-hedera') ||
    (flag !== undefined && (flag !== '--fixture' || !fixtureFile))) {
  console.error('Usage: node runtime/extraction-readiness-cli.ts DATABASE ORDER_ID (blocky402|amnt|self-hosted-hedera) CONFIG [--fixture FILE]');
  process.exitCode = 2;
} else {
  try {
    const checkout = checkoutConfig(process.env);
    const db = openReadinessDatabase(file);
    try {
      const deps = fixtureFile ? fixtureReadinessDependencies(fixtureFile, provider) : {};
      let transportConfigured = Boolean(fixtureFile);
      if (!fixtureFile) {
        try { configuredFacilitator(provider, checkout.feePayer); transportConfigured = true; }
        catch { /* The report projects the failure to a fixed code. */ }
      }
      const report = await inspectExtractionReadiness(db, orderId, checkout, provider, config,
        { ...deps, transportConfigured });
      console.log(JSON.stringify(report));
      process.exitCode = report.ready ? 0 : 1;
    } finally { db.close(); }
  } catch {
    console.log(JSON.stringify({ scope: fixtureFile ? 'fixture' : 'live_read_only', ready: false,
      reason: 'invalid_configuration_or_database' }));
    process.exitCode = 2;
  }
}
