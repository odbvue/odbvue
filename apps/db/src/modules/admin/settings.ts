import {
  cond,
  defineService,
  odbOracle,
  odbQuery,
  odbSettings,
  odbType,
  settingsStore,
  type Package,
} from '@odbvue/odb'
import { searchPageInputs, requiredAudit } from './shared.js'

export function registerSettings(pkg: Pick<Package, 'proc'>) {
  const listSettings = pkg.proc(
    'list_settings',
    { in: searchPageInputs, out: { items: odbType.resultset() } },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(settingsStore)
          .select([
            settingsStore.id,
            settingsStore.secret,
            settingsStore.readonly,
            settingsStore.meta,
          ])
          .selectAs(
            odbOracle.caseWhen(
              cond.eq(settingsStore.secret, 'N'),
              settingsStore.value,
              odbOracle.toClob('NULL'),
              'CLOB',
            ),
            settingsStore.value,
          )
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(settingsStore.id), term), 0),
            ]),
          )
          .orderBy(settingsStore.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listSettings, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/settings',
    summary: 'List settings by ID with JSON metadata without returning secret values',
    query: {
      cursor: listSettings.parameters.after,
      limit: listSettings.parameters.limit,
      search: listSettings.parameters.search,
    },
    response: { items: listSettings.parameters.items },
  })

  const updateSetting = pkg.proc(
    'update_setting',
    { in: { id: odbSettings.types.id, value: odbSettings.types.value, actorId: odbType.guid() } },
    ({ params: { id, value, actorId }, body }) => {
      body.savepoint('admin_mutation')
      body.call(odbSettings.updateValue(id, value))
      requiredAudit(body, actorId, 'admin.setting.update', 'setting', id)
    },
  )
  defineService(updateSetting, {
    auth: { roles: ['admin'] },
    auditAuthorization: {
      action: 'admin.setting.update',
      targetType: 'setting',
      targetParameter: 'id',
    },
    module: 'admin',
    basePath: '/admin',
    method: 'PUT',
    path: '/settings/:id',
    summary: 'Update an existing setting without returning its value',
    uri: { id: updateSetting.parameters.id },
    context: { userId: updateSetting.parameters.actorId },
    body: { value: updateSetting.parameters.value },
    responseStatus: 204,
  })
}
