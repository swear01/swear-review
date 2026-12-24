import path from 'node:path';
import { z } from 'zod';

/**
 * Central configuration schema. The ONLY configuration source for Swear Review.
 * Target repositories never carry any configuration file.
 */

const OCR_VERSION = '1.14.11';

export const ReviewEngineSchema = z.enum(['ocr', 'pi']);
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
    /** Review engine: Alibaba OCR, or Pi agents that read the checkout. */
    engine: ReviewEngineSchema.default('ocr'),
    triggers: TriggerSchema.default({ ...TRIGGER_DEFAULTS }),
  })
  .default({ auto: true, default_mode: 'full', review_drafts: false, engine: 'ocr', triggers: { ...TRIGGER_DEFAULTS } });

/** `ocr review --effort` presets and their review rounds. */
const OCR_EFFORT_ROUNDS = { low: 1, medium: 2, high: 3 } as const;
export type OcrEffort = keyof typeof OCR_EFFORT_ROUNDS;

const OcrConfigSchema = z
  .object({
    /** Pinned OCR release. Do not change without contract tests. */
    version: z.string().default(OCR_VERSION),
    /** Fixed OCR concurrency. No adaptive fallback. */
    concurrency: z.number().int().min(1).default(16),
    /** OCR binary name/path. Defaults to `ocr` on PATH. */
    binary: z.string().default('ocr'),
    /** Removed: OCR 1.13.8+ has no `--tools`. Fail loudly instead of silently ignoring it. */
    tools_file: z.never({ error: 'ocr.tools_file was removed: OCR 1.13.8+ no longer supports --tools; delete the key' }).optional(),
    /** Per-task timeout in minutes passed to `ocr review --timeout`. */
    timeout_minutes: z.number().int().min(1).default(15),
    /** Passed to `ocr review --effort`; unset = OCR default (medium). */
    effort: z.enum(['low', 'medium', 'high']).optional(),
    /** Overall process kill timeout in minutes (guard against hangs). */
    hard_timeout_minutes: z.number().int().min(1).default(45),
    /** Extra env vars passed to the OCR process (no secrets here). */
    extra_env: z.record(z.string(), z.string()).default({}),
  })
  .superRefine((ocr, ctx) => {
    // OCR's per-task deadline is --timeout x review rounds; at or past the hard kill, the whole job dies instead.
    const deadline = ocr.timeout_minutes * OCR_EFFORT_ROUNDS[ocr.effort ?? 'medium'];
    if (deadline >= ocr.hard_timeout_minutes) {
      ctx.addIssue({ code: 'custom', path: ['hard_timeout_minutes'], message: `hard_timeout_minutes must exceed OCR's per-task deadline (timeout_minutes x review rounds = ${deadline})` });
    }
  })
  .default({ version: OCR_VERSION, concurrency: 16, binary: 'ocr', timeout_minutes: 15, hard_timeout_minutes: 45, extra_env: {} });

const RESERVED_REQUEST_KEYS = ['model', 'messages', 'tools', 'stream', 'max_tokens'];
const PI_DEFAULTS = { find_seconds: 240, verify_seconds: 75, split: 1, no_thinking_params: [{ thinking: { type: 'disabled' } }] as Record<string, unknown>[] };

const PiConfigSchema = z
  .object({
    /** Soft time limit of each finding pass; a pass answers at most about two minutes later. */
    find_seconds: z.number().int().min(30).max(1800).default(PI_DEFAULTS.find_seconds),
    /** Soft time limit for checking one finding. */
    verify_seconds: z.number().int().min(20).max(600).default(PI_DEFAULTS.verify_seconds),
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

const LlmConfigSchema = z
  .object({
    url: z.string().default('https://opencode.ai/zen/go/v1/chat/completions'),
    model: z.string().default('deepseek-v4-flash'),
    use_anthropic: z.boolean().default(false),
    chatgpt_fallback: z.object({
      auth_dir: z.string().refine((value) => path.isAbsolute(value), 'ChatGPT auth_dir must be an absolute path'),
      model: z.string().trim().min(1).optional(),
    }).optional(),
  })
  .default({ url: 'https://opencode.ai/zen/go/v1/chat/completions', model: 'deepseek-v4-flash', use_anthropic: false });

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
  review: z.object({ auto: z.boolean().optional(), engine: ReviewEngineSchema.optional() }).optional(),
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
    ocr: OcrConfigSchema,
    pi: PiConfigSchema,
    llm: LlmConfigSchema,
    publication: PublicationConfigSchema,
    workers: WorkersConfigSchema,
    security: SecurityConfigSchema,
    gate: GateConfigSchema,
    repositories: z.record(z.string(), RepoOverrideSchema).default({}),
  })
  .superRefine((config, ctx) => {
    if (config.llm.use_anthropic && [config.review.engine, ...Object.values(config.repositories).map((r) => r.review?.engine)].includes('pi')) {
      ctx.addIssue({ code: 'custom', path: ['llm', 'use_anthropic'], message: 'the pi engine needs a chat-completions endpoint; set use_anthropic to false' });
    }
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
    review: { auto: true, default_mode: 'full' as const, review_drafts: false, engine: 'ocr' as const, triggers: { ...TRIGGER_DEFAULTS } },
    ocr: { version: OCR_VERSION, concurrency: 16, binary: 'ocr', timeout_minutes: 15, hard_timeout_minutes: 45, extra_env: {} },
    pi: structuredClone(PI_DEFAULTS),
    llm: { url: 'https://opencode.ai/zen/go/v1/chat/completions', model: 'deepseek-v4-flash', use_anthropic: false },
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
