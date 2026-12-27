import { readFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import prompts, { type PromptObject } from 'prompts'

import {
  authJwtSettings,
  cond,
  odbAcl,
  odbBlock,
  odbLiteral,
  odbQuery,
  odbSettings,
  odbStorage,
  odbTable,
  splitSqlStatements,
  withConnection,
} from '@odbvue/odb'
import { knbCatalogSetup, knbVocabularyStage } from '@odbvue/db'

import { SecretsStore } from '../adapters/secrets-store.js'
import { ConfigStore } from '../adapters/config-store.js'
import { logger } from '../shared/logger.js'
import { buildConnectionConfig } from './db-exec.js'

type S3EndpointConfig = {
  endpoint: string
  region: string
  bucket: string
  access_key_id: string
  secret_access_key: string
  prefix: string
}

type ModelCatalogEntry = {
  model_name: string
  label: string
  languages: string
  dimensions: number
  distance_metric: string
  max_input_bytes: number | null
  vocabulary_file: string | null
  vocabulary_format: 'xlm' | 'bert' | null
  vocabulary_cased: boolean | null
  max_input_tokens: number | null
  size_mb: number
  license: string
  entry_name: string
  passage_prefix: string
  query_prefix: string
  url: string
}

type PreparedVocabulary = {
  name: string
  format: 'xlm' | 'bert'
  cased: boolean
  tokens: string[]
}

const prepareVocabulary = async (
  file: string,
  model: ModelCatalogEntry,
): Promise<PreparedVocabulary | undefined> => {
  if (model.vocabulary_file === null) return undefined
  if (model.vocabulary_format === null || model.vocabulary_cased === null) {
    throw new Error('Incomplete model vocabulary configuration')
  }
  const contents = await readFile(resolve(dirname(file), model.vocabulary_file), 'utf-8')
  let tokens: unknown[]
  if (model.vocabulary_format === 'xlm') {
    const data: unknown = JSON.parse(contents)
    if (
      data === null ||
      typeof data !== 'object' ||
      !('model' in data) ||
      data.model === null ||
      typeof data.model !== 'object' ||
      !('type' in data.model) ||
      data.model.type !== 'Unigram' ||
      !('vocab' in data.model) ||
      !Array.isArray(data.model.vocab)
    ) {
      throw new Error('Invalid SentencePiece tokenizer vocabulary')
    }
    tokens = data.model.vocab.map((entry: unknown) =>
      Array.isArray(entry) && entry.length >= 1 ? entry[0] : null,
    )
  } else {
    tokens = contents.split(/\r?\n/)
    if (tokens.at(-1) === '') tokens.pop()
  }
  if (
    tokens.length === 0 ||
    tokens.length > 500000 ||
    !tokens.every(
      (token): token is string =>
        typeof token === 'string' &&
        token.length > 0 &&
        Buffer.byteLength(token, 'utf8') <= 4000 &&
        !token.includes('\0') &&
        !token.includes('\r') &&
        !token.includes('\n'),
    ) ||
    new Set(tokens).size !== tokens.length
  ) {
    throw new Error('Invalid or duplicate model vocabulary tokens')
  }
  const digest = createHash('sha256')
    .update(JSON.stringify([model.vocabulary_format, model.vocabulary_cased, tokens]))
    .digest('hex')
    .slice(0, 32)
    .toUpperCase()
  return {
    name: `KNB_V_${digest}`,
    format: model.vocabulary_format,
    cased: model.vocabulary_cased,
    tokens,
  }
}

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
  s3?: Record<string, S3EndpointConfig>
  s3_default?: string
  s3_default_hot_days?: string | number
  s3_sync_batch_size?: string | number
  knoba_model_catalog?: Record<string, ModelCatalogEntry>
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
const storageNameValid = (value: unknown) =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)
const modelTextValid = (field: unknown, length: number, optional = false): field is string =>
  typeof field === 'string' &&
  field.length <= length &&
  (optional || field.trim().length > 0) &&
  [...field].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
const parseModelCatalog = (value: unknown): Record<string, ModelCatalogEntry> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      'Invalid setting: knoba_model_catalog must be an object of model configurations',
    )
  }
  const result: Record<string, ModelCatalogEntry> = {}
  const names = new Set<string>()
  for (const [id, entry] of Object.entries(value)) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 64) {
      throw new Error('Invalid Knoba model catalog ID')
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid Knoba model catalog configuration: ${id}`)
    }
    const config: Record<string, unknown> = {}
    const fields = new Set([
      'model_name',
      'label',
      'languages',
      'dimensions',
      'distance_metric',
      'max_input_bytes',
      'vocabulary_file',
      'vocabulary_format',
      'vocabulary_cased',
      'max_input_tokens',
      'size_mb',
      'license',
      'entry_name',
      'passage_prefix',
      'query_prefix',
      'url',
    ])
    for (const [key, field] of Object.entries(entry)) {
      const normalized = key.toLowerCase()
      if (!fields.has(normalized) || Object.hasOwn(config, normalized)) {
        throw new Error(`Unknown or duplicate Knoba model catalog field: ${id}.${key}`)
      }
      config[normalized] = field
    }
    const { model_name, label, languages, dimensions, size_mb, license, entry_name, url } = config
    const passage_prefix = config.passage_prefix === undefined ? '' : config.passage_prefix
    const query_prefix = config.query_prefix === undefined ? '' : config.query_prefix
    const distance_metric = config.distance_metric === undefined ? 'COSINE' : config.distance_metric
    const max_input_bytes = config.max_input_bytes === undefined ? null : config.max_input_bytes
    const vocabulary_file = config.vocabulary_file === undefined ? null : config.vocabulary_file
    const vocabulary_format =
      config.vocabulary_format === undefined ? null : config.vocabulary_format
    const vocabulary_cased = config.vocabulary_cased === undefined ? null : config.vocabulary_cased
    const max_input_tokens = config.max_input_tokens === undefined ? null : config.max_input_tokens
    if (
      typeof model_name !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9_$#]{0,122}$/.test(model_name) ||
      !modelTextValid(label, 128) ||
      !modelTextValid(languages, 128) ||
      typeof dimensions !== 'number' ||
      !Number.isInteger(dimensions) ||
      dimensions < 1 ||
      dimensions > 65535 ||
      typeof distance_metric !== 'string' ||
      !['COSINE', 'EUCLIDEAN', 'DOT'].includes(distance_metric) ||
      (max_input_bytes !== null &&
        (typeof max_input_bytes !== 'number' ||
          !Number.isInteger(max_input_bytes) ||
          max_input_bytes < 1 ||
          max_input_bytes > 4000)) ||
      (vocabulary_file !== null &&
        (typeof vocabulary_file !== 'string' || vocabulary_file.trim().length === 0)) ||
      (vocabulary_format !== null && vocabulary_format !== 'xlm' && vocabulary_format !== 'bert') ||
      (vocabulary_cased !== null && typeof vocabulary_cased !== 'boolean') ||
      (max_input_tokens !== null &&
        (typeof max_input_tokens !== 'number' ||
          !Number.isInteger(max_input_tokens) ||
          max_input_tokens < 42 ||
          max_input_tokens > 1000)) ||
      ([vocabulary_file, vocabulary_format, vocabulary_cased, max_input_tokens].some(
        (field) => field === null,
      ) &&
        [vocabulary_file, vocabulary_format, vocabulary_cased, max_input_tokens].some(
          (field) => field !== null,
        )) ||
      typeof size_mb !== 'number' ||
      !Number.isFinite(size_mb) ||
      size_mb <= 0 ||
      size_mb > 1000000 ||
      !modelTextValid(license, 64) ||
      typeof entry_name !== 'string' ||
      entry_name.length > 255 ||
      !/^[A-Za-z0-9_.-]+[.]onnx$/i.test(entry_name) ||
      !modelTextValid(passage_prefix, 64, true) ||
      !modelTextValid(query_prefix, 64, true) ||
      typeof url !== 'string' ||
      url.length > 2000 ||
      !/^https:\/\/([a-z0-9-]+\.)*objectstorage\.[a-z0-9-]+\.(oraclecloud\.com|oci\.customer-oci\.com)\/[^\s?#]*\.zip$/i.test(
        url,
      )
    ) {
      throw new Error(
        `Invalid Knoba model catalog configuration: ${id}; no settings or ACLs were changed`,
      )
    }
    if (names.has(model_name.toUpperCase())) throw new Error(`Duplicate Knoba model name: ${id}`)
    names.add(model_name.toUpperCase())
    result[id] = {
      model_name,
      label,
      languages,
      dimensions,
      distance_metric,
      max_input_bytes,
      vocabulary_file,
      vocabulary_format,
      vocabulary_cased,
      max_input_tokens,
      size_mb,
      license,
      entry_name,
      passage_prefix,
      query_prefix,
      url,
    }
  }
  return result
}
const parseS3Endpoints = (value: unknown): Record<string, S3EndpointConfig> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid setting: s3 must be an object of named endpoint configurations')
  }
  const endpoints: Record<string, S3EndpointConfig> = {}
  const validators: Record<string, (value: unknown) => boolean> = {
    endpoint: storageEndpointValid,
    region: storageRegionValid,
    bucket: storageBucketValid,
    access_key_id: storageAccessKeyValid,
    secret_access_key: storageSecretKeyValid,
    prefix: storagePrefixValid,
  }
  for (const [name, entry] of Object.entries(value)) {
    if (!storageNameValid(name)) throw new Error('Invalid S3 configuration name')
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid S3 configuration: ${name}`)
    }
    const config: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(entry)) {
      const normalized = key.toLowerCase()
      if (!Object.hasOwn(validators, normalized)) {
        throw new Error(`Unknown S3 configuration field: ${name}.${key}`)
      }
      if (Object.hasOwn(config, normalized)) {
        throw new Error(`Duplicate S3 configuration field: ${name}.${key}`)
      }
      if (!validators[normalized]!(field)) {
        throw new Error(`Invalid setting: s3.${name}.${key}; no settings or ACLs were changed`)
      }
      config[normalized] = field
    }
    if (
      typeof config.endpoint !== 'string' ||
      typeof config.region !== 'string' ||
      typeof config.bucket !== 'string' ||
      typeof config.access_key_id !== 'string' ||
      typeof config.secret_access_key !== 'string'
    ) {
      throw new Error(`Incomplete S3 configuration: ${name}; no settings or ACLs were changed`)
    }
    endpoints[name] = {
      endpoint: config.endpoint,
      region: config.region,
      bucket: config.bucket,
      access_key_id: config.access_key_id,
      secret_access_key: config.secret_access_key,
      prefix: typeof config.prefix === 'string' ? config.prefix : 'odbvue',
    }
  }
  return endpoints
}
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
  s3_default: storageNameValid,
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
export const runSetupSettings = async (file?: string): Promise<boolean> => {
  const fileSettings: Record<string, unknown> = {}
  if (file !== undefined) {
    const values: unknown = JSON.parse(await readFile(file, 'utf-8'))
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      throw new Error('Settings file must contain a JSON object')
    }
    for (const [key, value] of Object.entries(values)) {
      const normalized = key.toLowerCase()
      if (normalized === 'knoba_model_catalog') {
        if (Object.hasOwn(fileSettings, normalized)) {
          throw new Error(`Duplicate setting key (case-insensitive): ${key}`)
        }
        fileSettings[normalized] = parseModelCatalog(value)
        continue
      }
      if (normalized === 's3') {
        if (Object.hasOwn(fileSettings, 's3')) {
          throw new Error(`Duplicate setting key (case-insensitive): ${key}`)
        }
        fileSettings.s3 = parseS3Endpoints(value)
        continue
      }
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
  const vocabularies = new Map<string, PreparedVocabulary>()
  for (const [id, model] of Object.entries(settings.knoba_model_catalog ?? {})) {
    if (model.vocabulary_file !== null) {
      if (file === undefined) throw new Error('Vocabulary files require a settings file')
      const vocabulary = await prepareVocabulary(file, model)
      if (!vocabulary) throw new Error(`Missing vocabulary for model ${id}`)
      vocabularies.set(id, vocabulary)
    }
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
    ...Object.keys(settings.s3 ?? {}).map((_, index) =>
      odbStorage.configureS3(
        `:s3_${index}_name`,
        `:s3_${index}_endpoint`,
        `:s3_${index}_region`,
        `:s3_${index}_bucket`,
        `:s3_${index}_access_key_id`,
        `:s3_${index}_secret_access_key`,
        `:s3_${index}_prefix`,
      ),
    ),
    ...(settings.s3_default ? [odbStorage.useS3(':s3_default')] : []),
    ...Object.keys(settings.knoba_model_catalog ?? {}).map((_, index) =>
      knbCatalogSetup.configure(
        `:model_${index}_id`,
        `:model_${index}_model_name`,
        `:model_${index}_label`,
        `:model_${index}_languages`,
        `:model_${index}_dimensions`,
        `:model_${index}_size_mb`,
        `:model_${index}_license`,
        `:model_${index}_entry_name`,
        `:model_${index}_passage_prefix`,
        `:model_${index}_query_prefix`,
        `:model_${index}_url`,
        `:model_${index}_distance_metric`,
        `:model_${index}_max_input_bytes`,
        `:model_${index}_vocabulary_name`,
        `:model_${index}_max_input_tokens`,
      ),
    ),
    ...authWrites.map(([id, bind, meta]) => odbSettings.write(odbLiteral(id), `:${bind}`, meta)),
  ]
    .map((call) => `  ${schema}.${call.toSQL()};`)
    .join('\n')
  const googleAcl = settings.auth_google_enabled
    ? ['www.googleapis.com', 'oauth2.googleapis.com']
        .map((host) => `  ${schema}.${odbAcl.addHttp(odbLiteral(host), 443).toSQL()};`)
        .join('\n')
    : ''
  const storageBindings: Record<string, string | number> = {}
  const storageAcl = Object.entries(settings.s3 ?? {})
    .map(([name, config], index) => {
      const endpoint = new URL(config.endpoint)
      storageBindings[`s3_${index}_name`] = name
      for (const [key, value] of Object.entries(config)) {
        storageBindings[`s3_${index}_${key}`] = value
      }
      storageBindings[`s3_${index}_host`] = endpoint.hostname
      storageBindings[`s3_${index}_port`] = Number(
        endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80),
      )
      return `  ${schema}.${odbAcl.addHttp(`:s3_${index}_host`, `:s3_${index}_port`).toSQL()};`
    })
    .join('\n')
  const modelBindings: Record<string, string | number | null> = {}
  const modelEntries = Object.entries(settings.knoba_model_catalog ?? {})
  const modelAcl = modelEntries
    .map(([id, entry], index) => {
      modelBindings[`model_${index}_id`] = id
      for (const [key, field] of Object.entries(entry)) {
        if (['vocabulary_file', 'vocabulary_format', 'vocabulary_cased'].includes(key)) continue
        if (typeof field === 'boolean') throw new Error('Invalid model catalog binding')
        modelBindings[`model_${index}_${key}`] = field
      }
      modelBindings[`model_${index}_vocabulary_name`] = vocabularies.get(id)?.name ?? null
      modelBindings[`model_${index}_host`] = new URL(entry.url).hostname
      return `  ${schema}.${odbAcl.addHttp(`:model_${index}_host`, 443).toSQL()};`
    })
    .join('\n')

  const sql = `BEGIN
${writes}
  ${schema}.${odbAcl.addSmtp(':host', ':port').toSQL()};
${googleAcl}
${storageAcl}
${modelAcl}
${settings.auth_ldap_enabled ? `  ${schema}.${odbAcl.addLdap(':auth_ldap_host', ':ldap_port').toSQL()};` : ''}
END;`

  await withConnection(buildConnectionConfig(false), async (_connection, executor) => {
    const availableVocabularies = odbTable('all_vector_vocab', (table) => ({
      vocabOwner: table.string(128),
      vocabName: table.string(128),
    }))
    const staged = new Set<string>()
    for (const vocabulary of vocabularies.values()) {
      if (staged.has(vocabulary.name)) continue
      staged.add(vocabulary.name)
      const existing = await executor.execute(
        odbQuery()
          .selectFrom(availableVocabularies)
          .select(availableVocabularies.vocabName)
          .where(cond.eq(availableVocabularies.vocabOwner, schema))
          .where(cond.eq(availableVocabularies.vocabName, vocabulary.name)),
      )
      if (!existing.rows) throw new Error('Could not inspect Oracle vocabularies')
      if (existing.rows.length > 0) continue
      const insert = odbQuery()
        .insertInto(knbVocabularyStage)
        .values({ token: '' })
        .resolveSchema(schema)
        .compile()
      for (let start = 0; start < vocabulary.tokens.length; start += 1000) {
        await executor.executeMany(
          insert,
          vocabulary.tokens.slice(start, start + 1000).map((token) => ({ token })),
        )
      }
      const call = knbCatalogSetup
        .createVocabulary(':vocabulary_name', ':vocabulary_format', ':vocabulary_cased')
        .inSchema(schema)
      const block = splitSqlStatements(odbBlock((body) => body.call(call)))[0]
      if (!block) throw new Error('Could not generate Oracle vocabulary setup')
      await executor.run(block, {
        vocabulary_name: vocabulary.name,
        vocabulary_format: vocabulary.format,
        vocabulary_cased: vocabulary.cased ? 1 : 0,
      })
      await executor.execute(odbQuery().deleteFrom(knbVocabularyStage).resolveSchema(schema))
    }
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
        ...storageBindings,
        ...modelBindings,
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
    `SMTP, JWT, application URL, Google, and LDAP settings saved and host ACLs updated for ${schema}.${settings.s3 ? ' Named S3 configurations saved and endpoint ACLs created.' : ''}`,
  )
  return true
}
