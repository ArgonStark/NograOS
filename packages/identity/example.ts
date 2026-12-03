import { fixtureName, fixtureProvider } from './fixture.ts';
import { resolveAgentIdentity } from './index.ts';

const name = process.argv[2] ?? fixtureName;
const chainId = Number(process.argv[3] ?? '1');
console.log(JSON.stringify(await resolveAgentIdentity(fixtureProvider(), name, chainId), null, 2));
