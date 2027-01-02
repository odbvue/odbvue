// Settings capability: `odb_settings_store` table and the `odb_settings` PL/SQL package,
// both defined in TypeScript. The package owns the CRUD logic and raises transport-independent
// ODB errors; ORDS exposure, HTTP status mapping and authorization belong to the application package.

import {
  cond,
  type PlsqlReference,
  type PlsqlRenderable,
  type PlsqlType,
  type PlsqlValue,
} from '../../schema/attribute.js'
import type { ProcedureBody } from '../../schema/package.js'
import { odbQuery } from '../../query/index.js'
import { odbDbmsLob, odbOracle } from '../../oracle/index.js'
import { plsqlBlock, qualify } from '../../schema/ddl.js'
import { PACKAGE_NAME } from './constants.js'
import { odbSettingsPackage } from './package.js'
import { settingsStore } from './tables.js'
import { settingsTypes, type SettingMeta } from './types.js'

export { odbSettingsPackage } from './package.js'
export { settingsStore } from './tables.js'
export type { SettingMeta } from './types.js'

export interface SettingReadOptions<T extends PlsqlType> {
  /** Strings are literal IDs; typed values can supply a dynamic ID. */
  id: string | PlsqlValue<'VARCHAR2'>
  into: PlsqlReference<T>
}

export interface IntegerSettingReadOptions extends SettingReadOptions<'NUMBER'> {
  min?: number
  max?: number
  onInvalid: (body: ProcedureBody) => void
}

function readStoredSetting<T extends PlsqlType>(
  body: ProcedureBody,
  options: SettingReadOptions<T>,
  value: PlsqlRenderable,
): ProcedureBody {
  return body.query(
    odbQuery()
      .selectFrom(settingsStore)
      .select(value)
      .into(options.into)
      .where(cond.eq(settingsStore.id, options.id)),
  )
}

function lit(text: string): string {
  return `'${text.replace(/'/g, "''")}'`
}

/** Installable settings capability plus typed calls into `odb_settings`. */
export const odbSettings = {
  toSQLUp(options: { schema?: string } = {}): string {
    return [settingsStore.toSQLUp(options), odbSettingsPackage.toSQLUp(options)].join('\n')
  },

  toSQLDown(options: { schema?: string } = {}): string {
    return [odbSettingsPackage.toSQLDown(options), settingsStore.toSQLDown(options)].join('\n')
  },

  /** Parameter types for declaring procedures that pass settings through, without knowing the table. */
  types: settingsTypes,

  /** `odb_settings.list(<after>, <limit>, <items>)`; a `NULL` limit returns up to 50 settings. */
  list(after: PlsqlRenderable, limit: PlsqlRenderable, items: PlsqlRenderable) {
    return odbSettingsPackage.list(after, limit, items)
  },

  /** `odb_settings.read(<id>, <value>, <meta>)` with OUT `value` and `meta`. */
  read(id: PlsqlRenderable, value: PlsqlRenderable, meta: PlsqlRenderable) {
    return odbSettingsPackage.read(id, value, meta)
  },

  /** Reads the stored CLOB without decryption; preserves native SELECT INTO errors. */
  readStoredValue(body: ProcedureBody, options: SettingReadOptions<'CLOB'>): ProcedureBody {
    return readStoredSetting(body, options, settingsStore.value)
  },

  /** Reads a bounded stored string without decryption, optionally transforming it before assignment. */
  readStoredString(
    body: ProcedureBody,
    options: SettingReadOptions<'VARCHAR2'> & {
      length: number
      transform?: (value: PlsqlValue<'VARCHAR2'>) => PlsqlValue<'VARCHAR2'>
    },
  ): ProcedureBody {
    if (!Number.isInteger(options.length) || options.length < 1 || options.length > 32767) {
      throw new Error('odbSettings.readStoredString(): length must be an integer from 1 to 32767.')
    }
    const value = odbDbmsLob.substr(settingsStore.value, options.length, 1)
    return readStoredSetting(body, options, options.transform ? options.transform(value) : value)
  },

  /** Converts the first 2000 stored characters without decryption using Oracle TO_NUMBER. */
  readStoredNumber(body: ProcedureBody, options: SettingReadOptions<'NUMBER'>): ProcedureBody {
    return readStoredSetting(
      body,
      options,
      odbOracle.toNumber(odbDbmsLob.substr(settingsStore.value, 2000, 1)),
    )
  },

  /** Reads without decryption and rejects null, fractional and out-of-range values. */
  readStoredInteger(body: ProcedureBody, options: IntegerSettingReadOptions): ProcedureBody {
    const { into, min, max, onInvalid } = options
    if (
      (min !== undefined && !Number.isFinite(min)) ||
      (max !== undefined && !Number.isFinite(max)) ||
      (min !== undefined && max !== undefined && min > max)
    ) {
      throw new Error('odbSettings.readStoredInteger(): bounds must be finite and ordered.')
    }
    odbSettings.readStoredNumber(body, options)
    return body.ifThen(
      cond.or([
        cond.isNull(into),
        ...(min === undefined ? [] : [cond.lt(into, min)]),
        ...(max === undefined ? [] : [cond.gt(into, max)]),
        cond.ne(into, odbOracle.trunc(into)),
      ]),
      onInvalid,
    )
  },

  /** Reads for presentation without decrypting secrets or loading the master key. */
  readMasked(id: PlsqlRenderable, value: PlsqlRenderable, meta: PlsqlRenderable) {
    return odbSettingsPackage.readMasked(id, value, meta)
  },
  /** `odb_settings.write(<id>, <value>, <meta>)`; null meta keeps metadata; secret and readonly persist. */
  write(id: PlsqlRenderable, value: PlsqlRenderable, meta: PlsqlRenderable = 'NULL') {
    return odbSettingsPackage.write(id, value, meta)
  },

  /** Updates an existing setting's value against its metadata without changing metadata. */
  updateValue(id: PlsqlRenderable, value: PlsqlRenderable) {
    return odbSettingsPackage.updateValue(id, value)
  },

  /** `odb_settings.remove(<id>)`. */
  remove(id: PlsqlRenderable) {
    return odbSettingsPackage.remove(id)
  },

  /**
   * Migration artifact that upserts settings through `odb_settings.write` and removes
   * them on rollback. Install it after `odbSettings`. Secret values must be empty;
   * supply credentials later through bind variables, not migration literals.
   */
  seed(...settings: Array<{ id: string; value: string; meta?: SettingMeta }>) {
    if (settings.length === 0)
      throw new Error('odbSettings.seed(): at least one setting is required.')
    const validateSecrets = () => {
      for (const setting of settings) {
        if (setting.meta?.secret === 'Y' && setting.value !== '') {
          throw new Error('odbSettings.seed(): Secret values must not be embedded in migrations.')
        }
      }
    }
    validateSecrets()
    return {
      toSQLUp({ schema }: { schema?: string } = {}): string {
        validateSecrets()
        const pkg = qualify(PACKAGE_NAME, schema)
        return settings
          .map((s) =>
            plsqlBlock(
              `${pkg}.write(${lit(s.id)}, ${lit(s.value)}, ${s.meta ? lit(JSON.stringify(s.meta)) : 'NULL'})`,
            ),
          )
          .join('\n')
      },
      toSQLDown({ schema }: { schema?: string } = {}): string {
        const pkg = qualify(PACKAGE_NAME, schema)
        return settings
          .toReversed()
          .map((s) => plsqlBlock(`${pkg}.remove(${lit(s.id)})`))
          .join('\n')
      },
    }
  },
}
