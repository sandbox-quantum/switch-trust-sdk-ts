import { randomUUID } from 'node:crypto';
import { SwitchTrustPlugin } from './index.js';
import { validateAndBuildConfig, resolveOnInit, effectiveRequireGuardrails } from './provider-base.js';
import type { SwitchTrustClient } from '../core.js';
import { SwitchTrustGuardrailsError, warnGuardrailsDisabled, type GuardrailsConfig } from '../guardrails.js';

export interface ClaudeAgentSdkGuardrailsOptions {
  gatewayUrl?: string | null;
  apiKey?: string | null;
  policyId?: string | null;
  agentName?: string | null;
  agentId?: string | null;
  requireGuardrails?: boolean | null;
  /** Greppable opt-out; same as requireGuardrails: false. Not with requireGuardrails: true. */
  dangerouslyDisableGuardrails?: boolean;
  allowInsecureGateway?: boolean;
  loadDotenv?: boolean | string;
}

export interface ClaudeAgentSdkCallOptions {
  /** Caller-supplied session id; if omitted, a fresh one is generated for this call. */
  sessionId?: string | null;
}

export interface ClaudeAgentSdkCall {
  /** Merge into options.env — e.g. `{ ...process.env, ...call.env }`. */
  readonly env: Record<string, string>;
  readonly turnId: string;
  readonly sessionId: string;
}

/** The guardrails gateway's block response, recovered from a failed `query()`. */
export interface GuardrailBlock {
  readonly policyId: string | null;
  readonly policyName: string | null;
  readonly findings: ReadonlyArray<Record<string, unknown>>;
  readonly message: string;
}

const GUARDRAIL_BLOCKED_CODE = 'GUARDRAIL_BLOCKED';

function firstJsonObject(text: string): Record<string, unknown> | null {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1));
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // keep shrinking the candidate
      }
    }
  }
  return null;
}

/**
 * Routes a Claude Agent SDK one-shot `query()` call through the Switch Trust
 * guardrails proxy, tagging it with the agent's identity and a fresh turn/session
 * id, via `ANTHROPIC_BASE_URL` and `ANTHROPIC_CUSTOM_HEADERS` env vars.
 *
 * The Claude Agent SDK spawns the `claude` CLI as a subprocess and exposes no
 * header/fetch override — `ANTHROPIC_CUSTOM_HEADERS` (read once, at subprocess
 * startup) is the only lever available. That's exactly right for `query()`: one
 * call spawns one subprocess for exactly one turn, so a header set fixed for
 * that subprocess's lifetime needs no further tracking. It does NOT support a
 * long-lived, multi-turn subprocess (Python's `ClaudeSDKClient`, or TS's
 * streaming-input `query()`) — a future plugin version will cover that case.
 *
 * ```ts
 * import { query } from '@anthropic-ai/claude-agent-sdk';
 *
 * const plugin = new ClaudeAgentSdkGuardrailsPlugin({ gatewayUrl, apiKey, agentName });
 * // Once per user message; reuse the same sessionId for the whole conversation.
 * const call = plugin.forQuery({ sessionId: conversationId });
 * for await (const message of query({
 *   prompt: userMessage,
 *   options: { env: { ...process.env, ...call.env } }, // must spread process.env — TS replaces, doesn't merge
 * })) {
 *   // handle message
 * }
 * ```
 *
 * The returned `env` also clears `CLAUDE_CODE_USE_VERTEX`/`_BEDROCK`/`_FOUNDRY`/
 * `_GATEWAY`/`_MANTLE`/`_ANTHROPIC_AWS`/`_ANTHROPIC_GOOGLE_CLOUD` and
 * `CLAUDE_CODE_OAUTH_TOKEN`. If any of these is inherited from the host process,
 * the CLI routes to that provider and ignores `ANTHROPIC_BASE_URL`, silently
 * skipping guardrails.
 *
 * A blocked prompt fails the `query()` call: the CLI yields an assistant message
 * whose text is `"API Error: 400 {...}"` with the gateway's JSON block response,
 * then a result message (`is_error: true`) with the same text, then `query()`
 * throws an `Error` carrying it. Pass any of them to `detectBlock()` to get the
 * policy and findings:
 *
 * ```ts
 * try {
 *   for await (const message of query({ prompt, options })) {
 *     if (ClaudeAgentSdkGuardrailsPlugin.detectBlock(message)) continue; // don't show the raw error text
 *     ...
 *   }
 * } catch (error) {
 *   const block = ClaudeAgentSdkGuardrailsPlugin.detectBlock(error);
 *   if (block === null) throw error;
 *   // block.policyName, block.findings
 * }
 * ```
 */
export class ClaudeAgentSdkGuardrailsPlugin extends SwitchTrustPlugin {
  override name = 'claude-agent-sdk-guardrails';
  private static readonly _PROVIDER = 'anthropic' as const;

  // Cleared to '' in the returned env: if inherited from the host process, any of
  // these makes the CLI ignore ANTHROPIC_BASE_URL and bypass the gateway.
  private static readonly _PROVIDER_ROUTING_ENV_VARS = [
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_GATEWAY',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
    'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
    'CLAUDE_CODE_OAUTH_TOKEN',
  ] as const;

  // ANTHROPIC_CUSTOM_HEADERS is a hand-built "Name: value\n"-joined blob, not
  // parsed by an HTTP client that would reject bad header values — so a
  // sessionId containing CR/LF could inject arbitrary header lines.
  private static readonly _INVALID_SESSION_ID_CHARS = /[\r\n]/;

  private _config: GuardrailsConfig | null;
  private _configFromConstructor: boolean;
  private _requireGuardrails: boolean | null;

  constructor(opts?: ClaudeAgentSdkGuardrailsOptions) {
    super();
    if (opts?.dangerouslyDisableGuardrails === true) {
      if (opts.requireGuardrails === true) {
        throw new Error('Conflicting options: dangerouslyDisableGuardrails: true cannot be combined with requireGuardrails: true.');
      }
      this._requireGuardrails = false;
    } else {
      this._requireGuardrails = opts?.requireGuardrails ?? null;
    }

    const [config, fromConstructor] = validateAndBuildConfig({
      gatewayUrl: opts?.gatewayUrl,
      apiKey: opts?.apiKey,
      provider: ClaudeAgentSdkGuardrailsPlugin._PROVIDER,
      policyId: opts?.policyId,
      agentName: opts?.agentName,
      agentId: opts?.agentId,
      allowInsecureGateway: opts?.allowInsecureGateway,
      loadDotenv: opts?.loadDotenv,
    });
    this._config = config;
    this._configFromConstructor = fromConstructor;
  }

  override onInit(client: SwitchTrustClient): void {
    if (this._requireGuardrails == null) {
      this._requireGuardrails = client.requireGuardrails;
    }
    this._config = resolveOnInit(client, this._config, this._configFromConstructor, this._requireGuardrails ?? true);
    if (!effectiveRequireGuardrails(this._requireGuardrails)) {
      warnGuardrailsDisabled('ClaudeAgentSdkGuardrailsPlugin', this._config);
    }
  }

  /** Build the env overrides for one `query()` call. One call = one turn. */
  forQuery(opts?: ClaudeAgentSdkCallOptions): ClaudeAgentSdkCall {
    const requireGuardrails = effectiveRequireGuardrails(this._requireGuardrails);
    const turnId = randomUUID();
    const sessionId = opts?.sessionId ?? randomUUID();
    if (ClaudeAgentSdkGuardrailsPlugin._INVALID_SESSION_ID_CHARS.test(sessionId)) {
      throw new Error('sessionId must not contain CR or LF characters.');
    }

    if (!this._config) {
      if (requireGuardrails) {
        throw new SwitchTrustGuardrailsError(
          'Guardrails configuration is required but no config was found. ' + 'Pass gatewayUrl and apiKey to the plugin constructor or to switchTrust.init().'
        );
      }
      console.warn('switch-trust-sdk-ts: no guardrails config found; Claude Agent SDK traffic is not routed through the guardrails proxy.');
      return { env: {}, turnId, sessionId };
    }

    const headers: Record<string, string> = {
      ...this._config.headers,
      'X-Agent-Session-Id': sessionId,
      'X-Agent-Turn-Id': turnId,
    };
    const customHeaders = Object.entries(headers)
      .map(([name, value]) => `${name}: ${value}`)
      .join('\n');

    const env: Record<string, string> = {
      ANTHROPIC_BASE_URL: this._config.baseUrl,
      ANTHROPIC_CUSTOM_HEADERS: customHeaders,
    };
    for (const name of ClaudeAgentSdkGuardrailsPlugin._PROVIDER_ROUTING_ENV_VARS) {
      env[name] = '';
    }

    return {
      env,
      turnId,
      sessionId,
    };
  }

  /**
   * Return the guardrails block behind a failed `query()`, or null. `source` is
   * the assistant message carrying the CLI's `"API Error: ..."` text, the result
   * message (`is_error: true`), the `Error` that `query()` throws, or their text. Only the gateway's own JSON body (`"code": "GUARDRAIL_BLOCKED"`)
   * counts, so other failures — or a reply that merely mentions the code — return null.
   */
  static detectBlock(source: unknown): GuardrailBlock | null {
    let text: string | null = null;
    if (typeof source === 'string') {
      text = source;
    } else if (source !== null && typeof source === 'object') {
      const record = source as { is_error?: unknown; result?: unknown; message?: { content?: unknown } };
      if (record.is_error === false) return null;
      const content = record.message?.content;
      if (Array.isArray(content)) {
        text = content
          .map((block: unknown) => (block as { text?: unknown } | null)?.text)
          .filter((t): t is string => typeof t === 'string')
          .join('\n');
      } else if (typeof record.result === 'string') {
        text = record.result;
      } else if (source instanceof Error) {
        text = source.message;
      }
    }
    if (text === null || !text.includes(GUARDRAIL_BLOCKED_CODE)) return null;

    const body = firstJsonObject(text);
    if (body === null || body.code !== GUARDRAIL_BLOCKED_CODE) return null;
    const asString = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    return {
      policyId: asString(body.policy_id),
      policyName: asString(body.policy_name),
      findings: Array.isArray(body.findings) ? (body.findings as Record<string, unknown>[]) : [],
      message: asString(body.error) || text,
    };
  }
}
