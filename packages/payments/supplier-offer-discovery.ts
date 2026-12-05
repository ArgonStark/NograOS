import { assessShortlist } from '../discovery/assessment.ts';
import { defaultQuery, searchBroker } from '../discovery/search.ts';
import { readRhizoCatalog } from './rhizo-catalog.ts';

const holSource = 'https://hol.org/registry/api/v1/search?q=evidence+extraction&limit=2&includeAggregations=false';

export async function discoverSupplierOffers(read: typeof fetch = fetch) {
  const observed = Math.floor(Date.now() / 1000);
  const [rhizo, hol] = await Promise.allSettled([
    readRhizoCatalog(read), searchBroker(defaultQuery, 2, read).then(assessShortlist),
  ]);
  const price = rhizo.status === 'fulfilled' ? rhizo.value.price : null;
  const shortlist = hol.status === 'fulfilled' ? hol.value.candidates : [];
  return { version: 1, scope: 'public_advertisements', observed_at_unix_s: observed,
    spend_authorized: false, candidates: [
      { provider: 'rhizo', source: 'https://api.rhizo.reza.dev/v1/models',
        status: price ? 'advertised' : 'unavailable', advertised_price: price,
        exact_hbar_quote: null, downstream_use: 'unconfirmed' },
      { provider: 'hol', source: holSource, status: hol.status === 'fulfilled' ? 'search_observed' : 'unavailable',
        listings: shortlist.map((row, i) => ({ index: i + 1, advertised_price: row.advertised_price,
          network_fit: row.settlement_network.fit, asset_fit: row.settlement_asset.fit,
          advertises_extraction: row.relevant_advertised_capabilities.length > 0 })),
        exact_hbar_quote: null, downstream_use: 'unconfirmed' },
    ] };
}
