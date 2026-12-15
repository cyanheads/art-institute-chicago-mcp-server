/**
 * @fileoverview Tool limit validation and disclosure of capped requests.
 * @module mcp-server/tools/result-limit
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { numberInput, PAGE_MAX } from '@/services/aic/aic-text.js';

const clamps = createCounter(
  'mcp.aic.limit.clamped',
  'Requested limits reduced to the served cap',
  '{clamp}',
);

/**
 * A whole number from `minimum` up, with no upper bound. Zod's int() also imposes a
 * safe-integer ceiling, which would reject a request that is only over a cap or past the end.
 */
export function wholeNumber(minimum: number) {
  return z
    .number()
    .check(({ value, issues }) => {
      if (Number.isInteger(value)) return;
      issues.push({ code: 'invalid_type', expected: 'int', format: 'safeint', input: value });
    })
    .min(minimum);
}

/** Resolve the advertised maximum and validation together when server config is available. */
export function limitInput(defaultLimit: number, minimum = 1, cap = PAGE_MAX) {
  return z.lazy(() => {
    const integer = wholeNumber(minimum);
    const limit = getServerConfig().clampLimits ? integer : integer.max(cap);
    return numberInput(limit.meta({ type: 'integer' }).default(defaultLimit));
  });
}

/** Record a served clamp once, alongside its notice on both output surfaces. */
export function clampNotice(
  ctx: Context,
  tool: string,
  requested: number,
  applied: number,
): string[] {
  if (requested <= applied) return [];
  ctx.log.info('Clamped requested limit', { tool, requested, applied });
  clamps.add(1, { [ATTR_MCP_TOOL_NAME]: tool });
  return [
    applied === PAGE_MAX
      ? `Applied limit ${applied} to requested limit ${requested}; keep the same requested limit on subsequent pages.`
      : `Applied limit ${applied} to requested limit ${requested}.`,
  ];
}
