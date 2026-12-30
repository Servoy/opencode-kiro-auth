import { KIRO_CONSTANTS } from '../constants.js'
import { AuthHandler } from '../core/auth/auth-handler.js'
import { RequestHandler } from '../core/request/request-handler.js'
import { AccountCache } from '../infrastructure/database/account-cache.js'
import { AccountRepository } from '../infrastructure/database/account-repository.js'
import {
  logAccountDiagnostics,
  warnIfProviderWillNotRegister
} from '../plugin/account-diagnostics.js'
import { AccountManager } from '../plugin/accounts.js'
import { loadConfig } from '../plugin/config/index.js'
import { getConfigDir } from '../plugin/config/paths.js'
import { imageCache } from '../plugin/image-cache.js'
import * as logger from '../plugin/logger.js'
import { shouldHideUnserved } from '../plugin/model-registry.js'
import { refreshModelCatalog, subscribeCatalogUpdated } from '../plugin/models.js'
import { clearSdkClientCache } from '../plugin/sdk-client.js'
import { kiroDb } from '../plugin/storage/sqlite.js'
import { noopToast, type ToastFn } from '../plugin/toast.js'
import { buildWebSearchProviderV2 } from '../plugin/web-search.js'
import { buildEnvMethodRegistration, buildIntegrationMethods } from './integration.js'
import { buildV2Provider } from './models-bridge.js'
import { createRequestBridge } from './request-bridge.js'
import type { V2Cleanup, V2Context, V2Registration, V2SessionHttpResponse } from './types.js'

/**
 * v2 entrypoint factory. Reuses the v1 core (AccountManager, AuthHandler,
 * RequestHandler, model registry) and binds it to v2 domain transforms and
 * session hooks instead of the v1 auth/provider/fetch hooks.
 *
 * Route A (http hooks): every provider request flows through the
 * `http.response` hook, which swaps in the RequestHandler's streaming Response
 * for Kiro endpoints and leaves every other provider untouched.
 */
export function createV2Setup(id: string) {
  return async (ctx: V2Context): Promise<V2Cleanup> => {
    const config = loadConfig(ctx.location.directory)
    logger.setDebugEnabled(config.trace === true)
    logger.log(`Kiro v2 plugin init: configDir=${getConfigDir()}`)

    // The v2 host toast surface is not wired yet; the log is the guaranteed
    // sink, matching how the v1 branch degrades when a host has no TUI.
    const toast: ToastFn = noopToast

    const cache = new AccountCache(60000)
    const repository = new AccountRepository(cache)
    const authHandler = new AuthHandler(config, repository, id)
    const accountManager = await AccountManager.loadFromDisk(config.account_selection_strategy)
    authHandler.setAccountManager(accountManager)
    const registrations: V2Registration[] = []

    await ctx.integration.transform((editor) => {
      editor.update(id, (integration) => {
        integration.name = 'Kiro'
      })
      for (const registration of buildIntegrationMethods(id, authHandler.getMethods() as never)) {
        editor.method.update(registration)
      }
      // The host connects from KIRO_API_KEY itself (CI, a GUI-launched IDE) and
      // keeps env methods out of the sign-in picker — no second API-key row.
      editor.method.update(buildEnvMethodRegistration(id))
    })
    await ctx.integration.reload()

    // Resolve after reload, before reconcile. A rejected lookup is not proof
    // that the host has no credential, and must not fall back to auth.json.
    let hostConnection: unknown
    let connectionLookupFailed = false
    try {
      hostConnection = await ctx.integration.connection.active(id)
      authHandler.setHostCredentialState(hostConnection === undefined ? 'absent' : 'present')
    } catch {
      connectionLookupFailed = true
      authHandler.setHostCredentialState('unavailable')
      logger.warn('V2: host credential lookup failed')
    }
    await authHandler.initialize(toast)
    logAccountDiagnostics(accountManager.getAccounts(), config.auto_sync_kiro_cli === true)

    const requestHandler = new RequestHandler(
      accountManager,
      config,
      repository,
      undefined,
      ctx.location.directory
    )

    const baseURL = KIRO_CONSTANTS.BASE_URL.replace('/generateAssistantResponse', '').replace(
      '{{region}}',
      config.default_region || 'us-east-1'
    )

    const hasUsableAccount = accountManager.getCurrentOrNext() !== null
    const willNotRegister =
      !connectionLookupFailed &&
      warnIfProviderWillNotRegister(hasUsableAccount, hostConnection !== undefined)

    // Tell the host, not just the log. A `needs_auth` status makes it render a
    // sign-in prompt; without a connection to attach it to there is nothing to
    // report, which is the state this branch already knows it is in.
    if (willNotRegister) {
      await ctx.integration.connection
        .status({
          integrationID: id,
          connection: hostConnection,
          status: {
            status: 'needs_auth',
            message:
              'Kiro is signed in elsewhere on this machine, but this OpenCode store has no ' +
              'credential for it. Sign in to Kiro here to use the Kiro provider.'
          }
        })
        .catch(() => {})
    }

    // Read the account's real context windows before registering models, so the
    // advertised limit is the catalog's from the first request. Best-effort: a
    // cold or unreachable catalog leaves the built-in windows in place, and the
    // reload below corrects them once the first request populates the catalog.
    //
    // A cold start reads its token straight off disk, which is exactly when it
    // has lapsed, so discovery is offered the same health-preserving recovery the
    // request path uses rather than being left to fail on its own.
    const account = accountManager.getCurrentOrNext()
    if (account) {
      await refreshModelCatalog(accountManager.toAuthDetails(account), () =>
        requestHandler.recoverCatalogAuth(account)
      ).catch(() => {})
    }

    // Re-read at every (re-)registration: the first one may run before any catalog is
    // known and lists everything, the reload after the catalog arrives narrows it.
    registrations.push(
      await ctx.provider.transform((editor) => {
        const { info, models } = buildV2Provider(
          id,
          baseURL,
          '',
          undefined,
          shouldHideUnserved(config, accountManager)
        )
        editor.add({ info, models })
      })
    )

    // Register Kiro as OpenCode's own web-search provider so it plugs into the
    // host's search surface and can be the default, rather than sitting beside
    // it as a separate tool (that is the v1 path, where no provider domain
    // exists). null when no Pro account can call it, so the host keeps whatever
    // provider it had.
    const webSearchProvider = buildWebSearchProviderV2(accountManager)
    if (webSearchProvider) {
      registrations.push(
        await ctx.websearch.transform((editor) => {
          editor.add(webSearchProvider)
        })
      )
    }

    const bridge = createRequestBridge(requestHandler, toast)

    // Scoped to this provider; unscoped, the host runs these for every provider and
    // the response hook clones each body before rejecting the URL.
    const onlyKiro = { providerID: id }

    registrations.push(await ctx.session.hook('http.request', () => {}, onlyKiro))
    registrations.push(
      await ctx.session.hook(
        'http.response',
        async (event: V2SessionHttpResponse) => {
          const url = event.request?.url ?? ''
          if (!bridge.isKiroUrl(url)) return
          const body = event.request.body ? await event.request.clone().text() : undefined
          const headers: Record<string, string> = {}
          event.request.headers.forEach((value, key) => {
            headers[key] = value
          })
          event.response = await bridge.handleRequest(url, { body, headers })
        },
        onlyKiro
      )
    )

    // Live quota-in-model-name (v1 parity) is a follow-up: on v2 it must go
    // through ctx.model.transform, which the host replays on reload, not by
    // mutating registered objects in place. The subscription is held so cleanup
    // can abort it once that path lands.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const _event of ctx.event.subscribe({ signal: controller.signal })) {
          // Intentionally idle until the model.transform-based suffix lands.
        }
      } catch {
        // Subscription aborts on cleanup; nothing to recover.
      }
    })()

    // When the catalog populates (live fetch on the first request, or stored
    // restore in a second project), re-register the provider with the now
    // catalog-aware windows so the host re-renders model limits. Best-effort:
    // a reload that throws must not break the running session.
    const unsubscribeCatalog = subscribeCatalogUpdated(() => {
      ctx.provider
        .reload()
        .catch((e: unknown) =>
          logger.debug(`[V2] provider reload after catalog update failed: ${String(e)}`)
        )
      ctx.model
        .reload()
        .catch((e: unknown) =>
          logger.debug(`[V2] model reload after catalog update failed: ${String(e)}`)
        )
    })

    return async () => {
      controller.abort()
      unsubscribeCatalog()
      for (const registration of registrations) {
        await registration.dispose().catch(() => {})
      }
      try {
        clearSdkClientCache()
      } catch {
        /* best effort */
      }
      try {
        imageCache.clear()
      } catch {
        /* best effort */
      }
      try {
        // kiroDb.close() is a no-op under WAL — closing the shared
        // connection raced with sibling queries. The advisory locks held
        // at shutdown are still released so the next start isn't blocked.
        kiroDb.close()
      } catch {
        /* best effort */
      }
      logger.debug('[DISPOSE] Kiro v2 plugin shutdown complete')
    }
  }
}
