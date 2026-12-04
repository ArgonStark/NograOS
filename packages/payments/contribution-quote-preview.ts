import { estimateQuoteContribution, InputError, quotePricingGuidance } from './contribution-estimate.ts';
import { readQuoteAdmission } from './quote-admission.ts';
import { readEstimateFile } from './read-estimate-file.ts';

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error('Usage: node contribution-quote-preview.ts ADMISSION.json COSTS.json');
  process.exitCode = 2;
} else {
  try {
    const { order_id, request, snapshot } = readQuoteAdmission(readEstimateFile(args[0]));
    if (snapshot.status !== 'quoted') throw new InputError('The quote was not approved by Guard.');
    const { amount_atomic, estimated_seconds, deadline_unix_s } = snapshot.quote;
    const estimate = estimateQuoteContribution(amount_atomic, request.max_amount_atomic, readEstimateFile(args[1]));
    const now = Date.now() / 1000;
    if (snapshot.steps[0].at_unix_s > now) throw new InputError('The quote deadline disagrees with the admission.');
    if (deadline_unix_s <= now) throw new InputError('The Guard quote has expired.');
    if (deadline_unix_s - now < estimated_seconds) {
      throw new InputError('The Guard quote has less time remaining than its execution estimate.');
    }
    console.log(JSON.stringify({ ...estimate, kind: 'quote_contribution_preview', order_id, deadline_unix_s,
      pricing_guidance: quotePricingGuidance(estimate) }, null, 2));
  } catch (error) {
    console.error(error instanceof InputError ? error.message : 'Could not read the local admission or cost JSON.');
    process.exitCode = 2;
  }
}
