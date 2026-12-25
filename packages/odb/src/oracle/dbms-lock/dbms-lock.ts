import {
  PlsqlExpression,
  PlsqlStatement,
  renderPlsql,
  type PlsqlRenderable,
} from '../../schema/attribute.js'

/** Session-scoped scheduler locks that survive commits. */
export const odbDbmsLock = {
  allocate(name: PlsqlRenderable, handle: PlsqlRenderable): PlsqlStatement {
    return new PlsqlStatement(
      `DBMS_LOCK.ALLOCATE_UNIQUE(lockname => ${renderPlsql(name)}, lockhandle => ${renderPlsql(handle)})`,
    )
  },
  request(handle: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression(
      'NUMBER',
      `DBMS_LOCK.REQUEST(lockhandle => ${renderPlsql(handle)}, lockmode => DBMS_LOCK.X_MODE, timeout => 0, release_on_commit => FALSE)`,
    )
  },
  release(handle: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression('NUMBER', `DBMS_LOCK.RELEASE(${renderPlsql(handle)})`)
  },
}
