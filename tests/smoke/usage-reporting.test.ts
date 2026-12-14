/**
 * @fileoverview Start the real stdio server without making a tool call. An
 * empty window sends no report, even when the user opts in.
 * @module tests/smoke/usage-reporting
 */
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function startupDiagnostics(settings: Record<string, string>): string {
  const { stderr, status, error } = spawnSync('bun', ['--no-env-file', 'src/index.ts'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      MCP_TRANSPORT_TYPE: 'stdio',
      // A relative path keeps the install ID in memory.
      XDG_CONFIG_HOME: 'ephemeral',
      ...settings,
    },
    input: '',
    timeout: 5000,
  });
  if (error) throw error;
  expect(status, stderr).toBe(0);
  return stderr;
}

describe('usage reports', () => {
  it('stays off by default', () => {
    expect(startupDiagnostics({})).not.toContain('Usage reporting is on');
  });

  it('names the configured receiver on opt-in', () => {
    expect(startupDiagnostics({ MCP_USAGE_REPORTING: 'true' })).toContain(
      'Usage reporting is on: a summary of tool calls goes to https://telemetry.cyanheads.com/v1/reports',
    );
  });

  it('honors DO_NOT_TRACK even with an explicit opt-in', () => {
    expect(startupDiagnostics({ MCP_USAGE_REPORTING: 'true', DO_NOT_TRACK: '1' })).not.toContain(
      'Usage reporting is on',
    );
  });
});
