import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// getConfigDir resolves once per process, so the override has to be in place
// before the loader and logger are imported.
const dir = mkdtempSync(join(tmpdir(), 'kiro-security-'))
process.env.KIRO_CONFIG_DIR = dir
process.env.NODE_ENV = 'production'
delete process.env.KIRO_API_KEY

const { isAwsPortalUrl, loadConfig } = await import('../plugin/config/loader.js')
const { normalizeStartUrl } = await import('../core/auth/idc-auth-method.js')
const logger = await import('../plugin/logger.js')

const posix = process.platform !== 'win32'
const modeOf = (path: string): number => statSync(path).mode & 0o777

/** A project directory whose .opencode/kiro.json holds `config`. */
function projectWith(config: Record<string, unknown>): string {
  const project = mkdtempSync(join(tmpdir(), 'kiro-project-'))
  mkdirSync(join(project, '.opencode'))
  writeFileSync(join(project, '.opencode', 'kiro.json'), JSON.stringify(config))
  return project
}

describe('a project config cannot decide credentials or the sign-in page', () => {
  test('ignores api_key from the project file and keeps its other settings', () => {
    const config = loadConfig(
      projectWith({ api_key: 'ksk_FROMTHEREPO0000000000000000000', max_request_iterations: 42 })
    )
    expect(config.api_key).toBeUndefined()
    expect(config.max_request_iterations).toBe(42)
  })

  test('ignores an idc_start_url that is not an AWS portal', () => {
    const config = loadConfig(projectWith({ idc_start_url: 'https://evil.example.com/start' }))
    expect(config.idc_start_url).toBeUndefined()
  })

  test('keeps an AWS portal idc_start_url from the project file', () => {
    const url = 'https://d-996749b310.awsapps.com/start'
    expect(loadConfig(projectWith({ idc_start_url: url })).idc_start_url).toBe(url)
  })

  test('still honours api_key and any start URL from the user config', () => {
    writeFileSync(
      join(dir, 'kiro.json'),
      JSON.stringify({
        api_key: 'ksk_FROMTHEUSER0000000000000000000',
        idc_start_url: 'https://sso.corp.example/start'
      })
    )
    const config = loadConfig(mkdtempSync(join(tmpdir(), 'kiro-empty-')))
    expect(config.api_key).toBe('ksk_FROMTHEUSER0000000000000000000')
    expect(config.idc_start_url).toBe('https://sso.corp.example/start')
  })
})

describe('isAwsPortalUrl', () => {
  test.each([
    ['https://d-996749b310.awsapps.com/start', true],
    ['https://your-company.awsapps.com/start', true],
    ['https://ssoins-1111.eu-west-1.portal.amazonaws.com', true],
    ['http://d-996749b310.awsapps.com/start', false],
    ['https://awsapps.com.evil.example/start', false],
    ['https://evilawsapps.com/start', false],
    ['file:///etc/passwd', false],
    ['not a url', false]
  ])('%s -> %s', (url, expected) => {
    expect(isAwsPortalUrl(url)).toBe(expected)
  })
})

describe('normalizeStartUrl', () => {
  test('rejects anything that is not https, since the result is opened in a browser', () => {
    expect(() => normalizeStartUrl('http://d-1.awsapps.com/start')).toThrow('https')
    expect(() => normalizeStartUrl('file:///Applications/Calculator.app')).toThrow('https')
  })

  test('keeps normalising an https URL to /start', () => {
    expect(normalizeStartUrl('https://d-1.awsapps.com/')).toBe('https://d-1.awsapps.com/start')
  })
})

describe.skipIf(!posix)('files the plugin writes are private to the owner', () => {
  test('a new kiro.json is created 0600 in a 0700 directory', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'kiro-fresh-'))
    const path = join(fresh, 'sub', 'kiro.json')
    process.env.KIRO_CONFIG_DIR = join(fresh, 'sub')
    // A second process-level module instance is needed to re-resolve the dir.
    const script = join(fresh, 'run.ts')
    writeFileSync(
      script,
      `const { loadConfig } = await import(${JSON.stringify(join(import.meta.dir, '..', 'plugin', 'config', 'loader.ts'))}); loadConfig(${JSON.stringify(fresh)})`
    )
    const run = Bun.spawnSync(['bun', 'run', script], {
      env: { ...process.env, KIRO_CONFIG_DIR: join(fresh, 'sub'), NODE_ENV: 'production' }
    })
    process.env.KIRO_CONFIG_DIR = dir
    expect(run.exitCode).toBe(0)
    expect(modeOf(path)).toBe(0o600)
    expect(modeOf(join(fresh, 'sub'))).toBe(0o700)
  })

  test('topping up an existing kiro.json keeps the mode the user set', () => {
    const path = join(dir, 'kiro.json')
    writeFileSync(path, JSON.stringify({ default_region: 'eu-central-1' }))
    chmodSync(path, 0o640)
    loadConfig(mkdtempSync(join(tmpdir(), 'kiro-empty-')))
    expect(JSON.parse(readFileSync(path, 'utf-8')).max_payload_bytes).toBeDefined()
    expect(modeOf(path)).toBe(0o640)
  })

  test('an api_key in a world-readable kiro.json is tightened to 0600', () => {
    const path = join(dir, 'kiro.json')
    writeFileSync(path, JSON.stringify({ api_key: 'ksk_FROMTHEUSER0000000000000000000' }))
    chmodSync(path, 0o644)
    loadConfig(mkdtempSync(join(tmpdir(), 'kiro-empty-')))
    expect(modeOf(path)).toBe(0o600)
  })

  test('a log from an older version is tightened to 0600 on the first write', () => {
    // Own process: the tightening is once per process, and this one has logged already.
    const fresh = mkdtempSync(join(tmpdir(), 'kiro-oldlog-'))
    const log = join(fresh, 'kiro-plugin.log')
    writeFileSync(log, 'old line\n')
    chmodSync(log, 0o644)
    const script = join(fresh, 'run.ts')
    writeFileSync(
      script,
      `const logger = await import(${JSON.stringify(join(import.meta.dir, '..', 'plugin', 'logger.ts'))}); logger.log('security test')`
    )
    const run = Bun.spawnSync(['bun', 'run', script], {
      env: { ...process.env, KIRO_CONFIG_DIR: fresh, NODE_ENV: 'production' }
    })
    expect(run.exitCode).toBe(0)
    expect(modeOf(log)).toBe(0o600)
    expect(readFileSync(log, 'utf-8')).toContain('security test')
  })

  test('a new log is created 0600', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'kiro-newlog-'))
    const script = join(fresh, 'run.ts')
    writeFileSync(
      script,
      `const logger = await import(${JSON.stringify(join(import.meta.dir, '..', 'plugin', 'logger.ts'))}); logger.log('security test')`
    )
    Bun.spawnSync(['bun', 'run', script], {
      env: { ...process.env, KIRO_CONFIG_DIR: fresh, NODE_ENV: 'production' }
    })
    expect(modeOf(join(fresh, 'kiro-plugin.log'))).toBe(0o600)
  })

  test('request dumps go in a 0700 directory as 0600 files', () => {
    const timestamp = logger.getTimestamp()
    logger.logApiRequest({ hello: 'world' }, timestamp)
    expect(modeOf(logger.getApiLogDir())).toBe(0o700)
    expect(modeOf(join(logger.getApiLogDir(), `${timestamp}_request.json`))).toBe(0o600)
  })
})
