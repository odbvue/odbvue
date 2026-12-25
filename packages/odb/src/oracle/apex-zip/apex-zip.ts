import { PlsqlExpression, renderPlsql, type PlsqlRenderable } from '../../schema/attribute.js'
import type { OdbTypeDescriptor } from '../../schema/package.js'

/** Typed access to unencrypted ZIP entries through Oracle APEX. */
export const odbZip = {
  entriesType: {
    type: 'APEX_ZIP.T_DIR_ENTRIES',
  } satisfies OdbTypeDescriptor<'APEX_ZIP.T_DIR_ENTRIES'>,

  entries(zip: PlsqlRenderable): PlsqlExpression<'APEX_ZIP.T_DIR_ENTRIES'> {
    return new PlsqlExpression(
      'APEX_ZIP.T_DIR_ENTRIES',
      `APEX_ZIP.GET_DIR_ENTRIES(${renderPlsql(zip)})`,
    )
  },

  contains(entries: PlsqlRenderable, name: PlsqlRenderable): PlsqlExpression<'BOOLEAN'> {
    return new PlsqlExpression('BOOLEAN', `${renderPlsql(entries)}.EXISTS(${renderPlsql(name)})`)
  },

  uncompressedLength(entries: PlsqlRenderable, name: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression(
      'NUMBER',
      `${renderPlsql(entries)}(${renderPlsql(name)}).uncompressed_length`,
    )
  },

  file(
    zip: PlsqlRenderable,
    entries: PlsqlRenderable,
    name: PlsqlRenderable,
  ): PlsqlExpression<'BLOB'> {
    return new PlsqlExpression(
      'BLOB',
      `APEX_ZIP.GET_FILE_CONTENT(${renderPlsql(zip)}, ${renderPlsql(entries)}(${renderPlsql(name)}))`,
    )
  },
}
