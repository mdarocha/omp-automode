type ModelRef = { provider: string; id: string };

/** A `retry.fallbackChains` key that names a model (`provider/model-id`) or a provider (`provider/*`). Other keys are roles. */
export function isModelChainKey(key: string): boolean {
  return key.includes("/");
}

/** A `provider/*` key: every model of that provider. */
export function isWildcardChainKey(key: string): boolean {
  return key.endsWith("/*");
}

/**
 * The model-oriented keys of `retry.fallbackChains`, split by kind. Role keys
 * are left out: OMP already applies the role's own chain when it resolves the
 * role, so only these keys are missing from the classifier's chain.
 */
export function modelChains(
  chains: Readonly<Record<string, string[]>>,
): { exact: Record<string, string[]>; wildcard: Record<string, string[]> } {
  const exact: Record<string, string[]> = {};
  const wildcard: Record<string, string[]> = {};
  for (const [key, entries] of Object.entries(chains)) {
    if (!isModelChainKey(key)) continue;
    (isWildcardChainKey(key) ? wildcard : exact)[key] = entries;
  }
  return { exact, wildcard };
}

/**
 * Order a role's classifier chain: the role's explicit candidates (its model
 * and its own fallback chain), then the models that the user's model-oriented
 * fallback chains add, then OMP's built-in rest. A model keeps the place of
 * its first appearance.
 */
export function mergeRoleChain<M extends ModelRef>(
  resolved: ReadonlyArray<{ model: M; explicit: boolean }>,
  configured: readonly M[],
): M[] {
  const seen = new Set<string>();
  const chain: M[] = [];
  const add = (model: M): void => {
    const key = `${model.provider}/${model.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    chain.push(model);
  };
  for (const { model, explicit } of resolved) {
    if (explicit) add(model);
  }
  configured.forEach(add);
  for (const { model, explicit } of resolved) {
    if (!explicit) add(model);
  }
  return chain;
}
