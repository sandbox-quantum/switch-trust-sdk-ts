import * as switchTrust from '../src/index.js';
import { ClaudeAgentSdkGuardrailsPlugin } from '../src/plugins/claude-agent-sdk.js';
import { SwitchTrustGuardrailsError } from '../src/guardrails.js';
import { vi } from 'vitest';

function headersFromCustomHeaders(customHeaders: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of customHeaders.split('\n')) {
    if (!line) continue;
    const idx = line.indexOf(': ');
    headers[line.slice(0, idx)] = line.slice(idx + 2);
  }
  return headers;
}

// ---------------------------------------------------------------------------
// Constructor / validation
// ---------------------------------------------------------------------------

describe('constructor / validation', () => {
  it('partial params raises when only gatewayUrl provided', () => {
    expect(() => new ClaudeAgentSdkGuardrailsPlugin({ gatewayUrl: 'https://gw.example.com' })).toThrow(/gateway_url and api_key are both required/);
  });

  it('throws on conflicting opt-out options', () => {
    expect(() => new ClaudeAgentSdkGuardrailsPlugin({ dangerouslyDisableGuardrails: true, requireGuardrails: true })).toThrow(/Conflicting options/);
  });

  it('dangerouslyDisableGuardrails resolves to requireGuardrails=false', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
      dangerouslyDisableGuardrails: true,
    });
    expect((plugin as any)._requireGuardrails).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// forQuery(): env building
// ---------------------------------------------------------------------------

describe('forQuery()', () => {
  it('builds ANTHROPIC_BASE_URL and ANTHROPIC_CUSTOM_HEADERS', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
      agentId: 'agn_123',
      agentName: 'my-agent',
      policyId: 'pol-1',
    });

    const call = plugin.forQuery({ sessionId: 'sess-1' });

    expect(call.env.ANTHROPIC_BASE_URL).toBe('https://api.switchagents.ai/anthropic');
    const headers = headersFromCustomHeaders(call.env.ANTHROPIC_CUSTOM_HEADERS);
    expect(headers['X-FlintAI-API-Key']).toBe('grl_sk_test');
    expect(headers['X-Guardrails-Policy-Id']).toBe('pol-1');
    expect(headers['X-Agent-Session-Id']).toBe('sess-1');
    expect(headers['X-Agent-Turn-Id']).toBe(call.turnId);
    expect(call.sessionId).toBe('sess-1');
  });

  it('normalizes a trailing slash on gatewayUrl', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai/',
      apiKey: 'grl_sk_test',
    });
    const call = plugin.forQuery();
    expect(call.env.ANTHROPIC_BASE_URL).toBe('https://api.switchagents.ai/anthropic');
  });

  it('mints a fresh turn id on every call', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
    });
    const a = plugin.forQuery();
    const b = plugin.forQuery();
    expect(a.turnId).not.toBe(b.turnId);
  });

  it('generates a session id when omitted', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
    });
    const a = plugin.forQuery();
    const b = plugin.forQuery();
    expect(a.sessionId).toBeTruthy();
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it('rejects a sessionId containing CR/LF', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
    });
    expect(() => plugin.forQuery({ sessionId: 'legit\nX-FlintAI-API-Key: attacker-key' })).toThrow(/CR or LF/);
  });

  it('never touches the real credential', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
    });
    const call = plugin.forQuery();
    expect('ANTHROPIC_API_KEY' in call.env).toBe(false);
    expect('ANTHROPIC_AUTH_TOKEN' in call.env).toBe(false);
  });

  it('neutralizes provider-routing env vars that would bypass the gateway', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
    });
    const call = plugin.forQuery();
    for (const name of [
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_FOUNDRY',
      'CLAUDE_CODE_USE_GATEWAY',
      'CLAUDE_CODE_USE_MANTLE',
      'CLAUDE_CODE_USE_ANTHROPIC_AWS',
      'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ]) {
      expect(call.env[name]).toBe('');
    }
  });

  it('no config and not required returns a passthrough (empty) env', () => {
    const warnSpy = vi.spyOn(console, 'warn');
    switchTrust.init({ provider: 'anthropic', requireGuardrails: false });
    const plugin = new ClaudeAgentSdkGuardrailsPlugin();
    switchTrust.registerPlugin(plugin); // inherits requireGuardrails=false from the client
    const call = plugin.forQuery();
    expect(call.env).toEqual({});
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('not routed through the guardrails proxy'));
  });

  it('no config and required throws', () => {
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({ requireGuardrails: true });
    expect(() => plugin.forQuery()).toThrow(SwitchTrustGuardrailsError);
  });
});

// ---------------------------------------------------------------------------
// onInit / lifecycle
// ---------------------------------------------------------------------------

describe('onInit / lifecycle', () => {
  it('on_init with constructor config attaches config and logs routing', () => {
    const infoSpy = vi.spyOn(console, 'info');
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
    });
    const client = switchTrust.init({ provider: 'anthropic', requireGuardrails: false });
    switchTrust.registerPlugin(plugin);

    expect(client.guardrailsConfig).toBe((plugin as any)._config);
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('will route through'));
  });

  it('onInit rebuilds from client config when constructor had none', () => {
    switchTrust.init({
      provider: 'anthropic',
      gatewayUrl: 'https://api.switchagents.ai',
      apiKey: 'grl_sk_test',
    });
    const plugin = new ClaudeAgentSdkGuardrailsPlugin();
    switchTrust.registerPlugin(plugin);

    const call = plugin.forQuery();
    expect(call.env.ANTHROPIC_BASE_URL).toBe('https://api.switchagents.ai/anthropic');
  });

  it('no config throws when required on init', () => {
    switchTrust.init({ provider: 'anthropic', requireGuardrails: false });
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({ requireGuardrails: true });
    expect(() => switchTrust.registerPlugin(plugin)).toThrow(SwitchTrustGuardrailsError);
  });

  it('inherits requireGuardrails from client on onInit', () => {
    const client = switchTrust.init({ provider: 'anthropic', requireGuardrails: false });
    client.requireGuardrails = true;
    const plugin = new ClaudeAgentSdkGuardrailsPlugin();
    expect(() => switchTrust.registerPlugin(plugin)).toThrow(SwitchTrustGuardrailsError);
  });

  it('constructor requireGuardrails takes precedence over client', () => {
    const client = switchTrust.init({ provider: 'anthropic', requireGuardrails: false });
    client.requireGuardrails = true;
    const warnSpy = vi.spyOn(console, 'warn');
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({ requireGuardrails: false });
    switchTrust.registerPlugin(plugin);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('No guardrails config found'));
  });

  it('emits the audit warning once when opted out', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    switchTrust.init({ provider: 'anthropic', gatewayUrl: 'https://api.switchagents.ai', apiKey: 'grl_sk_test' });
    const plugin = new ClaudeAgentSdkGuardrailsPlugin({ dangerouslyDisableGuardrails: true });
    switchTrust.registerPlugin(plugin);
    const optOutCalls = warn.mock.calls.filter((c) => String(c[0]).includes('SECURITY CONTROL DISABLED'));
    expect(optOutCalls).toHaveLength(1);
    warn.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Env var configuration
// ---------------------------------------------------------------------------

describe('env var configuration', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('reads from SWITCH_TRUST_* env vars', () => {
    vi.stubEnv('SWITCH_TRUST_GATEWAY_URL', 'https://guardrails.env.com');
    vi.stubEnv('SWITCH_TRUST_API_KEY', 'env-api-key');

    const plugin = new ClaudeAgentSdkGuardrailsPlugin();
    const call = plugin.forQuery();
    expect(call.env.ANTHROPIC_BASE_URL).toBe('https://guardrails.env.com/anthropic');
    const headers = headersFromCustomHeaders(call.env.ANTHROPIC_CUSTOM_HEADERS);
    expect(headers['X-FlintAI-API-Key']).toBe('env-api-key');
  });
});

// ---------------------------------------------------------------------------
// detectBlock
// ---------------------------------------------------------------------------

describe('detectBlock', () => {
  const body = JSON.stringify({
    code: 'GUARDRAIL_BLOCKED',
    error: 'Blocked by SandboxAQ Guardrail Service [test-policy]\n\nFindings:\n- [Medium] Secret (AWS Access Key) detected\n',
    findings: [{ category: 'secret', severity: 'medium', message: 'Secret (AWS Access Key) detected' }],
    policy_id: 'pol-123',
    policy_name: 'test-policy',
  });
  const resultText = `API Error: 400 ${body}`;

  it.each([
    ['result message', { type: 'result', is_error: true, api_error_status: 400, result: resultText }],
    ['thrown Error', new Error(`Claude Code returned an error result: ${resultText}`)],
    ['text', resultText],
  ])('parses the gateway body from a %s', (_label, source) => {
    const block = ClaudeAgentSdkGuardrailsPlugin.detectBlock(source);
    expect(block).not.toBeNull();
    expect(block?.policyId).toBe('pol-123');
    expect(block?.policyName).toBe('test-policy');
    expect(block?.findings).toEqual([{ category: 'secret', severity: 'medium', message: 'Secret (AWS Access Key) detected' }]);
    expect(block?.message.startsWith('Blocked by SandboxAQ Guardrail Service')).toBe(true);
  });

  it.each([
    ['not an error', { is_error: false, result: resultText }],
    ['other API error', { is_error: true, result: 'API Error: 529 Overloaded' }],
    ['Anthropic 400', new Error('Claude Code returned an error result: API Error: 400 {"type":"error","error":{"type":"invalid_request_error"}}')],
    ['mentions the code only', { is_error: true, result: 'The gateway may answer GUARDRAIL_BLOCKED when it blocks.' }],
    ['unparseable body', 'API Error: 400 GUARDRAIL_BLOCKED {not json'],
    ['null', null],
    ['number', 42],
  ])('returns null for %s', (_label, source) => {
    expect(ClaudeAgentSdkGuardrailsPlugin.detectBlock(source)).toBeNull();
  });

  it('tolerates a body without findings or policy', () => {
    const block = ClaudeAgentSdkGuardrailsPlugin.detectBlock('API Error: 400 {"code":"GUARDRAIL_BLOCKED","error":"Blocked"}');
    expect(block).toEqual({ policyId: null, policyName: null, findings: [], message: 'Blocked' });
  });
});

describe('detectBlock with assistant messages', () => {
  const resultText = 'API Error: 400 {"code":"GUARDRAIL_BLOCKED","error":"Blocked","findings":[],"policy_id":"p1","policy_name":"test-policy"}';
  const assistant = (...content: unknown[]) => ({ type: 'assistant', message: { role: 'assistant', content }, error: 'invalid_request' });

  it('reads the API error text from an assistant message', () => {
    const block = ClaudeAgentSdkGuardrailsPlugin.detectBlock(assistant({ type: 'text', text: resultText }));
    expect(block?.policyName).toBe('test-policy');
  });

  it.each([
    ['normal reply', assistant({ type: 'text', text: 'Here are your expenses.' })],
    ['tool use only', assistant({ type: 'tool_use', id: 't1', name: 'add_expense', input: {} })],
    ['empty', assistant()],
  ])('returns null for a %s', (_label, message) => {
    expect(ClaudeAgentSdkGuardrailsPlugin.detectBlock(message)).toBeNull();
  });
});
