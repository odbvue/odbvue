import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { Command } from '../../../cli/node_modules/commander/esm.mjs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OdbExecutor, OracleExecuteResult } from '../../src/execution/executor.js'

type PromptQuestion = {
  name: string
  type: string
  initial?: string | number | boolean
  validate?: (value: number | string | boolean) => boolean | string
}

const require = createRequire(import.meta.url)
const NumberPrompt: new (options: {
  message: string
  initial?: string | number | boolean
  validate?: PromptQuestion['validate']
  stdin: PassThrough
  stdout: PassThrough
}) => {
  value: number | string
  error: boolean
  done: boolean
  submit(): Promise<void>
  close(): void
} = require('../../../cli/node_modules/prompts/lib/elements/number.js')

const state = vi.hoisted(() => ({
  readFile: vi.fn<(path: string, encoding: string) => Promise<string>>(),
  prompts:
    vi.fn<
      (
        questions: PromptQuestion[],
        options: { onCancel: () => void },
      ) => Promise<Record<string, unknown>>
    >(),
  config: vi.fn<(silent: boolean) => { user: string }>(),
  schema: 'APP',
  apiUrl: 'https://api.example.com/ords/app/',
  connection: {
    execute:
      vi.fn<(sql: string, bindings?: Record<string, unknown>) => Promise<OracleExecuteResult>>(),
    executeMany:
      vi.fn<(sql: string, bindings: Record<string, unknown>[]) => Promise<OracleExecuteResult>>(),
    commit: vi.fn<() => Promise<void>>(),
    rollback: vi.fn<() => Promise<void>>(),
    close: vi.fn<() => Promise<void>>(),
  },
  info: vi.fn<(message: string) => void>(),
  success: vi.fn<(message: string) => void>(),
  warn: vi.fn<(message: string) => void>(),
  connected: vi.fn<(config: unknown) => void>(),
  fatal: vi.fn<(error: unknown) => void>(),
}))

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  readFile: state.readFile,
}))
vi.mock('../../../cli/node_modules/prompts/index.js', () => ({ default: state.prompts }))
vi.mock('../../../cli/src/app/db-exec.js', () => ({ buildConnectionConfig: state.config }))
vi.mock('../../../cli/src/app/setup-environment.js', () => ({
  runSetupEnvironment: vi.fn<() => Promise<void>>(),
}))
vi.mock('../../../cli/src/app/setup-platforms.js', () => ({
  runSetupPlatforms: vi.fn<() => Promise<void>>(),
}))
vi.mock('../../../cli/src/app/setup-resources-oracle-adb.js', () => ({
  runSetupOracleAdb: vi.fn<() => Promise<void>>(),
}))
vi.mock('../../../cli/src/app/infra-up.js', () => ({ runInfraUp: vi.fn<() => Promise<void>>() }))
vi.mock('../../../cli/src/app/db-up.js', () => ({
  runDbUp: vi.fn<(target?: string) => Promise<void>>(),
}))
vi.mock('../../../cli/src/adapters/secrets-store.js', () => ({
  SecretsStore: class {
    get() {
      return state.schema
    }
  },
}))
vi.mock('../../../cli/src/adapters/config-store.js', () => ({
  ConfigStore: class {
    getConfig() {
      return { runtime: { apiUrl: state.apiUrl } }
    }
  },
}))
vi.mock('../../../cli/src/shared/logger.js', () => ({
  logger: { info: state.info, success: state.success, warn: state.warn, fatal: state.fatal },
}))
vi.mock('@odbvue/odb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/index.js')>()
  const { OdbExecutor } = await import('../../src/execution/executor.js')
  return {
    ...actual,
    withConnection: async (
      config: unknown,
      action: (connection: unknown, executor: OdbExecutor) => Promise<unknown>,
    ) => {
      state.connected(config)
      try {
        return await action(state.connection, new OdbExecutor(state.connection))
      } finally {
        await state.connection.close()
      }
    },
  }
})

import { deriveGoogleRedirectUri, runSetupSettings } from '../../../cli/src/app/setup-settings.js'
import { registerSetupSettingsCommand } from '../../../cli/src/commands/setup-settings.js'
import { registerSetupCommand } from '../../../cli/src/commands/setup.js'

const settings = {
  host: 'smtp.example.com',
  port: 587,
  username: "user'example",
  password: "password'with:bind",
  from_addr: 'admin@odbvue.com',
  from_name: 'Odbvue Admin',
  auth_jwt_issuer: 'odbvue',
  auth_jwt_expiration_seconds: 900,
  app_public_url: 'http://localhost:5173/',
  auth_google_enabled: false,
}
const bindings = {
  host: settings.host,
  port: settings.port,
  username: settings.username,
  password: settings.password,
  from_addr: settings.from_addr,
  from_name: settings.from_name,
  auth_jwt_issuer: settings.auth_jwt_issuer,
  port_value: '587',
  jwt_secret: expect.stringMatching(/^[0-9a-f]{64}$/),
  jwt_expiration: '900',
  app_public_url: settings.app_public_url,
  google_enabled: 'N',
  smtp_secret_meta: '{"label":"SMTP password","type":"string","secret":"Y"}',
  jwt_secret_meta:
    '{"label":"JWT signing secret","type":"password","secret":"Y","rules":[{"type":"custom","params":"jwt-secret"}]}',
}
const storageEndpoint = {
  endpoint: 'https://objects.example.com:9443',
  region: 'eu-stockholm-1',
  bucket: 'odbvue-storage',
  access_key_id: 'test-access-key',
  secret_access_key: 'test-secret-key',
  prefix: 'odbvue',
}
const storageFileSettings = {
  s3_enabled: 'Y',
  s3_default: 'stockholm',
  s3: { stockholm: storageEndpoint },
  s3_default_hot_days: '0',
  s3_sync_batch_size: '10',
}
const modelCatalogEntry = {
  model_name: 'MULTILINGUAL_E5_SMALL',
  label: 'multilingual-e5-small',
  languages: 'MULTILINGUAL',
  dimensions: 384,
  size_mb: 76.8,
  license: 'MIT',
  entry_name: 'multilingual_e5_small.onnx',
  passage_prefix: 'passage: ',
  query_prefix: 'query: ',
  url: 'https://objectstorage.us-ashburn-1.oraclecloud.com/p/test-token/n/example/b/models/o/model.zip',
}
const completeSettingsFile = Object.fromEntries(
  Object.entries(settings).map(([key, value]) => [
    key.startsWith('auth_') || key === 'app_public_url' ? key : `smtp_${key}`,
    value,
  ]),
)

describe('CLI SMTP, JWT, and application URL settings setup', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    state.schema = 'APP'
    state.apiUrl = 'https://api.example.com/ords/app/'
    state.prompts.mockImplementation(async (questions) => {
      const answers: Record<string, unknown> = settings
      return Object.fromEntries(questions.map(({ name }) => [name, answers[name]]))
    })
    state.config.mockReturnValue({ user: 'ADMIN' })
    state.connection.execute.mockResolvedValue({})
    state.connection.executeMany.mockResolvedValue({})
  })

  it('writes optional auth policy overrides through trusted setup and preserves omitted flags', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        auth_password_enabled: false,
        auth_two_factor_enabled: false,
        auth_signup_enabled: true,
      }),
    )
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    for (const key of ['password', 'two_factor', 'signup'])
      expect(sql).toContain(
        `APP.odb_settings.write('AUTH_${key.toUpperCase()}_ENABLED', :auth_${key}_enabled`,
      )
    expect(values).toMatchObject({
      auth_password_enabled: 'N',
      auth_two_factor_enabled: 'N',
      auth_signup_enabled: 'Y',
    })
  })

  it('rejects legacy storage setting names before connecting', async () => {
    state.readFile.mockResolvedValue(JSON.stringify({ storage_s3_enabled: 'Y' }))
    await expect(runSetupSettings('settings.json')).rejects.toThrow(
      'Unknown setting key: storage_s3_enabled',
    )
    expect(state.connected).not.toHaveBeenCalled()
  })

  const ldapFileBase = Object.fromEntries(
    Object.entries(settings).map(([key, value]) => [
      key.startsWith('auth_') || key === 'app_public_url' ? key : `smtp_${key}`,
      value,
    ]),
  )
  const ldapSettings = {
    auth_ldap_enabled: true,
    auth_ldap_tls_enabled: true,
    auth_ldap_host: 'directory.example.com',
    auth_ldap_port: 636,
    auth_ldap_base_dn: 'dc=example,dc=com',
    auth_ldap_login_attribute: 'uid',
    auth_ldap_bind_dn: 'cn=reader,dc=example,dc=com',
    auth_ldap_bind_password: "reader'password",
    auth_ldap_wallet_path: 'file:/wallet/ldap',
    auth_ldap_wallet_password: "wallet'password",
  }

  it('provisions LDAP through bound secret settings and an exact-port ACL in one transaction', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...ldapFileBase,
        ...ldapSettings,
      }),
    )
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(state.prompts).not.toHaveBeenCalled()
    expect(sql).toContain('APP.odb_acl.add_ldap(:auth_ldap_host, :ldap_port)')
    for (const key of Object.keys(ldapSettings)) {
      expect(sql).toContain(`APP.odb_settings.write('${key.toUpperCase()}', :${key}`)
      expect(sql.split(`APP.odb_settings.write('${key.toUpperCase()}'`)).toHaveLength(2)
    }
    expect(sql).toContain(':auth_ldap_bind_password, :ldap_secret_meta)')
    expect(sql).toContain(':auth_ldap_wallet_password, :ldap_secret_meta)')
    expect(values).toMatchObject({
      ...ldapSettings,
      auth_ldap_enabled: 'Y',
      auth_ldap_tls_enabled: 'Y',
      auth_ldap_port: '636',
      ldap_port: 636,
      ldap_secret_meta: '{"secret":"Y"}',
    })
    expect(sql).not.toContain(ldapSettings.auth_ldap_bind_password)
    expect(sql).not.toContain(ldapSettings.auth_ldap_wallet_password)
    expect(state.connection.commit).toHaveBeenCalledOnce()
    expect(state.connection.execute).toHaveBeenCalledOnce()
  })

  it('preserves LDAP policy and grants when file settings omit LDAP', async () => {
    state.readFile.mockResolvedValue(JSON.stringify(ldapFileBase))
    await runSetupSettings('settings.json')
    const [sql] = state.connection.execute.mock.calls[0]!
    expect(sql).not.toContain('AUTH_LDAP_')
    expect(sql).not.toContain('add_ldap')
  })

  it.each([
    [false, 389, 'N'],
    [true, 636, 'Y'],
  ] as const)(
    'writes explicit TLS=%s with the configured port %i',
    async (tlsEnabled, port, stored) => {
      state.readFile.mockResolvedValue(
        JSON.stringify({
          ...ldapFileBase,
          ...ldapSettings,
          auth_ldap_tls_enabled: tlsEnabled,
          auth_ldap_port: port,
        }),
      )
      await runSetupSettings('settings.json')
      const [sql, values] = state.connection.execute.mock.calls[0]!
      expect(sql).toContain(
        "APP.odb_settings.write('AUTH_LDAP_TLS_ENABLED', :auth_ldap_tls_enabled, NULL)",
      )
      expect(values).toMatchObject({
        auth_ldap_tls_enabled: stored,
        auth_ldap_port: String(port),
        ldap_port: port,
      })
      expect(state.prompts).not.toHaveBeenCalled()
      if (tlsEnabled) expect(state.warn).not.toHaveBeenCalled()
      else
        expect(state.warn).toHaveBeenCalledWith(
          expect.stringContaining('passwords may be sent unencrypted'),
        )
    },
  )

  it('preserves the saved TLS mode when the file omits the optional flag', async () => {
    const { auth_ldap_tls_enabled: _tlsEnabled, ...directorySettings } = ldapSettings
    state.readFile.mockResolvedValue(JSON.stringify({ ...ldapFileBase, ...directorySettings }))
    await runSetupSettings('settings.json')
    expect(state.prompts).not.toHaveBeenCalled()
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(sql).not.toContain('AUTH_LDAP_TLS_ENABLED')
    expect(values).not.toHaveProperty('auth_ldap_tls_enabled')
  })

  it('disables LDAP without removing saved credentials or grants', async () => {
    state.readFile.mockResolvedValue(JSON.stringify({ ...ldapFileBase, auth_ldap_enabled: false }))
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(values).toMatchObject({ auth_ldap_enabled: 'N' })
    expect(sql).not.toContain('AUTH_LDAP_BIND_PASSWORD')
    expect(sql).not.toContain('add_ldap')
    expect(sql).not.toContain('remove_ldap')
  })

  it.each([
    ['auth_ldap_enabled', 'Y'],
    ['auth_ldap_tls_enabled', 'false'],
    ['auth_ldap_tls_enabled', 'N'],
    ['auth_ldap_tls_enabled', 0],
    ['auth_ldap_tls_enabled', null],
    ['auth_ldap_host', 'ldaps://directory.example.com'],
    ['auth_ldap_port', 636.5],
    ['auth_ldap_port', 0],
    ['auth_ldap_port', 65536],
    ['auth_ldap_login_attribute', 'uid)(objectClass=*'],
    ['auth_ldap_bind_password', ''],
    ['auth_ldap_wallet_path', '/wallet/ldap'],
  ])('rejects invalid LDAP setting %s before connecting', async (key, value) => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...ldapFileBase,
        ...ldapSettings,
        [key]: value,
      }),
    )
    await expect(runSetupSettings('settings.json')).rejects.toThrow('Invalid setting')
    expect(state.connected).not.toHaveBeenCalled()
    expect(state.connection.execute).not.toHaveBeenCalled()
  })

  it('prompts for missing LDAP credentials using masked inputs and supports auto-login wallets', async () => {
    const { auth_ldap_bind_password, ...partial } = ldapSettings
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...ldapFileBase,
        ...partial,
        auth_ldap_wallet_password: '',
      }),
    )
    state.prompts.mockResolvedValue({ auth_ldap_bind_password })
    await runSetupSettings('settings.json')
    expect(state.prompts.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ name: 'auth_ldap_bind_password', type: 'password' }),
    ])
    expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
      auth_ldap_wallet_password: '',
    })
  })

  it.each([true, false])('accepts empty wallet settings with LDAP enabled=%s', async (enabled) => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...ldapFileBase,
        ...ldapSettings,
        auth_ldap_enabled: enabled,
        auth_ldap_wallet_path: '',
        auth_ldap_wallet_password: '',
      }),
    )
    await expect(runSetupSettings('settings.json')).resolves.toBe(true)
    expect(state.prompts).not.toHaveBeenCalled()
    expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
      auth_ldap_wallet_path: '',
      auth_ldap_wallet_password: '',
    })
  })

  it.each([true, false])(
    'preserves omitted optional wallet settings with LDAP enabled=%s',
    async (enabled) => {
      const directorySettings = Object.fromEntries(
        Object.entries(ldapSettings).filter(([key]) => !key.startsWith('auth_ldap_wallet_')),
      )
      state.readFile.mockResolvedValue(
        JSON.stringify({
          ...ldapFileBase,
          ...directorySettings,
          auth_ldap_enabled: enabled,
        }),
      )
      await expect(runSetupSettings('settings.json')).resolves.toBe(true)
      expect(state.prompts).not.toHaveBeenCalled()
      const [sql, values] = state.connection.execute.mock.calls[0]!
      expect(sql).not.toContain('AUTH_LDAP_WALLET_')
      expect(values).not.toHaveProperty('auth_ldap_wallet_path')
      expect(values).not.toHaveProperty('auth_ldap_wallet_password')
    },
  )

  it('offers LDAP interactively even when Google is disabled', async () => {
    state.prompts.mockImplementation(async (questions) => {
      const answers: Record<string, unknown> = {
        ...settings,
        ...ldapSettings,
        auth_ldap_wallet_path: '',
        auth_ldap_wallet_password: '',
      }
      return Object.fromEntries(questions.map(({ name }) => [name, answers[name]]))
    })
    await runSetupSettings()
    expect(state.prompts.mock.calls[1]![0]).toEqual([
      expect.objectContaining({ name: 'auth_ldap_enabled', initial: false }),
    ])
    expect(state.connection.execute.mock.calls[0]![0]).toContain('APP.odb_acl.add_ldap(')
    const modeQuestion = state.prompts.mock.calls[2]![0].find(
      (candidate) => candidate.name === 'auth_ldap_tls_enabled',
    )!
    expect(modeQuestion.type).toBe('confirm')
    expect(modeQuestion.initial).toBe(false)
    expect(modeQuestion.validate?.(false)).toBe(true)
    for (const name of ['auth_ldap_wallet_path', 'auth_ldap_wallet_password']) {
      const question = state.prompts.mock.calls[2]![0].find((candidate) => candidate.name === name)!
      expect(question.initial).toBe('')
      expect(question.validate?.('')).toBe(true)
    }
  })

  it('prompts with the requested defaults and masks the password', async () => {
    await runSetupSettings()
    const [questions] = state.prompts.mock.calls[0]!
    expect(questions.map((question: { name: string }) => question.name)).toEqual([
      'auth_google_enabled',
      'host',
      'port',
      'username',
      'password',
      'from_addr',
      'from_name',
      'auth_jwt_issuer',
      'app_public_url',
      'auth_jwt_expiration_seconds',
    ])
    expect(questions).toContainEqual(expect.objectContaining({ name: 'port', initial: 587 }))
    expect(questions).toContainEqual(
      expect.objectContaining({ name: 'app_public_url', initial: 'http://localhost:5173/' }),
    )
    expect(questions).toContainEqual(
      expect.objectContaining({ name: 'password', type: 'password' }),
    )
    expect(questions).toContainEqual(
      expect.objectContaining({
        name: 'from_addr',
        initial: 'admin@odbvue.com',
      }),
    )
    expect(questions).toContainEqual(
      expect.objectContaining({
        name: 'from_name',
        initial: 'Odbvue Admin',
      }),
    )
    expect(
      questions.find((question: { name: string }) => question.name === 'host'),
    ).not.toHaveProperty('initial')
  })

  it('applies a complete file with mixed-case keys without prompting', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        smtp_host: settings.host,
        SMTP_PORT: settings.port,
        Smtp_Username: settings.username,
        smtp_PASSWORD: settings.password,
        SMTP_FROM_ADDR: settings.from_addr,
        smtp_from_name: settings.from_name,
        Auth_Jwt_Issuer: settings.auth_jwt_issuer,
        AUTH_JWT_EXPIRATION_SECONDS: settings.auth_jwt_expiration_seconds,
        App_Public_Url: settings.app_public_url,
        AUTH_GOOGLE_ENABLED: false,
      }),
    )
    await expect(runSetupSettings('settings.json')).resolves.toBe(true)
    expect(state.readFile).toHaveBeenCalledWith('settings.json', 'utf-8')
    expect(state.prompts).not.toHaveBeenCalled()
    expect(state.connection.execute.mock.calls[0]![1]).toEqual(bindings)
    expect(state.connection.commit).toHaveBeenCalledTimes(1)
  })

  it('seeds named S3 endpoints, selects the default and grants exact-host/port ACLs atomically', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({ ...completeSettingsFile, ...storageFileSettings }),
    )
    await expect(runSetupSettings('settings.json')).resolves.toBe(true)
    expect(state.prompts).not.toHaveBeenCalled()
    const [sql, values] = state.connection.execute.mock.calls[0]!
    for (const name of ['s3_enabled', 's3_default_hot_days', 's3_sync_batch_size']) {
      expect(sql).toContain(`APP.odb_settings.write('${name.toUpperCase()}', :${name},`)
    }
    expect(sql).toContain(
      'APP.odb_storage.configure_s3(:s3_0_name, :s3_0_endpoint, :s3_0_region, :s3_0_bucket, :s3_0_access_key_id, :s3_0_secret_access_key, :s3_0_prefix)',
    )
    expect(sql).toContain('APP.odb_storage.use_s3(:s3_default)')
    expect(sql.indexOf('configure_s3(')).toBeLessThan(sql.indexOf('use_s3('))
    expect(sql).toContain('APP.odb_acl.add_http(:s3_0_host, :s3_0_port)')
    expect(values).toMatchObject({
      s3_default: 'stockholm',
      s3_0_name: 'stockholm',
      ...Object.fromEntries(
        Object.entries(storageEndpoint).map(([key, value]) => [`s3_0_${key}`, value]),
      ),
      s3_0_host: 'objects.example.com',
      s3_0_port: 9443,
    })
    expect(values).not.toHaveProperty('s3')
    expect(sql).not.toContain(storageEndpoint.access_key_id)
    expect(sql).not.toContain(storageEndpoint.secret_access_key)
    expect(JSON.stringify(state.success.mock.calls)).not.toContain(
      storageEndpoint.secret_access_key,
    )
    expect(state.connection.execute).toHaveBeenCalledOnce()
    expect(state.connection.commit).toHaveBeenCalledOnce()
  })

  it('imports model metadata and secret URLs with bound values and exact HTTPS ACLs', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...completeSettingsFile,
        knoba_model_catalog: {
          'multilingual-e5-small': {
            ...modelCatalogEntry,
            max_input_bytes: 256,
            distance_metric: 'DOT',
          },
        },
      }),
    )
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(sql).toContain(
      'APP.knb_catalog_setup.configure(:model_0_id, :model_0_model_name, :model_0_label, :model_0_languages, :model_0_dimensions, :model_0_size_mb, :model_0_license, :model_0_entry_name, :model_0_passage_prefix, :model_0_query_prefix, :model_0_url, :model_0_distance_metric, :model_0_max_input_bytes, :model_0_vocabulary_name, :model_0_max_input_tokens)',
    )
    expect(sql).toContain('APP.odb_acl.add_http(:model_0_host, 443)')
    expect(sql).not.toContain(modelCatalogEntry.url)
    expect(values).toMatchObject({
      model_0_id: 'multilingual-e5-small',
      ...Object.fromEntries(
        Object.entries(modelCatalogEntry).map(([key, value]) => [`model_0_${key}`, value]),
      ),
      model_0_host: 'objectstorage.us-ashburn-1.oraclecloud.com',
      model_0_max_input_bytes: 256,
      model_0_distance_metric: 'DOT',
    })
    expect(values).not.toHaveProperty('knoba_model_catalog')
    expect(state.connection.commit).toHaveBeenCalledOnce()
  })

  it('imports multiple models atomically and supplies empty optional prefixes', async () => {
    const { passage_prefix: _passage, query_prefix: _query, ...withoutPrefixes } = modelCatalogEntry
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...completeSettingsFile,
        knoba_model_catalog: {
          small: modelCatalogEntry,
          another: { ...withoutPrefixes, model_name: 'ANOTHER_MODEL' },
        },
      }),
    )
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(sql.match(/knb_catalog_setup\.configure\(/g)).toHaveLength(2)
    expect(values).toMatchObject({
      model_1_id: 'another',
      model_1_model_name: 'ANOTHER_MODEL',
      model_1_passage_prefix: '',
      model_1_query_prefix: '',
      model_1_max_input_bytes: null,
      model_1_distance_metric: 'COSINE',
    })
    expect(state.connection.execute).toHaveBeenCalledOnce()
    expect(state.connection.commit).toHaveBeenCalledOnce()
  })

  it('applies model input limits, metrics and prefixes independently', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...completeSettingsFile,
        knoba_model_catalog: {
          small: { ...modelCatalogEntry, max_input_bytes: 120, distance_metric: 'COSINE' },
          another: {
            ...modelCatalogEntry,
            model_name: 'ANOTHER_MODEL',
            passage_prefix: '',
            query_prefix: '',
            max_input_bytes: 96,
            distance_metric: 'EUCLIDEAN',
          },
        },
      }),
    )
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(sql.match(/knb_catalog_setup\.configure\(/g)).toHaveLength(2)
    expect(values).toMatchObject({
      model_0_max_input_bytes: 120,
      model_0_distance_metric: 'COSINE',
      model_0_passage_prefix: 'passage: ',
      model_0_query_prefix: 'query: ',
      model_1_max_input_bytes: 96,
      model_1_distance_metric: 'EUCLIDEAN',
      model_1_passage_prefix: '',
      model_1_query_prefix: '',
    })
    expect(state.connection.commit).toHaveBeenCalledOnce()
  })

  it('imports a shared vocabulary once and maps both models to its content fingerprint', async () => {
    const config = {
      ...modelCatalogEntry,
      vocabulary_file: 'tokens.json',
      vocabulary_format: 'xlm',
      vocabulary_cased: true,
      max_input_tokens: 512,
    }
    state.readFile
      .mockResolvedValueOnce(
        JSON.stringify({
          ...completeSettingsFile,
          knoba_model_catalog: { small: config, base: { ...config, model_name: 'E5_BASE' } },
        }),
      )
      .mockResolvedValue(
        JSON.stringify({
          model: {
            type: 'Unigram',
            vocab: [
              ['one', 0],
              ['two', 1],
            ],
          },
        }),
      )
    state.connection.execute.mockResolvedValueOnce({ rows: [] })
    await runSetupSettings('settings.json')
    expect(state.connection.executeMany).toHaveBeenCalledOnce()
    expect(state.connection.executeMany.mock.calls[0]).toEqual([
      'INSERT INTO APP.knb_vocabulary_stage (token) VALUES (:token)',
      [{ token: 'one' }, { token: 'two' }],
    ])
    const create = state.connection.execute.mock.calls.find(([sql]) =>
      sql.includes('APP.knb_catalog_setup.create_vocabulary'),
    )
    expect(create?.[1]).toEqual({
      vocabulary_name: expect.stringMatching(/^KNB_V_[A-F0-9]{32}$/),
      vocabulary_format: 'xlm',
      vocabulary_cased: 1,
    })
    const settingsCall = state.connection.execute.mock.calls.find(([sql]) =>
      sql.includes('APP.knb_catalog_setup.configure'),
    )
    expect(settingsCall?.[1]).toMatchObject({
      model_0_vocabulary_name: create?.[1]?.vocabulary_name,
      model_1_vocabulary_name: create?.[1]?.vocabulary_name,
      model_0_max_input_tokens: 512,
      model_1_max_input_tokens: 512,
    })
    expect(state.connection.commit).toHaveBeenCalledOnce()
  })

  it('rejects invalid vocabulary input before opening a database connection', async () => {
    state.readFile
      .mockResolvedValueOnce(
        JSON.stringify({
          ...completeSettingsFile,
          knoba_model_catalog: {
            small: {
              ...modelCatalogEntry,
              vocabulary_file: 'tokens.json',
              vocabulary_format: 'xlm',
              vocabulary_cased: true,
              max_input_tokens: 512,
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({ model: { type: 'Unigram', vocab: [['same'], ['same']] } }),
      )
    await expect(runSetupSettings('settings.json')).rejects.toThrow(
      'Invalid or duplicate model vocabulary tokens',
    )
    expect(state.connected).not.toHaveBeenCalled()
  })

  it('reuses an existing vocabulary without staging tokens', async () => {
    state.readFile
      .mockResolvedValueOnce(
        JSON.stringify({
          ...completeSettingsFile,
          knoba_model_catalog: {
            small: {
              ...modelCatalogEntry,
              vocabulary_file: 'vocab.txt',
              vocabulary_format: 'bert',
              vocabulary_cased: false,
              max_input_tokens: 256,
            },
          },
        }),
      )
      .mockResolvedValueOnce('one\ntwo\n')
    state.connection.execute.mockResolvedValueOnce({ rows: [{ VOCAB_NAME: 'present' }] })
    await runSetupSettings('settings.json')
    expect(state.connection.executeMany).not.toHaveBeenCalled()
    expect(
      state.connection.execute.mock.calls.some(([sql]) =>
        sql.includes('APP.knb_catalog_setup.create_vocabulary'),
      ),
    ).toBe(false)
    expect(state.connection.commit).toHaveBeenCalledOnce()
  })

  it('does not write settings when vocabulary creation fails', async () => {
    state.readFile
      .mockResolvedValueOnce(
        JSON.stringify({
          ...completeSettingsFile,
          knoba_model_catalog: {
            small: {
              ...modelCatalogEntry,
              vocabulary_file: 'vocab.txt',
              vocabulary_format: 'bert',
              vocabulary_cased: false,
              max_input_tokens: 256,
            },
          },
        }),
      )
      .mockResolvedValueOnce('one\ntwo\n')
    state.connection.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error('Vocabulary creation failed'))
    await expect(runSetupSettings('settings.json')).rejects.toThrow('Vocabulary creation failed')
    expect(
      state.connection.execute.mock.calls.some(([sql]) =>
        sql.includes('APP.knb_catalog_setup.configure'),
      ),
    ).toBe(false)
    expect(state.connection.commit).not.toHaveBeenCalled()
  })

  it('rolls back catalog setup if database configuration fails', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...completeSettingsFile,
        knoba_model_catalog: { small: modelCatalogEntry },
      }),
    )
    state.connection.execute.mockRejectedValueOnce(new Error('catalog configuration failed'))
    await expect(runSetupSettings('settings.json')).rejects.toThrow('catalog configuration failed')
    expect(state.connection.rollback).toHaveBeenCalledOnce()
    expect(state.connection.commit).not.toHaveBeenCalled()
    expect(state.success).not.toHaveBeenCalled()
  })

  it.each([
    { 'Invalid ID': modelCatalogEntry },
    { model: { ...modelCatalogEntry, url: 'https://example.com/model.zip' } },
    { model: { ...modelCatalogEntry, url: `${modelCatalogEntry.url}?token=secret` } },
    { model: { ...modelCatalogEntry, dimensions: 0 } },
    { model: { ...modelCatalogEntry, max_input_bytes: 0 } },
    { model: { ...modelCatalogEntry, distance_metric: 'UNKNOWN' } },
    { model: { ...modelCatalogEntry, entry_name: '../model.onnx' } },
    { model: { ...modelCatalogEntry, query_prefix: null } },
    { one: modelCatalogEntry, two: modelCatalogEntry },
    { model: { ...modelCatalogEntry, unexpected: true } },
  ])('rejects invalid model catalog entries before connecting', async (knoba_model_catalog) => {
    state.readFile.mockResolvedValue(
      JSON.stringify({ ...completeSettingsFile, knoba_model_catalog }),
    )
    await expect(runSetupSettings('settings.json')).rejects.toThrow()
    expect(state.connected).not.toHaveBeenCalled()
  })

  it('rejects incomplete named credentials before connecting instead of partially importing', async () => {
    const { secret_access_key: _secretKey, ...incomplete } = storageEndpoint
    state.readFile.mockResolvedValue(
      JSON.stringify({ ...completeSettingsFile, s3: { stockholm: incomplete } }),
    )
    await expect(runSetupSettings('settings.json')).rejects.toThrow(
      'Incomplete S3 configuration: stockholm',
    )
    expect(state.connected).not.toHaveBeenCalled()
    expect(state.prompts).not.toHaveBeenCalled()
  })

  it('imports multiple endpoints without deleting omitted names or embedding secrets in SQL', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...completeSettingsFile,
        ...storageFileSettings,
        s3: {
          stockholm: storageEndpoint,
          backup: {
            ...storageEndpoint,
            endpoint: 'http://backup.example.com:9000',
            secret_access_key: "backup'secret",
          },
        },
      }),
    )
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(sql.match(/odb_storage.configure_s3\(/g)).toHaveLength(2)
    expect(sql.match(/odb_acl.add_http\(/g)).toHaveLength(2)
    expect(values).toMatchObject({
      s3_1_name: 'backup',
      s3_1_host: 'backup.example.com',
      s3_1_port: 9000,
      s3_1_secret_access_key: "backup'secret",
    })
    expect(sql).not.toContain("backup'secret")
    expect(sql).not.toMatch(/DELETE|remove_s3/i)
  })

  it('can select an existing default without reimporting credentials or changing ACLs', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({ ...completeSettingsFile, s3_default: 'backup' }),
    )
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(sql).toContain('odb_storage.use_s3(:s3_default)')
    expect(sql).not.toContain('configure_s3')
    expect(sql).not.toContain('odb_acl.add_http')
    expect(values).toMatchObject({ s3_default: 'backup' })
  })

  it('does not create a storage ACL when no endpoint is supplied', async () => {
    state.readFile.mockResolvedValue(JSON.stringify({ ...completeSettingsFile, s3_enabled: 'N' }))
    await expect(runSetupSettings('settings.json')).resolves.toBe(true)
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(values).toMatchObject({ s3_enabled: 'N' })
    expect(sql).not.toContain('odb_acl.add_http')
  })

  it.each([
    ['https://objects.example.com', 443],
    ['http://objects.example.com', 80],
    ['https://objects.example.com:9443', 9443],
  ])('uses the endpoint-specific ACL port for %s', async (endpoint, port) => {
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...completeSettingsFile,
        ...storageFileSettings,
        s3: { stockholm: { ...storageEndpoint, endpoint } },
      }),
    )
    await runSetupSettings('settings.json')
    expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
      s3_0_host: 'objects.example.com',
      s3_0_port: port,
    })
  })

  it.each([
    'https://objects.example.com/',
    'https://objects.example.com/path',
    'https://user@objects.example.com',
    'https://objects.example.com:65536',
  ])('rejects an invalid S3 endpoint before connecting: %s', async (endpoint) => {
    state.readFile.mockResolvedValue(
      JSON.stringify({ s3: { stockholm: { ...storageEndpoint, endpoint } } }),
    )
    await expect(runSetupSettings('settings.json')).rejects.toThrow('Invalid setting')
    expect(state.connected).not.toHaveBeenCalled()
    expect(state.connection.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['s3', []],
    ['s3', { 'Invalid Name': storageEndpoint }],
    ['s3', { stockholm: { ...storageEndpoint, unknown: 'value' } }],
    ['s3', { stockholm: { ...storageEndpoint, ENDPOINT: storageEndpoint.endpoint } }],
    ['s3', { stockholm: { ...storageEndpoint, prefix: '../escape' } }],
    ['s3', { stockholm: { ...storageEndpoint, secret_access_key: 'key\nnewline' } }],
    ['s3', { stockholm: { ...storageEndpoint, bucket: 'UPPERCASE' } }],
  ])('rejects malformed named configurations before connecting (%s)', async (key, value) => {
    state.readFile.mockResolvedValue(JSON.stringify({ [key]: value }))
    await expect(runSetupSettings('settings.json')).rejects.toThrow()
    expect(state.connected).not.toHaveBeenCalled()
  })

  it('defaults an omitted prefix but preserves an explicitly empty prefix', async () => {
    const { prefix: _prefix, ...withoutPrefix } = storageEndpoint
    state.readFile.mockResolvedValue(
      JSON.stringify({
        ...completeSettingsFile,
        s3: { stockholm: withoutPrefix, empty: { ...storageEndpoint, prefix: '' } },
      }),
    )
    await runSetupSettings('settings.json')
    expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
      s3_0_prefix: 'odbvue',
      s3_1_prefix: '',
    })
  })

  it('uses supplied values and prompts only for missing values', async () => {
    state.readFile.mockResolvedValue(
      JSON.stringify({ smtp_host: 'mail.example.com', smtp_port: 2525 }),
    )
    const { host: _host, port: _port, ...missing } = settings
    state.prompts.mockResolvedValue(missing)
    await expect(runSetupSettings('settings.json')).resolves.toBe(true)
    expect(state.prompts.mock.calls[0]![0].map((question) => question.name)).toEqual([
      'auth_google_enabled',
      'username',
      'password',
      'from_addr',
      'from_name',
      'auth_jwt_issuer',
      'app_public_url',
      'auth_jwt_expiration_seconds',
    ])
    expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
      username: missing.username,
      password: missing.password,
      from_addr: missing.from_addr,
      from_name: missing.from_name,
      auth_jwt_issuer: missing.auth_jwt_issuer,
      jwt_expiration: '900',
      host: 'mail.example.com',
      port: 2525,
      port_value: '2525',
    })
  })

  it.each([
    ['null', 'must contain a JSON object'],
    ['[]', 'must contain a JSON object'],
    ['"settings"', 'must contain a JSON object'],
    ['{"smtp_port":"587"}', 'Invalid setting: smtp_port'],
    ['{"smtp_host":null}', 'Invalid setting: smtp_host'],
    ['{"smtp_password":""}', 'Invalid setting: smtp_password'],
    ['{"smtp_port":0}', 'Invalid setting: smtp_port'],
    ['{"smtp_hots":"mail.example.com"}', 'Unknown setting key'],
    ['{"smtp_port":587,"SMTP_PORT":2525}', 'Duplicate setting key'],
    ['{"host":"mail.example.com"}', 'Unknown setting key'],
    ['{"auth_jwt_secret":""}', 'Invalid setting: auth_jwt_secret'],
    ['{"auth_jwt_secret":"   "}', 'Invalid setting: auth_jwt_secret'],
    ['{"auth_jwt_secret":null}', 'Invalid setting: auth_jwt_secret'],
    ['{"auth_jwt_issuer":"bad issuer"}', 'Invalid setting: auth_jwt_issuer'],
    ['{"auth_jwt_expiration_seconds":"900"}', 'Invalid setting: auth_jwt_expiration_seconds'],
    ['{"auth_jwt_expiration_seconds":86401}', 'Invalid setting: auth_jwt_expiration_seconds'],
    ['{"auth_jwt_expiration":900}', 'Unknown setting key'],
    ['{"app_public_url":null}', 'Invalid setting: app_public_url'],
    ['{"app_public_url":""}', 'Invalid setting: app_public_url'],
    ['{"app_public_url":"javascript:alert(1)"}', 'Invalid setting: app_public_url'],
    ['{"app_public_url":"https://example.com/?next=evil"}', 'Invalid setting: app_public_url'],
    ['{"s3_enabled":"maybe"}', 'Invalid setting: s3_enabled'],
    ['{"s3_default":"Invalid Name"}', 'Invalid setting: s3_default'],
    ['{"s3_endpoint":"https://objects.example.com"}', 'Unknown setting key: s3_endpoint'],
    ['{"s3_default_hot_days":"-1"}', 'Invalid setting: s3_default_hot_days'],
    ['{"s3_sync_batch_size":"101"}', 'Invalid setting: s3_sync_batch_size'],
    [
      '{"app_public_url":"http://localhost:5173/","APP_PUBLIC_URL":"https://example.com/"}',
      'Duplicate setting key',
    ],
  ])('rejects an invalid file before prompting or connecting: %s', async (json, message) => {
    state.readFile.mockResolvedValue(json)
    await expect(runSetupSettings('settings.json')).rejects.toThrow(message)
    expect(state.prompts).not.toHaveBeenCalled()
    expect(state.connected).not.toHaveBeenCalled()
    expect(state.success).not.toHaveBeenCalled()
  })

  it('surfaces malformed JSON and file read errors without connecting', async () => {
    state.readFile.mockResolvedValue('{')
    await expect(runSetupSettings('settings.json')).rejects.toBeInstanceOf(SyntaxError)
    const error = new Error('File not found')
    state.readFile.mockRejectedValue(error)
    await expect(runSetupSettings('missing.json')).rejects.toBe(error)
    expect(state.prompts).not.toHaveBeenCalled()
    expect(state.connected).not.toHaveBeenCalled()
  })

  it('does not apply file values when a missing-value prompt is cancelled', async () => {
    state.readFile.mockResolvedValue('{"smtp_port":2525}')
    state.prompts.mockImplementation(async (_questions, options) => {
      options.onCancel()
      return {}
    })
    await expect(runSetupSettings('settings.json')).resolves.toBe(false)
    expect(state.connected).not.toHaveBeenCalled()
    expect(state.info).toHaveBeenCalledWith(expect.stringContaining('cancelled'))
  })

  it.each(['setup-settings', 'ss'])('accepts the optional file argument via %s', async (name) => {
    state.readFile.mockResolvedValue('{"smtp_port":587}')
    const program = new Command()
    registerSetupSettingsCommand(program)
    await program.parseAsync([name, 'settings.json'], { from: 'user' })
    expect(state.readFile).toHaveBeenCalledWith('settings.json', 'utf-8')
    expect(state.connection.commit).toHaveBeenCalledTimes(1)
    expect(state.fatal).not.toHaveBeenCalled()
  })

  it('writes bound SMTP, JWT, and application URL values and updates the configured schema ACL in one transaction', async () => {
    state.schema = ' app '
    await expect(runSetupSettings()).resolves.toBe(true)
    const [sql, actualBindings] = state.connection.execute.mock.calls[0]!
    expect(actualBindings).toEqual(bindings)
    for (const [id, bind, meta] of [
      ['SMTP_HOST', 'host'],
      ['SMTP_PORT', 'port_value'],
      ['SMTP_USERNAME', 'username'],
      ['SMTP_PASSWORD', 'password', ':smtp_secret_meta'],
      ['SMTP_FROM_ADDR', 'from_addr'],
      ['SMTP_FROM_NAME', 'from_name'],
      ['AUTH_JWT_SECRET', 'jwt_secret', ':jwt_secret_meta'],
      ['AUTH_JWT_ISSUER', 'auth_jwt_issuer'],
      ['AUTH_JWT_EXPIRATION_SECONDS', 'jwt_expiration'],
      ['APP_PUBLIC_URL', 'app_public_url'],
      ['AUTH_GOOGLE_ENABLED', 'google_enabled'],
    ]) {
      const method = 'write'
      expect(sql).toContain(`APP.odb_settings.${method}('${id}', :${bind}, ${meta ?? 'NULL'})`)
    }
    expect(sql).toContain('APP.odb_acl.add_smtp(:host, :port)')
    expect(sql).not.toContain('DECLARE')
    expect(sql).not.toContain('SELECT')
    expect(sql).not.toContain('odb_settings.read')
    expect(sql).not.toContain('odb_acl.remove_smtp')
    expect(sql).not.toContain('rotate_jwt_secret')
    expect(sql).not.toContain('DBMS_NETWORK_ACL_ADMIN')
    expect(sql).not.toContain('dba_host_aces')
    expect(sql).not.toContain(settings.password)
    expect(sql).not.toContain(settings.username)
    expect(sql).not.toContain(settings.app_public_url)
    expect(state.connection.execute).toHaveBeenCalledTimes(1)
    expect(state.connection.commit).toHaveBeenCalledTimes(1)
    expect(state.connection.rollback).not.toHaveBeenCalled()
    expect(state.connection.close).toHaveBeenCalledTimes(1)
    expect(state.success).toHaveBeenCalledTimes(1)
    expect(state.warn).not.toHaveBeenCalled()
  })

  it('accepts Enter on the real number prompt without typing the displayed default', async () => {
    state.prompts.mockImplementation(async (questions) => {
      if (questions[0]?.name === 'auth_ldap_enabled') return { auth_ldap_enabled: false }
      const portQuestion = questions.find((question) => question.name === 'port')!
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const prompt = new NumberPrompt({
        message: 'SMTP port',
        initial: portQuestion.initial,
        validate: portQuestion.validate,
        stdin,
        stdout,
      })
      try {
        expect(prompt.value).toBe('')
        await prompt.submit()
        expect(prompt.error).toBe(false)
        expect(prompt.done).toBe(true)
        expect(prompt.value).toBe(587)
        return { ...settings, port: prompt.value }
      } finally {
        prompt.close()
        stdin.destroy()
        stdout.destroy()
      }
    })
    await expect(runSetupSettings()).resolves.toBe(true)
    expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
      port: 587,
      port_value: '587',
    })
  })

  it('rolls back and surfaces an ACL or settings error without reporting success', async () => {
    const error = new Error('ACL update failed')
    state.connection.execute.mockRejectedValue(error)
    await expect(runSetupSettings()).rejects.toBe(error)
    expect(state.connection.rollback).toHaveBeenCalledTimes(1)
    expect(state.connection.commit).not.toHaveBeenCalled()
    expect(state.connection.close).toHaveBeenCalledTimes(1)
    expect(state.success).not.toHaveBeenCalled()
  })

  it('does not connect or change anything when a prompt is cancelled', async () => {
    state.prompts.mockImplementation(async (_questions, options) => {
      options.onCancel()
      return { host: settings.host }
    })
    await expect(runSetupSettings()).resolves.toBe(false)
    expect(state.config).not.toHaveBeenCalled()
    expect(state.connected).not.toHaveBeenCalled()
    expect(state.info).toHaveBeenCalledWith(expect.stringContaining('cancelled'))
    expect(state.success).not.toHaveBeenCalled()
  })

  it.each([
    { host: '' },
    { host: '*.example.com' },
    { host: 'https://smtp.example.com' },
    { port: 0 },
    { port: 65536 },
    { port: 587.5 },
    { username: '' },
    { password: '' },
    { from_addr: 'invalid' },
    { from_addr: 'a@example.com\r\nBcc: b@example.com' },
    { from_name: '' },
    { from_name: 'Admin\nInjected' },
    { app_public_url: 'example.com' },
    { app_public_url: 'https://example.com/#token=x' },
    { app_public_url: 'https://user:password@example.com/' },
    { app_public_url: 'https://example.com/ bad' },
    { app_public_url: 'https://example.com/<bad>' },
    { app_public_url: 'https://example.com/a&b' },
    { app_public_url: 'https:\\\\example.com' },
    { app_public_url: 'https://example.com/\u0000' },
    { app_public_url: 'https://example.com/' + 'a'.repeat(2000) },
  ])('rejects invalid settings before connecting: %j', async (invalid) => {
    state.prompts.mockResolvedValue({ ...settings, ...invalid })
    await expect(runSetupSettings()).rejects.toThrow('Invalid settings')
    expect(state.connected).not.toHaveBeenCalled()
  })

  it('rejects an unsafe schema identifier before connecting', async () => {
    state.schema = "APP'; DROP USER APP"
    await expect(runSetupSettings()).rejects.toThrow('A valid schema username is required')
    expect(state.connected).not.toHaveBeenCalled()
  })

  it.each([1, 65535])('accepts the port boundary %i', async (port) => {
    state.prompts.mockResolvedValue({ ...settings, port })
    await expect(runSetupSettings()).resolves.toBe(true)
    expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
      port,
      port_value: String(port),
    })
  })
  it('accepts an explicit key only as a bind variable and never logs it', async () => {
    const secret = 'aF'.repeat(32)
    state.readFile.mockResolvedValue(
      JSON.stringify({
        SMTP_HOST: settings.host,
        SMTP_PORT: settings.port,
        SMTP_USERNAME: settings.username,
        SMTP_PASSWORD: settings.password,
        SMTP_FROM_ADDR: settings.from_addr,
        SMTP_FROM_NAME: settings.from_name,
        AUTH_JWT_ISSUER: settings.auth_jwt_issuer,
        AUTH_JWT_EXPIRATION_SECONDS: settings.auth_jwt_expiration_seconds,
        AUTH_JWT_SECRET: secret,
        APP_PUBLIC_URL: settings.app_public_url,
        AUTH_GOOGLE_ENABLED: false,
      }),
    )
    await runSetupSettings('settings.json')
    expect(state.prompts).not.toHaveBeenCalled()
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(values).toMatchObject({ jwt_secret: secret })
    expect(sql).not.toContain(secret)
    expect(
      JSON.stringify([
        ...state.info.mock.calls,
        ...state.success.mock.calls,
        ...state.warn.mock.calls,
      ]),
    ).not.toContain(secret)
  })

  it('normalizes short file text to a deterministic SHA-256 key without logging the text', async () => {
    state.readFile.mockResolvedValue('{"auth_jwt_secret":"abc"}')
    await runSetupSettings('settings.json')
    const [sql, values] = state.connection.execute.mock.calls[0]!
    expect(values).toMatchObject({
      jwt_secret: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    })
    expect(sql).not.toContain("'abc'")
    expect(state.warn).not.toHaveBeenCalled()
    expect(
      JSON.stringify([
        ...state.info.mock.calls,
        ...state.success.mock.calls,
        ...state.warn.mock.calls,
      ]),
    ).not.toContain('abc')
    await runSetupSettings('settings.json')
    expect(state.connection.execute.mock.calls[1]![1]).toEqual(values)
  })

  it('generates a new random key for each setup when no secret is supplied', async () => {
    await runSetupSettings()
    await runSetupSettings()
    const first = state.connection.execute.mock.calls[0]![1]?.jwt_secret
    const second = state.connection.execute.mock.calls[1]![1]?.jwt_secret
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(second).toMatch(/^[0-9a-f]{64}$/)
    expect(second).not.toBe(first)
    expect(state.warn).not.toHaveBeenCalled()
  })

  it('supports ov setup settings with a file', async () => {
    state.readFile.mockResolvedValue('{"auth_jwt_expiration_seconds":900}')
    const program = new Command()
    registerSetupCommand(program)
    await program.parseAsync(['setup', 'settings', 'settings.json'], {
      from: 'user',
    })
    expect(state.readFile).toHaveBeenCalledWith('settings.json', 'utf-8')
    expect(state.connection.commit).toHaveBeenCalledOnce()
    expect(state.fatal).not.toHaveBeenCalled()
  })

  it('prompts only for the application URL when importing an existing complete SMTP/JWT file', async () => {
    const { app_public_url, ...existing } = settings
    state.readFile.mockResolvedValue(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(existing).map(([key, value]) => [
            key.startsWith('auth_') ? key : `smtp_${key}`,
            value,
          ]),
        ),
      ),
    )
    state.prompts.mockResolvedValue({ app_public_url })
    await expect(runSetupSettings('settings.json')).resolves.toBe(true)
    expect(state.prompts.mock.calls[0]![0].map((question) => question.name)).toEqual([
      'app_public_url',
    ])
    expect(state.connection.execute.mock.calls[0]![1]?.app_public_url).toBe(app_public_url)
  })

  it.each(['http://localhost:5173/', 'https://app.example.com/', 'https://example.com/odbvue'])(
    'accepts a valid application base URL: %s',
    async (app_public_url) => {
      state.prompts.mockResolvedValue({ ...settings, app_public_url })
      await runSetupSettings()
      expect(state.connection.execute.mock.calls[0]![1]?.app_public_url).toBe(app_public_url)
    },
  )

  it('does not expose JWT rotation options', () => {
    const program = new Command()
    registerSetupCommand(program)
    registerSetupSettingsCommand(program)
    for (const command of program.commands) {
      expect(command.helpInformation()).not.toContain('--rotate-jwt-secret')
    }
  })

  it.each([1, 86400])('accepts JWT expiration boundary %i', async (seconds) => {
    state.prompts.mockResolvedValue({ ...settings, auth_jwt_expiration_seconds: seconds })
    await runSetupSettings()
    expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
      jwt_expiration: String(seconds),
    })
  })

  it.each([
    { auth_jwt_issuer: '' },
    { auth_jwt_issuer: 'bad\nissuer' },
    { auth_jwt_expiration_seconds: 0 },
    { auth_jwt_expiration_seconds: 86401 },
    { auth_jwt_expiration_seconds: 1.5 },
  ])('rejects invalid prompted JWT configuration before connecting', async (invalid) => {
    state.prompts.mockResolvedValue({ ...settings, ...invalid })
    await expect(runSetupSettings()).rejects.toThrow('Invalid settings')
    expect(state.connected).not.toHaveBeenCalled()
  })

  describe('Google authorization code configuration', () => {
    const google = {
      auth_google_enabled: true,
      auth_google_client_id:
        '1072025622820-jodheg6ka328ga1rgueo0u65q856hmfo.apps.googleusercontent.com',
      auth_google_client_secret: "secret'with:bind",
    }

    it('asks whether to enable Google even when absent from a complete legacy file', async () => {
      const { auth_google_enabled: _enabled, ...legacy } = settings
      state.readFile.mockResolvedValue(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(legacy).map(([key, value]) => [
              key.startsWith('auth_') || key === 'app_public_url' ? key : `smtp_${key}`,
              value,
            ]),
          ),
        ),
      )
      state.prompts.mockResolvedValue({ auth_google_enabled: false })
      await runSetupSettings('settings.json')
      expect(state.prompts.mock.calls[0]![0]).toEqual([
        expect.objectContaining({ name: 'auth_google_enabled', type: 'confirm', initial: true }),
      ])
      expect(state.connection.execute.mock.calls[0]![0]).not.toContain('AUTH_GOOGLE_CLIENT_SECRET')
    })

    it('prompts only for missing enabled configuration and masks the client secret', async () => {
      state.readFile.mockResolvedValue(
        JSON.stringify({
          AUTH_GOOGLE_ENABLED: 'Y',
          GOOGLE_CLIENT_ID: google.auth_google_client_id,
        }),
      )
      state.prompts.mockResolvedValueOnce(settings).mockResolvedValueOnce(google)
      await runSetupSettings('settings.json')
      const questions = state.prompts.mock.calls[1]![0]
      expect(questions.map(({ name }) => name)).toEqual(['auth_google_client_secret'])
      expect(questions).toContainEqual(
        expect.objectContaining({ name: 'auth_google_client_secret', type: 'password' }),
      )
    })

    it.each(['AUTH_GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_ID', 'VITE_GOOGLE_CLIENT_ID'])(
      'accepts case-insensitive client ID alias %s without implicitly enabling Google',
      async (alias) => {
        state.readFile.mockResolvedValue(
          JSON.stringify({ [alias.toLowerCase()]: google.auth_google_client_id }),
        )
        await runSetupSettings('settings.json')
        expect(state.prompts).toHaveBeenCalledTimes(1)
        const [sql, values] = state.connection.execute.mock.calls[0]!
        expect(values?.google_enabled).toBe('N')
        expect(sql).not.toContain('AUTH_GOOGLE_CLIENT_SECRET')
        expect(sql).not.toContain('add_http')
        expect(values).not.toHaveProperty('auth_google_client_id')
      },
    )

    it.each([true, 'Y'])(
      'persists enabled=%s with bound secret metadata and exact HTTPS ACLs',
      async (enabled) => {
        state.readFile.mockResolvedValue(
          JSON.stringify({ ...google, auth_google_enabled: enabled }),
        )
        await runSetupSettings('settings.json')
        const [sql, values] = state.connection.execute.mock.calls[0]!
        expect(values).toMatchObject({
          google_enabled: 'Y',
          auth_google_client_id: google.auth_google_client_id,
          auth_google_client_secret: google.auth_google_client_secret,
          auth_google_redirect_uri: 'http://localhost:5173/api/auth/google/callback',
          google_secret_meta: '{"secret":"Y"}',
        })
        expect(sql).toContain(
          "APP.odb_settings.write('AUTH_GOOGLE_CLIENT_SECRET', :auth_google_client_secret, :google_secret_meta)",
        )
        expect(sql).toContain(
          "APP.odb_settings.write('AUTH_GOOGLE_REDIRECT_URI', :auth_google_redirect_uri, NULL)",
        )
        expect(sql).not.toContain('AUTH_GOOGLE_LINK_REDIRECT_URI')
        expect(values).not.toHaveProperty('auth_google_link_redirect_uri')
        expect(sql).toContain("APP.odb_acl.add_http('www.googleapis.com', 443)")
        expect(sql).toContain("APP.odb_acl.add_http('oauth2.googleapis.com', 443)")
        expect(sql.match(/odb_acl\.add_http/g)).toHaveLength(2)
        expect(sql).not.toContain('WALLET')
        expect(values).not.toHaveProperty('auth_google_wallet_path')
        expect(sql).not.toContain(google.auth_google_client_secret)
        expect(JSON.stringify(state.success.mock.calls)).not.toContain(
          google.auth_google_client_secret,
        )
        expect(state.connection.commit).toHaveBeenCalledOnce()
      },
    )

    it.each([false, 'N'])(
      'preserves existing Google credentials when disabled=%s',
      async (enabled) => {
        state.readFile.mockResolvedValue(
          JSON.stringify({ ...google, auth_google_enabled: enabled }),
        )
        await runSetupSettings('settings.json')
        const [sql, values] = state.connection.execute.mock.calls[0]!
        expect(values?.google_enabled).toBe('N')
        expect(values).not.toHaveProperty('auth_google_client_secret')
        expect(sql).not.toContain('AUTH_GOOGLE_CLIENT_SECRET')
        expect(sql).not.toContain('add_http')
      },
    )

    it.each([
      ['AUTH_GOOGLE_ENABLED', 'true'],
      ['AUTH_GOOGLE_ENABLED', 'yes'],
      ['AUTH_GOOGLE_ENABLED', 1],
      ['AUTH_GOOGLE_CLIENT_ID', 'not-a-client-id'],
      ['AUTH_GOOGLE_CLIENT_SECRET', ''],
      ['AUTH_GOOGLE_REDIRECT_URI', 'http://api.example.com/callback'],
      ['AUTH_GOOGLE_REDIRECT_URI', 'http://localhost.evil.com/callback'],
      ['AUTH_GOOGLE_REDIRECT_URI', 'http://127.1/callback'],
      ['AUTH_GOOGLE_REDIRECT_URI', 'https://*.example.com/callback'],
      ['AUTH_GOOGLE_REDIRECT_URI', 'https://api.example.com/{callback}'],
      ['AUTH_GOOGLE_REDIRECT_URI', 'https://api.example.com/callback?next=evil'],
      ['AUTH_GOOGLE_REDIRECT_URI', 'https://api.example.com/callback#fragment'],
      ['AUTH_GOOGLE_REDIRECT_URI', 'https://user:pass@api.example.com/callback'],
      ['AUTH_GOOGLE_REDIRECT_URI', 'https://api.example.com/callback%0a'],
    ])('rejects invalid file setting %s=%j before prompting or connecting', async (key, value) => {
      state.readFile.mockResolvedValue(JSON.stringify({ [key]: value }))
      await expect(runSetupSettings('settings.json')).rejects.toThrow(
        key === 'AUTH_GOOGLE_REDIRECT_URI' ? 'derived automatically' : 'Invalid setting',
      )
      expect(state.prompts).not.toHaveBeenCalled()
      expect(state.connected).not.toHaveBeenCalled()
    })

    it.each(['GOOGLE_CLIENT_ID', 'VITE_GOOGLE_CLIENT_ID', 'auth_google_client_id'])(
      'rejects duplicate client ID alias %s',
      async (alias) => {
        state.readFile.mockResolvedValue(
          JSON.stringify({
            AUTH_GOOGLE_CLIENT_ID: google.auth_google_client_id,
            [alias]: google.auth_google_client_id,
          }),
        )
        await expect(runSetupSettings('settings.json')).rejects.toThrow('Duplicate setting key')
        expect(state.connected).not.toHaveBeenCalled()
      },
    )

    it.each([
      ['https://app.example.com/', 'https://api.example.com/ords/app/auth/google/callback'],
      ['http://localhost:8080/', 'http://localhost:8080/api/auth/google/callback'],
      ['http://127.0.0.1:8080/', 'http://127.0.0.1:8080/api/auth/google/callback'],
      ['http://[::1]:8080/', 'http://[::1]:8080/api/auth/google/callback'],
    ])(
      'derives the callback for %s without deployment-specific options',
      async (appUrl, redirect) => {
        state.readFile.mockResolvedValue(
          JSON.stringify({
            ...google,
            app_public_url: appUrl,
          }),
        )
        await runSetupSettings('settings.json')
        expect(state.connection.execute.mock.calls[0]![1]).toMatchObject({
          auth_google_redirect_uri: redirect,
        })
        expect(state.info).toHaveBeenCalledWith(
          `Register this Google OAuth redirect URI: ${redirect}`,
        )
        expect(
          state.info.mock.calls.filter(([message]) => message.includes('Google OAuth')),
        ).toHaveLength(1)
      },
    )

    it('rejects the removed wallet option before prompting or connecting', async () => {
      state.readFile.mockResolvedValue(JSON.stringify({ AUTH_GOOGLE_WALLET_PATH: 'file:/wallet' }))
      await expect(runSetupSettings('settings.json')).rejects.toThrow('Unknown setting key')
      expect(state.prompts).not.toHaveBeenCalled()
      expect(state.connected).not.toHaveBeenCalled()
    })

    it.each([
      'auth_google_redirect_uri',
      'AUTH_GOOGLE_REDIRECT_URI',
      'auth_google_link_redirect_uri',
      'AUTH_GOOGLE_LINK_REDIRECT_URI',
    ])('rejects a manually configured callback %s with migration guidance', async (key) => {
      state.readFile.mockResolvedValue(
        JSON.stringify({ [key]: 'https://api.example.com/callback' }),
      )
      await expect(runSetupSettings('settings.json')).rejects.toThrow('derived automatically')
      expect(state.prompts).not.toHaveBeenCalled()
      expect(state.connected).not.toHaveBeenCalled()
    })

    it('does not write a callback when Google is disabled', async () => {
      await runSetupSettings()
      expect(state.connection.execute.mock.calls[0]![0]).not.toContain('AUTH_GOOGLE_REDIRECT_URI')
      expect(state.connection.execute.mock.calls[0]![0]).not.toContain(
        'AUTH_GOOGLE_LINK_REDIRECT_URI',
      )
    })

    it('fails before connecting when production has no configured runtime API URL', async () => {
      state.apiUrl = ''
      state.readFile.mockResolvedValue(
        JSON.stringify({ ...google, app_public_url: 'https://app.example.com/' }),
      )
      await expect(runSetupSettings('settings.json')).rejects.toThrow('runtime.apiUrl')
      expect(state.connected).not.toHaveBeenCalled()
    })

    it.each([
      'http://api.example.com/ords/app/',
      'https://api.example.com/ords/app/?next=evil',
      'https://api.example.com/ords/app/#fragment',
      'https://user:password@api.example.com/',
      'https://api.example.com/%0a',
    ])('rejects an unsafe production API URL %s before connecting', async (apiUrl) => {
      state.apiUrl = apiUrl
      state.readFile.mockResolvedValue(
        JSON.stringify({ ...google, app_public_url: 'https://app.example.com/' }),
      )
      await expect(runSetupSettings('settings.json')).rejects.toThrow('valid HTTPS Google callback')
      expect(state.connected).not.toHaveBeenCalled()
    })

    it('cancels enabled follow-up prompts without connecting', async () => {
      state.prompts.mockResolvedValueOnce({ ...settings, auth_google_enabled: true })
      state.prompts.mockImplementationOnce(async (_questions, options) => {
        options.onCancel()
        return {}
      })
      await expect(runSetupSettings()).resolves.toBe(false)
      expect(state.connected).not.toHaveBeenCalled()
    })

    it('offers only the public client ID as an initial value when enabling interactively', async () => {
      state.prompts.mockResolvedValueOnce({ ...settings, auth_google_enabled: true })
      state.prompts.mockResolvedValueOnce(google)
      await runSetupSettings()
      expect(state.prompts.mock.calls[1]![0].map(({ name }) => name)).toEqual([
        'auth_google_client_id',
        'auth_google_client_secret',
      ])
      expect(state.prompts.mock.calls[1]![0]).toContainEqual(
        expect.objectContaining({
          name: 'auth_google_client_id',
          initial: google.auth_google_client_id,
        }),
      )
      expect(
        state.prompts.mock.calls[1]![0].find(({ name }) => name === 'auth_google_client_secret'),
      ).not.toHaveProperty('initial')
    })

    it('rejects invalid prompted Google values before connecting', async () => {
      state.prompts.mockResolvedValueOnce({ ...settings, auth_google_enabled: true })
      state.prompts.mockResolvedValueOnce({ ...google, auth_google_client_secret: '' })
      await expect(runSetupSettings()).rejects.toThrow('Invalid settings')
      expect(state.connected).not.toHaveBeenCalled()
    })

    it('documents the server-only secret and enabled/alias contract in command help', () => {
      const program = new Command()
      registerSetupSettingsCommand(program)
      let help = ''
      program.commands[0]!.configureOutput({
        writeOut: (text) => {
          help += text
        },
      }).outputHelp()
      expect(help).toContain('AUTH_GOOGLE_ENABLED accepts "Y"/"N" or true/false')
      expect(help).toContain('VITE_GOOGLE_CLIENT_ID')
      expect(help).toContain('redirect URI is derived automatically')
      expect(help).toContain('Never store the client secret in frontend config')
    })
  })

  describe('Google callback URL derivation', () => {
    it.each<[string, string | undefined, string]>([
      ['http://localhost:5173', undefined, 'http://localhost:5173/api/auth/google/callback'],
      [
        'http://localhost:5173///',
        'https://ignored.example.com/',
        'http://localhost:5173/api/auth/google/callback',
      ],
      [
        'https://app.example.com/',
        'https://api.example.com/ords/app///',
        'https://api.example.com/ords/app/auth/google/callback',
      ],
      [
        'https://app.example.com/',
        'https://app.example.com/api/',
        'https://app.example.com/api/auth/google/callback',
      ],
    ])('normalizes %s with API base %s to %s', (appUrl, apiUrl, expected) => {
      expect(deriveGoogleRedirectUri(appUrl, apiUrl)).toBe(expected)
    })

    it.each([
      'http://app.example.com/',
      'http://localhost.evil.com/',
      'http://127.1/',
      'https://*.example.com/',
      'https://app.example.com/{base}',
      'https://app.example.com/%0a',
    ])('rejects unsafe application URL %s', (appUrl) => {
      expect(() => deriveGoogleRedirectUri(appUrl, state.apiUrl)).toThrow('APP_PUBLIC_URL')
    })
  })
})
