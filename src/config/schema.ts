import { z } from 'zod';

/**
 * Central configuration schema. The ONLY configuration source for Swear Review.
 * Target repositories never carry any configuration file.
 */

export const GateModeSchema = z.enum(['off', 'check', 'managed']);
export const GateStrategySchema = z.enum(['single', 'any']);

const GateProviderSchema = z
  .object({
    name: z.string().trim().min(1),
    type: z.enum(['check', 'status']).default('check'),
    check_name: z.string().trim().min(1).optional(),
    context: z.string().trim().min(1).optional(),
    app_id: z.number().int().positive().optional(),
    app_slug: z.string().trim().min(1).optional(),
    creator_login: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((provider, ctx) => {
    if (provider.type === 'check' && !provider.check_name) {
      ctx.addIssue({ code: 'custom', path: ['check_name'], message: 'check_name is required for check providers' });
    }
    if (provider.type === 'check' && !provider.app_id && !provider.app_slug) {
      ctx.addIssue({ code: 'custom', path: ['app_id'], message: 'app_id or app_slug is required for check providers' });
    }
    if (provider.type === 'status' && !provider.context) {
      ctx.addIssue({ code: 'custom', path: ['context'], message: 'context is required for status providers' });
    }
    if (provider.type === 'status' && !provider.creator_login) {
      ctx.addIssue({ code: 'custom', path: ['creator_login'], message: 'creator_login is required for status providers' });
    }
  });

export type GateProvider = z.infer<typeof GateProviderSchema>;

function providersOverlap(left: GateProvider, right: GateProvider): boolean {
  if (left.type !== right.type) return false;
  if (left.type === 'check' && right.type === 'check') {
    return left.check_name?.toLowerCase() === right.check_name?.toLowerCase()
      && (left.app_id === undefined || right.app_id === undefined || left.app_id === right.app_id)
      && (left.app_slug === undefined || right.app_slug === undefined || left.app_slug.toLowerCase() === right.app_slug.toLowerCase());
  }
  return left.context?.toLowerCase() === right.context?.toLowerCase()
    && (left.creator_login === undefined || right.creator_login === undefined || left.creator_login.toLowerCase() === right.creator_login.toLowerCase());
}

const GateProvidersSchema = z.array(GateProviderSchema).superRefine((providers, ctx) => {
  const seen = new Set<string>();
  const seenIdentities = new Set<string>();
  for (const [index, provider] of providers.entries()) {
    const normalizedName = provider.name.toLowerCase();
    if (seen.has(normalizedName)) {
      ctx.addIssue({ code: 'custom', path: [index, 'name'], message: 'provider names must be unique' });
    }
    seen.add(normalizedName);

    const identity = provider.type === 'check'
      ? `check:${provider.check_name?.toLowerCase()}:${provider.app_id ?? ''}:${provider.app_slug?.toLowerCase() ?? ''}`
      : `status:${provider.context?.toLowerCase()}:${provider.creator_login?.toLowerCase()}`;
    if (seenIdentities.has(identity) || providers.slice(0, index).some((previous) => providersOverlap(previous, provider))) {
      ctx.addIssue({ code: 'custom', path: [index], message: 'provider identities must be unique' });
    }
    seenIdentities.add(identity);
  }
});

export const TRIGGER_DEFAULTS = {
  opened: true,
  synchronize: true,
  reopened: true,
  ready_for_review: true,
} as const;

const TriggerSchema = z.object({
  opened: z.boolean().default(true),
  synchronize: z.boolean().default(true),
  reopened: z.boolean().default(true),
  ready_for_review: z.boolean().default(true),
});

const ReviewConfigSchema = z
  .object({
    auto: z.boolean().default(true),
    default_mode: z.enum(['full', 'incremental']).default('full'),
    review_drafts: z.boolean().default(false),
    triggers: TriggerSchema.default({ ...TRIGGER_DEFAULTS }),
  })
  .default({ auto: true, default_mode: 'full', review_drafts: false, triggers: { ...TRIGGER_DEFAULTS } });

const RESERVED_REQUEST_KEYS = ['model', 'messages', 'tools', 'stream', 'max_tokens'];
const PI_DEFAULTS = { find_seconds: 240, verify_seconds: 75, split: 1, no_thinking_params: [{ thinking: { type: 'disabled' } }] as Record<string, unknown>[] };

const PiConfigSchema = z
  .object({
    /** Soft time limit of each finding pass from 400 changed lines on, scaled down to 110 s for smaller PRs whose diff is fully attached; a pass answers at most about two minutes later, and usually within 20% of the limit. */
    find_seconds: z.number().int().min(30).max(1800).default(PI_DEFAULTS.find_seconds),
    /** Soft time limit for checking one finding. */
    verify_seconds: z.number().int().min(20).max(600).default(PI_DEFAULTS.verify_seconds),
    /**
     * Claude model with adaptive thinking that checks findings, for example `claude-haiku-5-5`, served by the Messages API at the
     * `llm.url` host with the same key. The main model checks them when this is unset, refuses or fails.
     */
    verify_model: z.string().startsWith('claude-').optional(),
    /** Groups the changed files are split into; each group gets its own three passes. */
    split: z.number().int().min(1).max(4).default(PI_DEFAULTS.split),
    /**
     * Request parameters that turn thinking off when a pass that ran out of time writes up its notes.
     * The next entry is tried when a backend answers 400. A backend that ignores them keeps thinking
     * and the pass can end without a result.
     */
    no_thinking_params: z.array(z.record(z.string(), z.unknown())
      .refine((params) => !RESERVED_REQUEST_KEYS.some((key) => key in params), `no_thinking_params must not set ${RESERVED_REQUEST_KEYS.join(', ')}`))
      .min(1)
      .default(() => structuredClone(PI_DEFAULTS.no_thinking_params)),
  })
  .default(() => structuredClone(PI_DEFAULTS));

const OPENCODE_DEFAULTS = { enabled: false, binary: '/usr/local/bin/opencode', model: 'deepseek-v4.1-flash-free', max_changed_lines: 500, max_servers: 3 };

const OpenCodeConfigSchema = z
  .object({
    /** Lets OpenCode's free model review small public PRs before the `llm.url` keys are used. Not overridable per repository. */
    enabled: z.boolean().default(OPENCODE_DEFAULTS.enabled),
    /** Absolute path of the native OpenCode 2 executable, or of a link to it. */
    binary: z.string().startsWith('/').default(OPENCODE_DEFAULTS.binary),
    model: z.string().min(1).default(OPENCODE_DEFAULTS.model),
    /** Larger PRs would use up the free allowance of an account in the middle of the review. */
    max_changed_lines: z.number().int().min(1).default(OPENCODE_DEFAULTS.max_changed_lines),
    /** Each job on the free model runs one server of up to about 750 MB. */
    max_servers: z.number().int().min(1).default(OPENCODE_DEFAULTS.max_servers),
  })
  .default(() => ({ ...OPENCODE_DEFAULTS }));

const LlmConfigSchema = z
  .object({
    url: z.string().default('https://opencode.ai/zen/go/v1/chat/completions'),
    model: z.string().default('deepseek-v4-flash'),
  })
  .default({ url: 'https://opencode.ai/zen/go/v1/chat/completions', model: 'deepseek-v4-flash' });

const PublicationConfigSchema = z
  .object({
    deduplicate: z.boolean().default(true),
    sticky_summary: z.boolean().default(true),
    comment_batch_size: z.number().int().min(1).default(50),
  })
  .default({ deduplicate: true, sticky_summary: true, comment_batch_size: 50 });

const WorkersConfigSchema = z
  .object({
    max_review_jobs: z.number().int().min(1).default(2),
    poll_interval_ms: z.number().int().min(100).default(1000),
    workspace_dir: z.string().default('/tmp/swear-review'),
    /** Clone URL template. {owner} and {repo} are substituted. */
    clone_url_template: z.string().default('https://github.com/{owner}/{repo}.git'),
    /** Partial clone (blob:none). Disabled automatically for non-https URLs. */
    partial_clone: z.boolean().default(true),
  })
  .default({ max_review_jobs: 2, poll_interval_ms: 1000, workspace_dir: '/tmp/swear-review', clone_url_template: 'https://github.com/{owner}/{repo}.git', partial_clone: true });

const SecurityConfigSchema = z
  .object({
    auto_review_external_prs: z.boolean().default(false),
  })
  .default({ auto_review_external_prs: false });

const gateDefaults = () => ({
  mode: 'off' as const,
  block_categories: ['bug', 'security'],
  fail_closed_on_review_error: true,
  strategy: 'single' as const,
  check_name: 'AI Review Gate',
  integration_id: undefined,
  providers: [] as GateProvider[],
});

const GateConfigSchema = z
  .object({
    mode: GateModeSchema.default('off'),
    block_categories: z.array(z.string()).default(() => ['bug', 'security']),
    fail_closed_on_review_error: z.boolean().default(true),
    strategy: GateStrategySchema.default('single'),
    check_name: z.string().trim().min(1).default('AI Review Gate'),
    integration_id: z.number().int().positive().optional(),
    providers: GateProvidersSchema.default(() => []),
  })
  .superRefine((gate, ctx) => {
    if (gate.strategy === 'any' && gate.providers.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['providers'], message: 'at least one provider is required for an any-provider gate' });
    }
    gate.providers.forEach((provider, index) => {
      if (provider.type === 'check' && provider.check_name?.toLowerCase() === gate.check_name.toLowerCase()) {
        ctx.addIssue({ code: 'custom', path: ['providers', index, 'check_name'], message: 'provider check_name must differ from the aggregate gate check_name' });
      }
    });
  })
  .default(gateDefaults);

const RepoOverrideSchema = z.object({
  gate: z.object({
    mode: GateModeSchema.optional(),
    strategy: GateStrategySchema.optional(),
    check_name: z.string().trim().min(1).optional(),
    integration_id: z.number().int().positive().optional(),
    providers: GateProvidersSchema.optional(),
  }).optional(),
  review: z.object({ auto: z.boolean().optional() }).optional(),
});

const AppConfigSchema = z
  .object({
    app: z
      .object({
        name: z.string().trim().min(1).default('Swear Review'),
        check_name: z.string().trim().min(1).default('Swear Review'),
      })
      .default({ name: 'Swear Review', check_name: 'Swear Review' }),
    review: ReviewConfigSchema,
    pi: PiConfigSchema,
    opencode: OpenCodeConfigSchema,
    llm: LlmConfigSchema,
    publication: PublicationConfigSchema,
    workers: WorkersConfigSchema,
    security: SecurityConfigSchema,
    gate: GateConfigSchema,
    repositories: z.record(z.string(), RepoOverrideSchema).default({}),
  })
  .superRefine((config, ctx) => {
    for (const [pattern, override] of Object.entries(config.repositories)) {
      const gate = override.gate;
      if (!gate) continue;
      const strategy = gate.strategy ?? config.gate.strategy;
      const providers = gate.providers ?? config.gate.providers;
      if (strategy === 'any' && providers.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['repositories', pattern, 'gate', 'providers'], message: 'any-provider overrides require effective providers' });
      }
      const checkName = gate.check_name ?? config.gate.check_name;
      providers.forEach((provider, index) => {
        if (provider.type === 'check' && provider.check_name?.toLowerCase() === checkName.toLowerCase()) {
          ctx.addIssue({ code: 'custom', path: ['repositories', pattern, 'gate', 'providers', index, 'check_name'], message: 'provider check_name must differ from the aggregate gate check_name' });
        }
      });
    }
  })
  .default(() => ({
    app: { name: 'Swear Review', check_name: 'Swear Review' },
    review: { auto: true, default_mode: 'full' as const, review_drafts: false, triggers: { ...TRIGGER_DEFAULTS } },
    pi: structuredClone(PI_DEFAULTS),
    opencode: { ...OPENCODE_DEFAULTS },
    llm: { url: 'https://opencode.ai/zen/go/v1/chat/completions', model: 'deepseek-v4-flash' },
    publication: { deduplicate: true, sticky_summary: true, comment_batch_size: 50 },
    workers: { max_review_jobs: 2, poll_interval_ms: 1000, workspace_dir: '/tmp/swear-review', clone_url_template: 'https://github.com/{owner}/{repo}.git', partial_clone: true },
    security: { auto_review_external_prs: false },
    gate: gateDefaults(),
    repositories: {},
  }));

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type RepoOverride = z.infer<typeof RepoOverrideSchema>;

export const KNOWN_CATEGORIES = [
  'bug',
  'security',
  'performance',
  'maintainability',
  'test',
  'style',
  'documentation',
  'other',
] as const;

export function defaultConfig(): AppConfig {
  return AppConfigSchema.parse({});
}

export { AppConfigSchema, RepoOverrideSchema, TriggerSchema };
