import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildModelRegistry } from '../plugin/model-registry.js'
import { buildModelRequestFields } from '../plugin/model-request-fields.js'
import { resetModelCatalog, resolveKiroModel } from '../plugin/models.js'
import { getEffectiveEffort } from '../plugin/request-fields-profile.js'
import { withCatalog } from './helpers/catalog.js'

/** Request fields and variants per model, with and without the account catalog. */
const FIXTURE = JSON.parse(
  readFileSync(join(import.meta.dir, 'fixtures', 'kiro-catalog.json'), 'utf8')
)

function blockFor(
  kiroModel: string,
  effort: string | undefined,
  off: boolean,
  maxTokens: number | undefined
) {
  const effective = off ? undefined : getEffectiveEffort(kiroModel, !!effort, effort as any)
  return buildModelRequestFields(kiroModel, effective, off, maxTokens)
}

function assertVariants(expected: Record<string, string[]>): void {
  const registry = buildModelRegistry() as Record<string, any>
  expect(Object.keys(registry).sort()).toEqual(Object.keys(expected).sort())
  for (const [id, levels] of Object.entries(expected)) {
    expect({ id, levels: Object.keys(registry[id]?.variants ?? {}) }).toEqual({ id, levels })
  }
}

function assertBlocks(expected: Record<string, string | undefined>): void {
  for (const [key, want] of Object.entries(expected)) {
    const [id, effort, off, max] = key.split('|')
    const value = blockFor(
      resolveKiroModel(id!),
      effort === 'default' ? undefined : effort,
      off === 'off',
      max === 'none' ? undefined : Number(max)
    )
    if (want === undefined) {
      expect({ key, block: value }).toEqual({ key, block: undefined })
    } else {
      expect({ key, block: JSON.stringify(value) }).toEqual({ key, block: want })
    }
  }
}

beforeEach(() => {
  resetModelCatalog()
})

afterEach(() => {
  resetModelCatalog()
})

const EXPECTED_VARIANTS_NOCATALOG: Record<string, string[]> = {
  auto: [],
  'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-terra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-sonnet-4': [],
  'claude-sonnet-4-5': ['low', 'medium', 'high', 'max'],
  'claude-sonnet-4-6': ['low', 'medium', 'high', 'max'],
  'claude-sonnet-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-sonnet-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-haiku-4-5': [],
  'claude-sonnet-5-6': [],
  'claude-haiku-5-5': [],
  'claude-fable-5-1': [],
  'amazon-ergo': [],
  'claude-fable-5-2': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-opus-4-5': ['low', 'medium', 'high', 'max'],
  'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
  'claude-opus-4-7': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-opus-4-8': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-opus-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'deepseek-3.2': [],
  'glm-5': [],
  'minimax-m2.5': [],
  'minimax-m2.1': [],
  'qwen3-coder-next': [],
  'grok-4.7': [],
  'kimi-k3': []
}

const EXPECTED_BLOCKS_NOCATALOG: Record<string, string | undefined> = {
  'auto|default|on|none': undefined,
  'auto|low|on|none': undefined,
  'auto|max|on|none': undefined,
  'auto|xhigh|on|4096': '{"max_tokens":4096}',
  'auto|default|off|4096': '{"max_tokens":4096}',
  'gpt-5.6-sol|default|on|none': undefined,
  'gpt-5.6-sol|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-5.6-sol|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-5.6-sol|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"},"max_tokens":4096}',
  'gpt-5.6-sol|default|off|4096': '{"reasoning":{"effort":"none"},"max_tokens":4096}',
  'gpt-5.6-terra|default|on|none': undefined,
  'gpt-5.6-terra|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-5.6-terra|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-5.6-terra|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"},"max_tokens":4096}',
  'gpt-5.6-terra|default|off|4096': '{"reasoning":{"effort":"none"},"max_tokens":4096}',
  'gpt-5.6-luna|default|on|none': undefined,
  'gpt-5.6-luna|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-5.6-luna|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-5.6-luna|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"},"max_tokens":4096}',
  'gpt-5.6-luna|default|off|4096': '{"reasoning":{"effort":"none"},"max_tokens":4096}',
  'gpt-6-luna|default|on|none': undefined,
  'gpt-6-luna|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-6-luna|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-6-luna|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"},"max_tokens":4096}',
  'gpt-6-luna|default|off|4096': '{"reasoning":{"effort":"none"},"max_tokens":4096}',
  'gpt-6.2-astra|default|on|none': undefined,
  'gpt-6.2-astra|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-6.2-astra|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-6.2-astra|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"},"max_tokens":4096}',
  'gpt-6.2-astra|default|off|4096': '{"max_tokens":4096}',
  'claude-sonnet-4|default|on|none': undefined,
  'claude-sonnet-4|low|on|none': undefined,
  'claude-sonnet-4|max|on|none': undefined,
  'claude-sonnet-4|xhigh|on|4096': '{"max_tokens":4096}',
  'claude-sonnet-4|default|off|4096': '{"max_tokens":4096}',
  'claude-sonnet-4-5|default|on|none': undefined,
  'claude-sonnet-4-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-sonnet-4-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-sonnet-4-5|xhigh|on|4096': '{"output_config":{"effort":"max"},"max_tokens":4096}',
  'claude-sonnet-4-5|default|off|4096': '{"max_tokens":4096}',
  'claude-sonnet-4-6|default|on|none': undefined,
  'claude-sonnet-4-6|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-sonnet-4-6|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-sonnet-4-6|xhigh|on|4096': '{"output_config":{"effort":"max"},"max_tokens":4096}',
  'claude-sonnet-4-6|default|off|4096': '{"max_tokens":4096}',
  'claude-sonnet-5|default|on|none': undefined,
  'claude-sonnet-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-sonnet-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-sonnet-5|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-sonnet-5|default|off|4096': '{"max_tokens":4096}',
  'claude-sonnet-5-5|default|on|none': undefined,
  'claude-sonnet-5-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-sonnet-5-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-sonnet-5-5|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-sonnet-5-5|default|off|4096': '{"max_tokens":4096}',
  'claude-haiku-4-5|default|on|none': undefined,
  'claude-haiku-4-5|low|on|none': undefined,
  'claude-haiku-4-5|max|on|none': undefined,
  'claude-haiku-4-5|xhigh|on|4096': '{"max_tokens":4096}',
  'claude-haiku-4-5|default|off|4096': '{"max_tokens":4096}',
  'claude-haiku-5-5|default|on|none': undefined,
  'claude-haiku-5-5|low|on|none': undefined,
  'claude-haiku-5-5|max|on|none': undefined,
  'claude-haiku-5-5|xhigh|on|4096': '{"max_tokens":4096}',
  'claude-haiku-5-5|default|off|4096': '{"max_tokens":4096}',
  'claude-fable-5-2|default|on|none': undefined,
  'claude-fable-5-2|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-fable-5-2|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-fable-5-2|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-fable-5-2|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-4-5|default|on|none': undefined,
  'claude-opus-4-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-4-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-4-5|xhigh|on|4096': '{"output_config":{"effort":"max"},"max_tokens":4096}',
  'claude-opus-4-5|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-4-6|default|on|none': undefined,
  'claude-opus-4-6|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-4-6|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-4-6|xhigh|on|4096': '{"output_config":{"effort":"max"},"max_tokens":4096}',
  'claude-opus-4-6|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-4-7|default|on|none': undefined,
  'claude-opus-4-7|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-4-7|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-4-7|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-opus-4-7|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-4-8|default|on|none': undefined,
  'claude-opus-4-8|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-4-8|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-4-8|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-opus-4-8|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-5|default|on|none': undefined,
  'claude-opus-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-5|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-opus-5|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-5-5|default|on|none': undefined,
  'claude-opus-5-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-5-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-5-5|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-opus-5-5|default|off|4096': '{"max_tokens":4096}',
  'deepseek-3.2|default|on|none': undefined,
  'deepseek-3.2|low|on|none': undefined,
  'deepseek-3.2|max|on|none': undefined,
  'deepseek-3.2|xhigh|on|4096': '{"max_tokens":4096}',
  'deepseek-3.2|default|off|4096': '{"max_tokens":4096}',
  'glm-5|default|on|none': undefined,
  'glm-5|low|on|none': undefined,
  'glm-5|max|on|none': undefined,
  'glm-5|xhigh|on|4096': '{"max_tokens":4096}',
  'glm-5|default|off|4096': '{"max_tokens":4096}',
  'minimax-m2.5|default|on|none': undefined,
  'minimax-m2.5|low|on|none': undefined,
  'minimax-m2.5|max|on|none': undefined,
  'minimax-m2.5|xhigh|on|4096': '{"max_tokens":4096}',
  'minimax-m2.5|default|off|4096': '{"max_tokens":4096}',
  'minimax-m2.1|default|on|none': undefined,
  'minimax-m2.1|low|on|none': undefined,
  'minimax-m2.1|max|on|none': undefined,
  'minimax-m2.1|xhigh|on|4096': '{"max_tokens":4096}',
  'minimax-m2.1|default|off|4096': '{"max_tokens":4096}',
  'qwen3-coder-next|default|on|none': undefined,
  'qwen3-coder-next|low|on|none': undefined,
  'qwen3-coder-next|max|on|none': undefined,
  'qwen3-coder-next|xhigh|on|4096': '{"max_tokens":4096}',
  'qwen3-coder-next|default|off|4096': '{"max_tokens":4096}',
  'kimi-k3|default|on|none': undefined,
  'kimi-k3|low|on|none': undefined,
  'kimi-k3|max|on|none': undefined,
  'kimi-k3|xhigh|on|4096': '{"max_tokens":4096}',
  'kimi-k3|default|off|4096': '{"max_tokens":4096}'
}

const EXPECTED_VARIANTS_WITHCATALOG: Record<string, string[]> = {
  auto: [],
  'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-terra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-sonnet-4': [],
  'claude-sonnet-4-5': ['low', 'medium', 'high', 'max'],
  'claude-sonnet-4-6': ['low', 'medium', 'high', 'max'],
  'claude-sonnet-5': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  'claude-sonnet-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-haiku-4-5': [],
  'claude-sonnet-5-6': [],
  'claude-haiku-5-5': [],
  'claude-fable-5-1': [],
  'amazon-ergo': [],
  'claude-fable-5-2': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-opus-4-5': ['low', 'medium', 'high', 'max'],
  'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
  'claude-opus-4-7': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-opus-4-8': ['low', 'medium', 'high', 'xhigh', 'max'],
  'claude-opus-5': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  'claude-opus-5-5': ['low', 'medium', 'high', 'xhigh', 'max'],
  'deepseek-3.2': [],
  'glm-5': [],
  'minimax-m2.5': [],
  'minimax-m2.1': [],
  'qwen3-coder-next': [],
  // Not in the recorded catalog fixture, so no dial until a catalog reports one.
  'grok-4.7': [],
  'kimi-k3': ['low', 'high', 'max']
}

const EXPECTED_BLOCKS_WITHCATALOG: Record<string, string | undefined> = {
  'auto|default|on|none': undefined,
  'auto|low|on|none': undefined,
  'auto|max|on|none': undefined,
  'auto|xhigh|on|4096': '{"max_tokens":4096}',
  'auto|default|off|4096': '{"max_tokens":4096}',
  'gpt-5.6-sol|default|on|none': undefined,
  'gpt-5.6-sol|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-5.6-sol|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-5.6-sol|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"},"max_tokens":4096}',
  'gpt-5.6-sol|default|off|4096': '{"reasoning":{"effort":"none"},"max_tokens":4096}',
  'gpt-5.6-terra|default|on|none': undefined,
  'gpt-5.6-terra|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-5.6-terra|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-5.6-terra|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"},"max_tokens":4096}',
  'gpt-5.6-terra|default|off|4096': '{"reasoning":{"effort":"none"},"max_tokens":4096}',
  'gpt-5.6-luna|default|on|none': undefined,
  'gpt-5.6-luna|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-5.6-luna|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-5.6-luna|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"}}',
  'gpt-5.6-luna|default|off|4096': '{"reasoning":{"effort":"none"}}',
  'gpt-6-luna|default|on|none': undefined,
  'gpt-6-luna|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-6-luna|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-6-luna|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"}}',
  'gpt-6-luna|default|off|4096': '{"reasoning":{"effort":"none"}}',
  'gpt-6.2-astra|default|on|none': undefined,
  'gpt-6.2-astra|low|on|none': '{"reasoning":{"effort":"low"}}',
  'gpt-6.2-astra|max|on|none': '{"reasoning":{"effort":"max"}}',
  'gpt-6.2-astra|xhigh|on|4096': '{"reasoning":{"effort":"xhigh"}}',
  'gpt-6.2-astra|default|off|4096': undefined,
  'claude-sonnet-4|default|on|none': undefined,
  'claude-sonnet-4|low|on|none': undefined,
  'claude-sonnet-4|max|on|none': undefined,
  'claude-sonnet-4|xhigh|on|4096': '{"max_tokens":4096}',
  'claude-sonnet-4|default|off|4096': '{"max_tokens":4096}',
  'claude-sonnet-4-5|default|on|none': undefined,
  'claude-sonnet-4-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-sonnet-4-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-sonnet-4-5|xhigh|on|4096': '{"output_config":{"effort":"max"},"max_tokens":4096}',
  'claude-sonnet-4-5|default|off|4096': '{"max_tokens":4096}',
  'claude-sonnet-4-6|default|on|none': undefined,
  'claude-sonnet-4-6|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-sonnet-4-6|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-sonnet-4-6|xhigh|on|4096': '{"output_config":{"effort":"max"},"max_tokens":4096}',
  'claude-sonnet-4-6|default|off|4096': '{"max_tokens":4096}',
  'claude-sonnet-5|default|on|none': undefined,
  'claude-sonnet-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-sonnet-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-sonnet-5|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-sonnet-5|default|off|4096':
    '{"thinking":{"type":"disabled"},"output_config":{"effort":"high"},"max_tokens":4096}',
  'claude-sonnet-5-5|default|on|none': undefined,
  'claude-sonnet-5-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-sonnet-5-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-sonnet-5-5|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-sonnet-5-5|default|off|4096': '{"max_tokens":4096}',
  'claude-haiku-4-5|default|on|none': undefined,
  'claude-haiku-4-5|low|on|none': undefined,
  'claude-haiku-4-5|max|on|none': undefined,
  'claude-haiku-4-5|xhigh|on|4096': undefined,
  'claude-haiku-4-5|default|off|4096': undefined,
  // Absent from the fixture catalog, so Haiku 5.5 falls to the built-in profile,
  // which takes max_tokens with no ceiling — unlike Haiku 4.5 above, which the
  // fixture lists with a null schema (no additionalModelRequestFields at all).
  'claude-haiku-5-5|default|on|none': undefined,
  'claude-haiku-5-5|low|on|none': undefined,
  'claude-haiku-5-5|max|on|none': undefined,
  'claude-haiku-5-5|xhigh|on|4096': '{"max_tokens":4096}',
  'claude-haiku-5-5|default|off|4096': '{"max_tokens":4096}',
  'claude-fable-5-2|default|on|none': undefined,
  'claude-fable-5-2|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-fable-5-2|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-fable-5-2|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-fable-5-2|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-4-5|default|on|none': undefined,
  'claude-opus-4-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-4-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-4-5|xhigh|on|4096': '{"output_config":{"effort":"max"},"max_tokens":4096}',
  'claude-opus-4-5|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-4-6|default|on|none': undefined,
  'claude-opus-4-6|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-4-6|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-4-6|xhigh|on|4096': '{"output_config":{"effort":"max"},"max_tokens":4096}',
  'claude-opus-4-6|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-4-7|default|on|none': undefined,
  'claude-opus-4-7|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-4-7|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-4-7|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-opus-4-7|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-4-8|default|on|none': undefined,
  'claude-opus-4-8|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-4-8|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-4-8|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-opus-4-8|default|off|4096': '{"max_tokens":4096}',
  'claude-opus-5|default|on|none': undefined,
  'claude-opus-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-5|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-opus-5|default|off|4096':
    '{"thinking":{"type":"disabled"},"output_config":{"effort":"high"},"max_tokens":4096}',
  'claude-opus-5-5|default|on|none': undefined,
  'claude-opus-5-5|low|on|none': '{"output_config":{"effort":"low"}}',
  'claude-opus-5-5|max|on|none': '{"output_config":{"effort":"max"}}',
  'claude-opus-5-5|xhigh|on|4096': '{"output_config":{"effort":"xhigh"},"max_tokens":4096}',
  'claude-opus-5-5|default|off|4096': '{"max_tokens":4096}',
  'deepseek-3.2|default|on|none': undefined,
  'deepseek-3.2|low|on|none': undefined,
  'deepseek-3.2|max|on|none': undefined,
  'deepseek-3.2|xhigh|on|4096': '{"max_tokens":4096}',
  'deepseek-3.2|default|off|4096': '{"max_tokens":4096}',
  'glm-5|default|on|none': undefined,
  'glm-5|low|on|none': undefined,
  'glm-5|max|on|none': undefined,
  'glm-5|xhigh|on|4096': '{"max_tokens":4096}',
  'glm-5|default|off|4096': '{"max_tokens":4096}',
  'minimax-m2.5|default|on|none': undefined,
  'minimax-m2.5|low|on|none': undefined,
  'minimax-m2.5|max|on|none': undefined,
  'minimax-m2.5|xhigh|on|4096': '{"max_tokens":4096}',
  'minimax-m2.5|default|off|4096': '{"max_tokens":4096}',
  'minimax-m2.1|default|on|none': undefined,
  'minimax-m2.1|low|on|none': undefined,
  'minimax-m2.1|max|on|none': undefined,
  'minimax-m2.1|xhigh|on|4096': '{"max_tokens":4096}',
  'minimax-m2.1|default|off|4096': '{"max_tokens":4096}',
  'qwen3-coder-next|default|on|none': undefined,
  'qwen3-coder-next|low|on|none': undefined,
  'qwen3-coder-next|max|on|none': undefined,
  'qwen3-coder-next|xhigh|on|4096': '{"max_tokens":4096}',
  'qwen3-coder-next|default|off|4096': '{"max_tokens":4096}',
  'kimi-k3|default|on|none': undefined,
  'kimi-k3|low|on|none': '{"reasoning":{"effort":"low"}}',
  'kimi-k3|max|on|none': '{"reasoning":{"effort":"max"}}',
  'kimi-k3|xhigh|on|4096': '{"reasoning":{"effort":"high"}}',
  'kimi-k3|default|off|4096': undefined
}

describe('request fields without a catalog', () => {
  test('every registry model keeps its variants', () => {
    assertVariants(EXPECTED_VARIANTS_NOCATALOG)
  })

  test('every registry model gets the block the built-in lists give it', () => {
    assertBlocks(EXPECTED_BLOCKS_NOCATALOG)
  })
})

describe('request fields with the account catalog', () => {
  test('variants follow the catalog schema and nothing else', async () => {
    await withCatalog(FIXTURE.models, () => assertVariants(EXPECTED_VARIANTS_WITHCATALOG))
  })

  test('blocks follow the catalog schema, dropping max_tokens where it is not allowed', async () => {
    await withCatalog(FIXTURE.models, () => assertBlocks(EXPECTED_BLOCKS_WITHCATALOG))
  })

  test('clamps the Fable max_tokens to the catalog ceiling', async () => {
    await withCatalog(FIXTURE.models, () => {
      const block = blockFor('claude-fable-5.2', 'xhigh', false, 100000)
      expect(JSON.stringify(block)).toBe('{"output_config":{"effort":"xhigh"},"max_tokens":64000}')
    })
  })

  test('advertises the catalog context window for the GPT 6 models', async () => {
    await withCatalog(FIXTURE.models, () => {
      const registry = buildModelRegistry() as Record<string, any>
      expect(registry['gpt-6-luna']?.limit.context).toBe(986000)
      expect(registry['gpt-6.2-astra']?.limit.context).toBe(986000)
    })
  })
})
