import { readFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import prompts, { type PromptObject } from 'prompts'

import { authJwtSettings, odbAcl, odbLiteral, odbSettings, withConnection } from '@odbvue/odb'

import { SecretsStore } from '../adapters/secrets-store.js'
import { ConfigStore } from '../adapters/config-store.js'
import { logger } from '../shared/logger.js'
import { buildConnectionConfig } from './db-exec.js'

type SetupSettings = {
  host: string
  port: number
  username: string
  password: string
  from_addr: string
  from_name: string
  auth_jwt_issuer: string
  auth_jwt_expiration_seconds: number
  auth_jwt_secret?: string
  app_public_url: string
  auth_google_enabled: boolean
  auth_google_client_id?: string
  auth_google_client_secret?: string
  auth_password_enabled?: boolean
  auth_two_factor_enabled?: boolean
  auth_signup_enabled?: boolean
  auth_ldap_enabled?: boolean
  auth_ldap_tls_enabled?: boolean
  auth_ldap_host?: string
  auth_ldap_port?: number
  auth_ldap_base_dn?: string
  auth_ldap_login_attribute?: string
  auth_ldap_bind_dn?: string
  auth_ldap_bind_password?: string
  auth_ldap_wallet_path?: string
  auth_ldap_wallet_password?: string
  s3_enabled?: boolean | 'Y' | 'N'
  s3_endpoint?: string
  s3_region?: string
  s3_bucket?: string
  s3_access_key_id?: string
  s3_secret_access_key?: string
  s3_prefix?: string
  s3_default_hot_days?: string | number
  s3_sync_batch_size?: string | number
}

const hostValid = (value: unknown) =>
  typeof value === 'string' &&
  value.length <= 255 &&
  /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value)
const portValid = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
const credentialValid = (value: unknown) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 2000
const addressValid = (value: unknown) =>
  typeof value === 'string' &&
  value.length <= 240 &&
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value)
const nameValid = (value: unknown) =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.length <= 240 &&
  [...value].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
const storageEnabledValid = (value: unknown) =>
  typeof value === 'boolean' || (typeof value === 'string' && /^[yYnN]$/.test(value))
const storageEnabledValue = (value: boolean | string) =>
  value === true || (typeof value === 'string' && value.toUpperCase() === 'Y') ? 'Y' : 'N'
const storageEndpointValid = (value: unknown) => {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !/^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?$/i.test(value)
  )
    return false
  const port = value.match(/:([0-9]+)$/)?.[1]
  return port === undefined || portValid(Number(port))
}
const storageRegionValid = (value: unknown) =>
  typeof value === 'string' && value.length <= 128 && /^[a-z0-9][a-z0-9-]*$/.test(value)
const storageBucketValid = (value: unknown) =>
  typeof value === 'string' &&
  value.length >= 3 &&
  value.length <= 63 &&
  /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(value)
const storageAccessKeyValid = (value: unknown) =>
  typeof value === 'string' && /^[A-Za-z0-9._/-]{1,128}$/.test(value)
const storageSecretKeyValid = (value: unknown) =>
  typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value)
const storagePrefixValid = (value: unknown) =>
  typeof value === 'string' &&
  value.length <= 256 &&
  (value === '' || (/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) && !value.includes('..')))
const storageIntegerValid = (minimum: number, maximum: number) => (value: unknown) => {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^[0-9]+$/.test(value)
        ? Number(value)
        : NaN
  return Number.isInteger(number) && number >= minimum && number <= maximum
}
const publicUrlValid = (value: unknown): boolean => {
  if (
    typeof value !== 'string' ||
    value.length > 2000 ||
    !/^https?:\/\/[^\s<>"'&?#\\]+$/.test(value) ||
    ![...value].every(
      (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
    )
  )
    return false
  try {
    const url = new URL(value)
    return !!url.hostname && !url.username && !url.password
  } catch (error) {
    if (error instanceof TypeError) return false
    throw error
  }
}

const googleClientIdValid = (value: unknown) =>
  typeof value === 'string' &&
  value.length <= 255 &&
  /^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(value)
const googleEnabledValid = (value: unknown) =>
  typeof value === 'boolean' || value === 'Y' || value === 'N'
const googleEnabled = (value: unknown) => value === true || value === 'Y'
const loopbackHostnames = ['localhost', '127.0.0.1', '[::1]']
const googleRedirectValid = (value: unknown) => {
  if (
    typeof value !== 'string' ||
    !publicUrlValid(value) ||
    /[*{}]|%(?:0[0-9a-f]|1[0-9a-f]|20|7f)/i.test(value)
  )
    return false
  const url = new URL(value)
  const host = value.match(/^https?:\/\/(\[[^\]]+\]|[^/:]+)(?::[0-9]+)?(?:\/|$)/)?.[1]
  if (!host || (!host.startsWith('[') && !hostValid(host))) return false
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && loopbackHostnames.includes(host.toLowerCase()))
  )
}

export const deriveGoogleRedirectUri = (appPublicUrl: string, apiUrl?: string): string => {
  if (!googleRedirectValid(appPublicUrl)) {
    throw new Error('Google sign-in requires a valid HTTPS APP_PUBLIC_URL (HTTP only on loopback)')
  }
  const development = loopbackHostnames.includes(new URL(appPublicUrl).hostname)
  const baseUrl = development ? appPublicUrl : apiUrl
  if (!baseUrl) {
    throw new Error(
      'Google sign-in requires the configured runtime.apiUrl for a non-loopback APP_PUBLIC_URL',
    )
  }
  const redirectUri = `${baseUrl.replace(/\/+$/, '')}/${development ? 'api/' : ''}auth/google/callback`
  if (!googleRedirectValid(redirectUri) || (!development && !redirectUri.startsWith('https://'))) {
    throw new Error('The configured API URL must produce a valid HTTPS Google callback')
  }
  return redirectUri
}
const googleValidators: Record<string, (value: unknown) => boolean> = {
  auth_google_enabled: googleEnabledValid,
  auth_google_client_id: googleClientIdValid,
  auth_google_client_secret: credentialValid,
}
const storageValidators: Record<string, (value: unknown) => boolean> = {
  s3_enabled: storageEnabledValid,
  s3_endpoint: storageEndpointValid,
  s3_region: storageRegionValid,
  s3_bucket: storageBucketValid,
  s3_access_key_id: storageAccessKeyValid,
  s3_secret_access_key: storageSecretKeyValid,
  s3_prefix: storagePrefixValid,
  s3_default_hot_days: storageIntegerValid(0, 36500),
  s3_sync_batch_size: storageIntegerValid(1, 100),
}
const ldapFields = {
  auth_ldap_tls_enabled: {
    label: 'Require LDAPS? (without TLS, LDAP passwords may be sent unencrypted)',
    optional: true,
    initial: false,
    validate: (value: unknown) => typeof value === 'boolean',
  },
  auth_ldap_host: { label: 'LDAP hostname', validate: hostValid },
  auth_ldap_port: {
    label: 'LDAP port (389 for LDAP, 636 for LDAPS)',
    validate: portValid,
    initial: 389,
  },
  auth_ldap_base_dn: { label: 'LDAP search base DN', validate: credentialValid },
  auth_ldap_login_attribute: {
    label: 'LDAP login attribute (uid or sAMAccountName)',
    validate: (value: unknown) =>
      typeof value === 'string' && /^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(value),
    initial: 'uid',
  },
  auth_ldap_bind_dn: { label: 'LDAP search account DN', validate: credentialValid },
  auth_ldap_bind_password: { label: 'LDAP search account password', validate: credentialValid },
  auth_ldap_wallet_path: {
    label: 'LDAPS Oracle wallet path (optional; empty for database-managed trust)',
    optional: true,
    initial: '',
    validate: (value: unknown) =>
      value === '' ||
      (credentialValid(value) && typeof value === 'string' && /^file:.+/.test(value)),
  },
  auth_ldap_wallet_password: {
    label: 'LDAPS wallet password (optional)',
    optional: true,
    initial: '',
    validate: (value: unknown) => typeof value === 'string' && value.length <= 2000,
  },
} as const

const validators: Record<string, (value: unknown) => boolean> = {
  host: hostValid,
  port: portValid,
  username: credentialValid,
  password: credentialValid,
  from_addr: addressValid,
  from_name: nameValid,
  auth_jwt_issuer: (value) => authJwtSettings.issuerValid(value),
  auth_jwt_expiration_seconds: (value) => authJwtSettings.expirationValid(value),
  app_public_url: publicUrlValid,
}
const fileValidators: Record<string, (value: unknown) => boolean> = {
  ...validators,
  auth_jwt_secret: credentialValid,
  ...googleValidators,
  ...storageValidators,
  auth_password_enabled: (value) => typeof value === 'boolean',
  auth_two_factor_enabled: (value) => typeof value === 'boolean',
  auth_signup_enabled: (value) => typeof value === 'boolean',
  auth_ldap_enabled: (value) => typeof value === 'boolean',
  ...Object.fromEntries(Object.entries(ldapFields).map(([key, field]) => [key, field.validate])),
}

const settingsValid = (settings: Record<string, unknown>): settings is SetupSettings =>
  Object.entries(validators).every(([name, validate]) => validate(settings[name])) &&
  Object.entries(storageValidators).every(
    ([name, validate]) => settings[name] === undefined || validate(settings[name]),
  ) &&
  typeof settings.auth_google_enabled === 'boolean' &&
  (!settings.auth_google_enabled ||
    Object.entries(googleValidators).every(([name, validate]) => validate(settings[name])))
const storageConfigComplete = (settings: SetupSettings) => {
  const configured =
    settings.s3_endpoint !== undefined ||
    settings.s3_enabled === true ||
    settings.s3_enabled === 'Y'
  return (
    !configured ||
    ['s3_endpoint', 's3_region', 's3_bucket', 's3_access_key_id', 's3_secret_access_key'].every(
      (name) => settings[name as keyof SetupSettings] !== undefined,
    )
  )
}

export const runSetupSettings = async (file?: string): Promise<boolean> => {
  const fileSettings: Record<string, unknown> = {}
  if (file !== undefined) {
    const values: unknown = JSON.parse(await readFile(file, 'utf-8'))
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      throw new Error('Settings file must contain a JSON object')
    }
    for (const [key, value] of Object.entries(values)) {
      const normalized = key.toLowerCase()
      if (['auth_google_redirect_uri', 'auth_google_link_redirect_uri'].includes(normalized)) {
        throw new Error(
          `${normalized.toUpperCase()} is derived automatically; remove it from the settings file`,
        )
      }
      const name = ['vite_google_client_id', 'google_client_id'].includes(normalized)
        ? 'auth_google_client_id'
        : normalized.startsWith('smtp_')
          ? normalized.slice('smtp_'.length)
          : normalized
      if (
        (!normalized.startsWith('smtp_') &&
          !normalized.startsWith('auth_jwt_') &&
          !normalized.startsWith('auth_google_') &&
          !normalized.startsWith('auth_ldap_') &&
          !normalized.startsWith('s3_') &&
          !['auth_password_enabled', 'auth_two_factor_enabled', 'auth_signup_enabled'].includes(
            normalized,
          ) &&
          !['vite_google_client_id', 'google_client_id'].includes(normalized) &&
          normalized !== 'app_public_url') ||
        !Object.hasOwn(fileValidators, name)
      ) {
        throw new Error(`Unknown setting key: ${key}`)
      }
      if (Object.hasOwn(fileSettings, name)) {
        throw new Error(`Duplicate setting key (case-insensitive): ${key}`)
      }
      if (!fileValidators[name]!(value)) {
        throw new Error(`Invalid setting: ${key}; no settings or ACLs were changed`)
      }
      if (name === 's3_enabled' && (typeof value === 'boolean' || typeof value === 'string')) {
        fileSettings[name] = storageEnabledValue(value)
      } else if (name === 's3_default_hot_days' || name === 's3_sync_batch_size') {
        fileSettings[name] = String(value)
      } else if (
        name === 'auth_jwt_secret' &&
        typeof value === 'string' &&
        !authJwtSettings.secretValid(value)
      ) {
        fileSettings[name] = createHash('sha256').update(value, 'utf8').digest('hex')
      } else {
        fileSettings[name] = value
      }
    }
  }

  let cancelled = false
  const questions: PromptObject[] = [
    {
      type: 'confirm',
      name: 'auth_google_enabled',
      message: 'Enable Google sign-in (backend authorization code flow)?',
      initial: true,
    },
    {
      type: 'text',
      name: 'host',
      message: 'SMTP host',
      validate: (value) => hostValid(value) || 'Enter an SMTP hostname (no URL or wildcard)',
    },
    {
      type: 'number',
      name: 'port',
      message: 'SMTP port',
      initial: 587,
      validate: (value) =>
        portValid(value === '' ? 587 : value) || 'Enter an integer port from 1 to 65535',
    },
    {
      type: 'text',
      name: 'username',
      message: 'SMTP username',
      validate: (value) =>
        credentialValid(value) || 'Enter an SMTP username (up to 2000 characters)',
    },
    {
      type: 'password',
      name: 'password',
      message: 'SMTP password',
      validate: (value) =>
        credentialValid(value) || 'Enter an SMTP password (up to 2000 characters)',
    },
    {
      type: 'text',
      name: 'from_addr',
      message: 'SMTP from address',
      initial: 'admin@odbvue.com',
      validate: (value) => addressValid(value) || 'Enter a valid sender email address',
    },
    {
      type: 'text',
      name: 'from_name',
      message: 'SMTP from name',
      initial: 'Odbvue Admin',
      validate: (value) =>
        nameValid(value) || 'Enter a sender name without control characters (up to 240 characters)',
    },
    {
      type: 'text',
      name: 'auth_jwt_issuer',
      message: 'JWT issuer',
      initial: authJwtSettings.defaultIssuer,
      validate: (value) =>
        authJwtSettings.issuerValid(value) || 'Enter 1-255 visible ASCII characters (no spaces)',
    },
    {
      type: 'text',
      name: 'app_public_url',
      message: 'Public application URL (for account emails and Google sign-in)',
      initial: 'http://localhost:5173/',
      validate: (value) =>
        publicUrlValid(value) ||
        'Enter an absolute HTTP(S) URL without credentials, query strings, or fragments',
    },
    {
      type: 'number',
      name: 'auth_jwt_expiration_seconds',
      message: 'JWT expiration (seconds)',
      initial: authJwtSettings.defaultExpirationSeconds,
      validate: (value) =>
        authJwtSettings.expirationValid(
          value === '' ? authJwtSettings.defaultExpirationSeconds : value,
        ) || `Enter an integer from 1 to ${authJwtSettings.maxExpirationSeconds}`,
    },
  ]
  const missingQuestions = questions.filter(
    (question) => !Object.hasOwn(fileSettings, String(question.name)),
  )
  const answers: Record<string, unknown> = missingQuestions.length
    ? await prompts(missingQuestions, {
        onCancel: () => {
          cancelled = true
        },
      })
    : {}
  const settings: Record<string, unknown> = { ...fileSettings, ...answers }
  if (Object.hasOwn(fileSettings, 'auth_google_enabled')) {
    settings.auth_google_enabled = googleEnabled(fileSettings.auth_google_enabled)
  }
  if (!cancelled && settings.auth_google_enabled === true) {
    const googleQuestions: PromptObject[] = [
      {
        type: 'text',
        name: 'auth_google_client_id',
        message: 'Google OAuth client ID',
        initial: '1072025622820-jodheg6ka328ga1rgueo0u65q856hmfo.apps.googleusercontent.com',
        validate: (value) => googleClientIdValid(value) || 'Enter a Google OAuth client ID',
      },
      {
        type: 'password',
        name: 'auth_google_client_secret',
        message: 'Google OAuth client secret',
        validate: (value) => credentialValid(value) || 'Enter a Google OAuth client secret',
      },
    ]
    const missingGoogle = googleQuestions.filter(
      (question) => !Object.hasOwn(settings, String(question.name)),
    )
    if (missingGoogle.length) {
      Object.assign(
        settings,
        await prompts(missingGoogle, {
          onCancel: () => {
            cancelled = true
          },
        }),
      )
    }
  }
  if (!cancelled && file === undefined) {
    Object.assign(
      settings,
      await prompts(
        [
          {
            type: 'confirm',
            name: 'auth_ldap_enabled',
            message: 'Enable LDAP sign-in (LDAP first, local only when not found)?',
            initial: false,
          },
        ],
        {
          onCancel: () => {
            cancelled = true
          },
        },
      ),
    )
  }
  if (!cancelled && settings.auth_ldap_enabled === true) {
    const ldapQuestions: PromptObject[] = Object.entries(ldapFields)
      .filter(
        ([key, field]) =>
          !Object.hasOwn(settings, key) && !(file !== undefined && 'optional' in field),
      )
      .map(([name, field]) => ({
        type:
          name === 'auth_ldap_tls_enabled'
            ? 'confirm'
            : name.endsWith('_password')
              ? 'password'
              : name.endsWith('_port')
                ? 'number'
                : 'text',
        name,
        message: field.label,
        ...('initial' in field ? { initial: field.initial } : {}),
        validate: (value: unknown) => field.validate(value) || `Invalid ${field.label}`,
      }))
    if (ldapQuestions.length) {
      Object.assign(
        settings,
        await prompts(ldapQuestions, {
          onCancel: () => {
            cancelled = true
          },
        }),
      )
    }
  }
  const storageConfigurationRequested =
    settings.s3_endpoint !== undefined ||
    settings.s3_enabled === true ||
    settings.s3_enabled === 'Y'
  if (!cancelled && storageConfigurationRequested) {
    const storageQuestions: PromptObject[] = [
      {
        type: 'text',
        name: 's3_endpoint',
        message: 'S3-compatible endpoint base URL (no path or trailing slash)',
        validate: (value) =>
          storageEndpointValid(value) ||
          'Enter an HTTP(S) endpoint URL with a valid hostname and optional port',
      },
      {
        type: 'text',
        name: 's3_region',
        message: 'S3 signing region',
        validate: (value) => storageRegionValid(value) || 'Enter a valid S3 signing region',
      },
      {
        type: 'text',
        name: 's3_bucket',
        message: 'S3 bucket name (lowercase)',
        validate: (value) => storageBucketValid(value) || 'Enter a valid lowercase bucket name',
      },
      {
        type: 'password',
        name: 's3_access_key_id',
        message: 'S3 access key ID',
        validate: (value) => storageAccessKeyValid(value) || 'Enter a valid S3 access key ID',
      },
      {
        type: 'password',
        name: 's3_secret_access_key',
        message: 'S3 secret access key',
        validate: (value) => storageSecretKeyValid(value) || 'Enter a valid S3 secret access key',
      },
    ]
    const missingStorage = storageQuestions.filter(
      (question) => !Object.hasOwn(settings, String(question.name)),
    )
    if (missingStorage.length) {
      Object.assign(
        settings,
        await prompts(missingStorage, {
          onCancel: () => {
            cancelled = true
          },
        }),
      )
    }
  }

  if (cancelled) {
    logger.info('Settings setup cancelled. No settings or ACLs were changed.')
    return false
  }
  if (typeof settings.s3_enabled === 'boolean') {
    settings.s3_enabled = storageEnabledValue(settings.s3_enabled)
  }
  for (const key of ['s3_default_hot_days', 's3_sync_batch_size'] as const) {
    if (settings[key] !== undefined) settings[key] = String(settings[key])
  }
  if (!settingsValid(settings)) {
    throw new Error('Invalid settings; no settings or ACLs were changed')
  }
  if (!storageConfigComplete(settings)) {
    throw new Error('Invalid storage settings; no settings or ACLs were changed')
  }
  if (
    settings.auth_ldap_enabled &&
    !Object.entries(ldapFields).every(
      ([key, field]) =>
        ('optional' in field && settings[key as keyof SetupSettings] === undefined) ||
        field.validate(settings[key as keyof SetupSettings]),
    )
  ) {
    throw new Error('Invalid LDAP settings; no settings or ACLs were changed')
  }

  const schema = new SecretsStore().get('ODBVUE_ADB_SCHEMA_USERNAME')?.trim().toUpperCase()
  if (!schema || !/^[A-Z][A-Z0-9_$#]{0,127}$/.test(schema)) {
    throw new Error('A valid schema username is required in ODBVUE_ADB_SCHEMA_USERNAME')
  }
  const settingWrites: [string, string, string?][] = [
    ['SMTP_HOST', 'host'],
    ['SMTP_PORT', 'port_value'],
    ['SMTP_USERNAME', 'username'],
    ['SMTP_PASSWORD', 'password', ':smtp_secret_meta'],
    ['SMTP_FROM_ADDR', 'from_addr'],
    ['SMTP_FROM_NAME', 'from_name'],
    ['APP_PUBLIC_URL', 'app_public_url'],
  ]
  const storageWrites: typeof settingWrites = (
    [
      ['S3_ENABLED', 's3_enabled'],
      ['S3_ENDPOINT', 's3_endpoint'],
      ['S3_REGION', 's3_region'],
      ['S3_BUCKET', 's3_bucket'],
      ['S3_ACCESS_KEY_ID', 's3_access_key_id', ':storage_access_key_meta'],
      ['S3_SECRET_ACCESS_KEY', 's3_secret_access_key', ':storage_secret_key_meta'],
      ['S3_PREFIX', 's3_prefix'],
      ['S3_DEFAULT_HOT_DAYS', 's3_default_hot_days'],
      ['S3_SYNC_BATCH_SIZE', 's3_sync_batch_size'],
    ] as typeof settingWrites
  ).filter(([, bind]) => Object.hasOwn(settings, bind))
  const authWrites: typeof settingWrites = [
    ['AUTH_JWT_SECRET', 'jwt_secret', ':jwt_secret_meta'],
    ['AUTH_JWT_ISSUER', 'auth_jwt_issuer'],
    ['AUTH_JWT_EXPIRATION_SECONDS', 'jwt_expiration'],
    ['AUTH_GOOGLE_ENABLED', 'google_enabled'],
  ]
  const googleBindings: Record<string, string> = {
    google_enabled: settings.auth_google_enabled ? 'Y' : 'N',
    smtp_secret_meta: JSON.stringify({ label: 'SMTP password', type: 'string', secret: 'Y' }),
    jwt_secret_meta: JSON.stringify({
      label: 'JWT signing secret',
      type: 'password',
      secret: 'Y',
      rules: [{ type: 'custom', params: 'jwt-secret' }],
    }),
  }
  if (storageWrites.length > 0) {
    googleBindings.storage_access_key_meta = JSON.stringify({
      label: 'S3 access key ID',
      type: 'password',
      secret: 'Y',
    })
    googleBindings.storage_secret_key_meta = JSON.stringify({
      label: 'S3 secret access key',
      type: 'password',
      secret: 'Y',
    })
  }
  for (const key of [
    'auth_password_enabled',
    'auth_two_factor_enabled',
    'auth_signup_enabled',
    'auth_ldap_enabled',
  ] as const) {
    if (settings[key] !== undefined) {
      authWrites.push([key.toUpperCase(), key])
      googleBindings[key] = settings[key] ? 'Y' : 'N'
    }
  }
  for (const key of Object.keys(ldapFields) as Array<keyof typeof ldapFields>) {
    if (settings[key] !== undefined) {
      const value = settings[key]
      googleBindings[key] = typeof value === 'boolean' ? (value ? 'Y' : 'N') : String(value)
      authWrites.push([
        key.toUpperCase(),
        key,
        key.endsWith('_password') ? ':ldap_secret_meta' : undefined,
      ])
      if (key.endsWith('_password'))
        googleBindings.ldap_secret_meta = JSON.stringify({ secret: 'Y' })
    }
  }
  if (settings.auth_google_enabled) {
    for (const [id, bind] of [
      ['AUTH_GOOGLE_CLIENT_ID', 'auth_google_client_id'],
      ['AUTH_GOOGLE_CLIENT_SECRET', 'auth_google_client_secret'],
    ] as const satisfies ReadonlyArray<readonly [string, keyof SetupSettings]>) {
      googleBindings[bind] = String(settings[bind])
      authWrites.push([
        id,
        bind,
        id === 'AUTH_GOOGLE_CLIENT_SECRET' ? ':google_secret_meta' : undefined,
      ])
    }
    const development = loopbackHostnames.includes(new URL(settings.app_public_url).hostname)
    googleBindings.auth_google_redirect_uri = deriveGoogleRedirectUri(
      settings.app_public_url,
      development ? undefined : new ConfigStore().getConfig().runtime?.apiUrl,
    )
    authWrites.push(['AUTH_GOOGLE_REDIRECT_URI', 'auth_google_redirect_uri'])
    googleBindings.google_secret_meta = JSON.stringify({ secret: 'Y' })
  }
  const writes = [
    ...settingWrites.map(([id, bind, meta]) => odbSettings.write(odbLiteral(id), `:${bind}`, meta)),
    ...storageWrites.map(([id, bind, meta]) => odbSettings.write(odbLiteral(id), `:${bind}`, meta)),
    ...authWrites.map(([id, bind, meta]) => odbSettings.write(odbLiteral(id), `:${bind}`, meta)),
  ]
    .map((call) => `  ${schema}.${call.toSQL()};`)
    .join('\n')
  const googleAcl = settings.auth_google_enabled
    ? ['www.googleapis.com', 'oauth2.googleapis.com']
        .map((host) => `  ${schema}.${odbAcl.addHttp(odbLiteral(host), 443).toSQL()};`)
        .join('\n')
    : ''
  const storageEndpoint = settings.s3_endpoint ? new URL(settings.s3_endpoint) : undefined
  const storageAcl = storageEndpoint
    ? `  ${schema}.${odbAcl.addHttp(':storage_endpoint_host', ':storage_endpoint_port').toSQL()};`
    : ''

  const sql = `BEGIN
${writes}
  ${schema}.${odbAcl.addSmtp(':host', ':port').toSQL()};
${googleAcl}
${storageAcl}
${settings.auth_ldap_enabled ? `  ${schema}.${odbAcl.addLdap(':auth_ldap_host', ':ldap_port').toSQL()};` : ''}
END;`

  await withConnection(buildConnectionConfig(false), async (_connection, executor) => {
    await executor.transaction(async (tx) => {
      const { auth_jwt_secret, auth_jwt_expiration_seconds } = settings
      const values = Object.fromEntries(
        Object.entries(settings).filter(
          ([name]) => Object.hasOwn(validators, name) || Object.hasOwn(storageValidators, name),
        ),
      )
      delete values.auth_jwt_expiration_seconds
      await tx.run(sql, {
        ...values,
        ...googleBindings,
        ...(settings.auth_ldap_enabled ? { ldap_port: settings.auth_ldap_port } : {}),
        ...(storageEndpoint
          ? {
              storage_endpoint_host: storageEndpoint.hostname,
              storage_endpoint_port: Number(
                storageEndpoint.port || (storageEndpoint.protocol === 'https:' ? 443 : 80),
              ),
            }
          : {}),
        port_value: String(settings.port),
        jwt_secret: auth_jwt_secret ?? randomBytes(32).toString('hex'),
        jwt_expiration: String(auth_jwt_expiration_seconds),
      })
    })
  })
  if (settings.auth_google_enabled) {
    logger.info(
      `Register this Google OAuth redirect URI: ${googleBindings.auth_google_redirect_uri}`,
    )
  }
  if (settings.auth_ldap_enabled && settings.auth_ldap_tls_enabled === false) {
    logger.warn(
      'LDAP TLS is disabled: directory passwords may be sent unencrypted. Use LDAPS in production.',
    )
  }
  logger.success(
    `SMTP, JWT, application URL, Google, and LDAP settings saved and host ACLs updated for ${schema}.${storageEndpoint ? ' S3 storage settings saved and endpoint ACL created.' : ''}`,
  )
  return true
}
