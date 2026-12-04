/**
 * Cost estimates from token counts. Nova never fetches prices; they come from the
 * operator's NOVA_PRICING setting, so the figures are only as current as that setting.
 */

/**
 * @param {string|undefined} raw JSON object: { "<model id>": { "input": n, "output": n } }, prices per 1M tokens
 * @returns {Record<string, { input: number, output: number }>}
 */
export function parsePricing(raw) {
  if (!raw) return {};
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error('NOVA_PRICING must be JSON, e.g. {"gpt-4o-mini":{"input":0.15,"output":0.6}}.');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('NOVA_PRICING must be a JSON object keyed by model id.');
  }
  const out = {};
  for (const [model, p] of Object.entries(obj)) {
    const input = Number(p?.input);
    const output = Number(p?.output);
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
      throw new Error(`NOVA_PRICING: "${model}" needs non-negative "input" and "output" prices per million tokens.`);
    }
    out[model] = { input, output };
  }
  return out;
}

/** Three-letter currency code, default USD. */
export function parseCurrency(raw) {
  const code = (raw || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new Error('NOVA_PRICING_CURRENCY must be a three-letter code such as USD or EUR.');
  return code;
}

/**
 * Estimated cost in the configured currency, or null when the model has no price set.
 * Missing token counts count as zero (the provider did not report them).
 */
export function costOf(prices, model, inputTokens, outputTokens) {
  const p = prices[model];
  if (!p) return null;
  return ((inputTokens ?? 0) * p.input + (outputTokens ?? 0) * p.output) / 1_000_000;
}
