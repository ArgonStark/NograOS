import { estimateProposedSale, InputError } from './contribution-estimate.ts';
import { readEstimateFile } from './read-estimate-file.ts';

const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error('Usage: node market-contribution-estimate.ts INPUT.json');
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(estimateProposedSale(readEstimateFile(args[0])), null, 2));
  } catch (error) {
    console.error(error instanceof InputError ? error.message : 'Could not read the local estimate JSON.');
    process.exitCode = 2;
  }
}
