export function privateFacilitatorOrigin(value: unknown): string {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(value) ||
      Number(value.split(':').at(-1)) > 65535 || new URL(value).origin !== value) {
    throw new Error('Facilitator must use an explicit IPv4 loopback port');
  }
  return value;
}

export function privateFacilitatorToken(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error('Set a dedicated 32-byte caller token as 64 lowercase hex characters');
  }
  return value;
}

export function privateFacilitatorConfig(env: NodeJS.ProcessEnv, feePayer: string) {
  return { origin: privateFacilitatorOrigin(env.NOGRA_PRIVATE_FACILITATOR_ORIGIN),
    token: privateFacilitatorToken(env.NOGRA_PRIVATE_FACILITATOR_TOKEN), feePayer };
}
