import type { AuthHook } from '@opencode-ai/plugin'
import type { AccountRepository } from '../../infrastructure/database/account-repository.js'
import { shouldSkipUsageResync } from '../../plugin/account-usability.js'
import { hostHasCredential } from '../../plugin/auth-bootstrap.js'
import { RegionSchema } from '../../plugin/config/schema.js'
import * as logger from '../../plugin/logger.js'
import type { ManagedAccount } from '../../plugin/types.js'
import { writeUsageSnapshot } from '../../plugin/usage-snapshot.js'
import { summarizeUsage } from '../../plugin/usage.js'
import { UsageTracker } from '../account/usage-tracker.js'
import {
  API_KEY_PATTERN,
  ApiKeyAuthMethod,
  configuredApiKey,
  maskApiKey
} from './api-key-method.js'
import { IdcAuthMethod } from './idc-auth-method.js'
import { TokenRefresher } from './token-refresher.js'

type ToastFunction = (message: string, variant: 'info' | 'warning' | 'success' | 'error') => void

/**
 * The two prompts every IAM Identity Center method asks for.
 *
 * OpenCode has no way to prefill a text field, so a configured value goes in
 * the placeholder: the user sees their own start URL and region rather than a
 * stranger's example, and an empty answer keeps what is already there.
 */
function idcPrompts(configStartUrl?: string, configRegion?: string) {
  return [
    {
      type: 'text' as const,
      key: 'start_url',
      message: configStartUrl
        ? 'IAM Identity Center Start URL (leave blank to keep the current one)'
        : 'IAM Identity Center Start URL (leave blank for AWS Builder ID)',
      placeholder: configStartUrl || 'https://your-company.awsapps.com/start',
      validate: (value: string) => {
        if (!value) return undefined
        try {
          new URL(value)
          return undefined
        } catch {
          return 'Please enter a valid URL'
        }
      }
    },
    {
      type: 'text' as const,
      key: 'idc_region',
      message: configRegion
        ? 'IAM Identity Center region (sso_region) (leave blank to keep the current one)'
        : 'IAM Identity Center region (sso_region) (leave blank for us-east-1)',
      placeholder: configRegion || 'us-east-1',
      validate: (value: string) => {
        if (!value) return undefined
        return RegionSchema.safeParse(value.trim()).success
          ? undefined
          : 'Please enter a valid AWS region'
      }
    }
  ]
}

export class AuthHandler {
  private accountManager?: any
  private startupUsageFetched = false

  constructor(
    private config: any,
    private repository: AccountRepository,
    /** Provider id, to read the host's auth entry during reconcile. */
    private providerId: string = 'kiro',
    /**
     * How to tell whether the host still holds a Kiro credential. V1 hosts
     * keep provider auth in auth.json; V2 hosts keep it in their own
     * integration store and pass a probe backed by `connection.active`.
     */
    private hostCredentialProbe?: () => boolean | Promise<boolean>
  ) {}

  /**
   * V2 binding: check the host's integration connection instead of auth.json,
   * so an API-key sign-in stored by v2 is not mistaken for a withdrawn key.
   */
  setHostCredentialProbe(probe: () => boolean | Promise<boolean>): void {
    this.hostCredentialProbe = probe
  }

  async initialize(showToast?: ToastFunction): Promise<void> {
    const { syncFromKiroCli } = await import('../../plugin/sync/kiro-cli.js')

    logger.log('Auth init', { autoSyncKiroCli: !!this.config.auto_sync_kiro_cli })
    if (this.config.auto_sync_kiro_cli) {
      logger.log('Kiro CLI sync: start')
      await syncFromKiroCli()
      this.repository.invalidateCache()
      const accounts = await this.repository.findAll()
      if (this.accountManager) {
        for (const a of accounts) await this.accountManager.addAccount(a)
      }
      logger.log('Kiro CLI sync: done', { importedAccounts: accounts.length })
    }

    await this.autoRegisterApiKey()
    await this.reconcileApiKeyWithHost()

    // Refresh usage before the summary toast: the persisted value is stale after
    // the monthly reset until the first request syncs. Backgrounded so it never
    // delays the auth loader, and falls back to the stored value on error.
    void (async () => {
      try {
        await this.refreshUsageFromApi(showToast)
      } catch (e) {
        logger.warn('Startup usage refresh failed', {
          error: e instanceof Error ? e.message : String(e)
        })
      }
      this.logUsageSummary(showToast)
      // Seed the panel snapshot from stored values even when the refresh above
      // failed, so the panel has something to show before the first request.
      if (this.accountManager) {
        writeUsageSnapshot(this.accountManager.getAccounts(), new Map())
      }
    })()
  }

  async refreshUsageFromApi(showToast?: ToastFunction): Promise<void> {
    if (!this.accountManager || this.config.usage_tracking_enabled === false) return
    if (this.startupUsageFetched) return
    this.startupUsageFetched = true

    const { syncFromKiroCli } = await import('../../plugin/sync/kiro-cli.js')
    const { kiroDb } = await import('../../plugin/storage/sqlite.js')
    const tokenRefresher = new TokenRefresher(
      this.config,
      this.accountManager,
      syncFromKiroCli,
      this.repository
    )
    const usageTracker = new UsageTracker(this.config, this.accountManager, this.repository)
    const toast: ToastFunction = showToast ?? (() => {})

    // Held for its TTL, not released here: one instance fetches, siblings within
    // the window read stored usage. Releasing per fetch let them 429 in turn.
    if (!kiroDb.acquireUsageSyncLock()) return
    const now = Date.now()
    for (const acc of this.accountManager.getAccounts()) {
      // Re-read an unhealthy account too unless a sync cannot help it, so a
      // quota-exhausted one revives after its reset instead of staying frozen.
      if (!acc.isHealthy && shouldSkipUsageResync(acc, now)) continue
      try {
        const { account: usable } = await tokenRefresher.refreshIfNeeded(
          acc,
          this.accountManager.toAuthDetails(acc),
          toast
        )
        await usageTracker.syncNow(usable, this.accountManager.toAuthDetails(usable))
      } catch (e) {
        logger.warn('Startup usage fetch failed; keeping stored value', {
          email: acc.email,
          error: e instanceof Error ? e.message : String(e)
        })
      }
    }
  }

  /**
   * Register a configured key on startup with no interactive login — the
   * headless / Servoy-IDE path. Reuses authorize() for one registration path;
   * skipped once an apikey account exists so starts do not re-hit GetProfile.
   * Non-fatal.
   */
  private async autoRegisterApiKey(): Promise<void> {
    const key = configuredApiKey(this.config)
    if (!key) return

    try {
      const accounts = await this.repository.findAll()
      if (accounts.some((a: ManagedAccount) => a.authMethod === 'apikey')) return
    } catch {
      // A findAll hiccup is no reason to skip; let authorize decide.
    }

    try {
      const apiKeyMethod = new ApiKeyAuthMethod(this.config, this.repository, this.accountManager)
      await apiKeyMethod.authorize()
      this.repository.invalidateCache()
      logger.log('API key auto-registered from configuration')
      await this.dropIdcLoginsSupersededByApiKey()
    } catch (e) {
      logger.warn('API key auto-register failed (non-fatal)', {
        error: e instanceof Error ? e.message : String(e)
      })
    }
  }

  /**
   * Drop stored API-key accounts once the host no longer holds a key for us.
   *
   * The plugin keeps credentials in kiro.db, separate from OpenCode's auth
   * store, so an OpenCode logout removed the auth.json entry but left the key
   * live in kiro.db — the plugin kept spending a key the user had withdrawn and
   * handed to a pipeline. This runs after autoRegister (which re-adds a key
   * still configured in kiro.json/KIRO_API_KEY): only when the host has no
   * credential AND none is configured is the key truly gone, so the stored
   * apikey rows are deleted and pruned from the live pool. IDC/desktop logins
   * are untouched — they are not stored in auth.json.
   */
  private async reconcileApiKeyWithHost(): Promise<void> {
    if (configuredApiKey(this.config)) return
    let hostCredentialPresent: boolean
    try {
      hostCredentialPresent = this.hostCredentialProbe
        ? await this.hostCredentialProbe()
        : hostHasCredential(this.providerId)
    } catch (e) {
      // Keep the stored key if the host cannot answer; deleting on a
      // probe failure would silently log the user out.
      logger.warn('API key reconcile: host credential check failed; keeping stored accounts', {
        error: e instanceof Error ? e.message : String(e)
      })
      return
    }
    if (hostCredentialPresent) return

    let accounts: ManagedAccount[]
    try {
      accounts = await this.repository.findAll()
    } catch {
      return // A findAll hiccup must not delete accounts on a guess.
    }
    if (!accounts.some((a) => a.authMethod === 'apikey')) return

    const { kiroDb } = await import('../../plugin/storage/sqlite.js')
    const removed = await kiroDb.deleteApiKeyAccounts()
    if (removed.length === 0) return
    this.repository.invalidateCache()
    const removedIds = new Set(removed)
    for (const acc of this.accountManager?.getAccounts() ?? []) {
      if (removedIds.has(acc.id)) this.accountManager?.removeAccount(acc)
    }
    logger.log('API key reconcile: host has no key, dropped stored apikey account(s)', {
      count: removed.length
    })
  }

  /**
   * The startup migration ran before this registration, so the key's ARN was
   * not yet present to supersede a matching IDC login. Run the drop now, then
   * drop the same rows from the in-memory pool, so a fresh install settles to
   * one account on the first start rather than the next.
   */
  private async dropIdcLoginsSupersededByApiKey(): Promise<void> {
    const { kiroDb } = await import('../../plugin/storage/sqlite.js')
    const removed = await kiroDb.dropLoginsSupersededByApiKey()
    if (removed.length === 0) return
    this.repository.invalidateCache()
    const removedIds = new Set(removed)
    for (const acc of this.accountManager?.getAccounts() ?? []) {
      if (removedIds.has(acc.id)) this.accountManager?.removeAccount(acc)
    }
  }

  private logUsageSummary(showToast?: ToastFunction): void {
    if (!this.accountManager) return
    const accounts = this.accountManager.getAccounts()
    if (!accounts.length) return

    for (const acc of accounts) {
      const { used, limit, pct } = summarizeUsage(acc.usedCount ?? 0, acc.limitCount ?? 0)
      // Show which account bills: overage on past its spent quota is paying now.
      const spent = limit > 0 && used >= limit
      const overage = acc.overageEnabled
        ? spent
          ? ' [overage: billing]'
          : ' [overage: enabled, free credits left]'
        : ''
      if (limit > 0) {
        const msg = `Kiro usage (${acc.email}): ${used}/${limit} (${pct}%)${overage}`
        logger.log(msg)
        if (showToast) {
          const variant = pct >= 90 ? 'warning' : 'info'
          setTimeout(() => showToast(msg, variant), 3000)
        }
      } else if (used > 0) {
        const msg = `Kiro usage (${acc.email}): ${used} requests used${overage}`
        logger.log(msg)
        if (showToast) setTimeout(() => showToast(msg, 'info'), 3000)
      }
    }
  }

  setAccountManager(am: any): void {
    this.accountManager = am
  }

  getMethods(): AuthHook['methods'] {
    if (!this.accountManager) {
      return []
    }

    const idcMethod = new IdcAuthMethod(this.config, this.repository, this.accountManager)
    const apiKeyMethod = new ApiKeyAuthMethod(this.config, this.repository, this.accountManager)

    const configStartUrl = this.config.idc_start_url
    const configRegion = this.config.idc_region
    const preset = configuredApiKey(this.config)

    return [
      {
        label: 'AWS Builder ID / IAM Identity Center',
        type: 'oauth' as const,
        prompts: [...idcPrompts(configStartUrl, configRegion)],
        authorize: (inputs?: any) => idcMethod.authorize(inputs)
      },
      {
        label: 'IAM Identity Center with Profile ARN',
        type: 'oauth' as const,
        prompts: [
          ...idcPrompts(configStartUrl, configRegion),
          {
            type: 'text' as const,
            key: 'profile_arn',
            message: this.config.idc_profile_arn
              ? 'Profile ARN (leave blank to keep the current one)'
              : 'Profile ARN',
            placeholder:
              this.config.idc_profile_arn ||
              'arn:aws:codewhisperer:us-east-1:123456789012:profile/XXXXXXXXXX',
            validate: (value: string) => {
              if (!value && this.config.idc_profile_arn) return undefined
              if (!value) return 'Profile ARN is required for this method'
              return value.startsWith('arn:aws:codewhisperer:') ||
                value.startsWith('arn:aws:qdeveloper:')
                ? undefined
                : 'Please enter a valid CodeWhisperer or Q Developer profile ARN'
            }
          }
        ],
        authorize: (inputs?: any) => idcMethod.authorize(inputs)
      },
      {
        label: 'Kiro API key',
        type: 'api' as const,
        prompts: [
          {
            type: 'text' as const,
            key: 'api_key',
            message: preset
              ? 'Kiro API key (leave blank to use the one from KIRO_API_KEY / kiro.json)'
              : 'Kiro API key (created under API Keys at app.kiro.dev)',
            placeholder: preset ? maskApiKey(preset) : 'ksk_...',
            // Blank passes only when a configured key can stand in for it.
            validate: (value: string) => {
              const v = value.trim()
              if (!v) return preset ? undefined : 'Enter a Kiro API key starting with ksk_'
              return API_KEY_PATTERN.test(v) ? undefined : 'Enter a Kiro API key starting with ksk_'
            }
          }
        ],
        authorize: (inputs?: any) => apiKeyMethod.authorize(inputs)
      }
    ]
  }
}
