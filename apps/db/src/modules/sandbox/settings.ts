import {
  cond,
  defineService,
  odbQuery,
  odbSettings,
  odbType,
  settingsStore,
  type Package,
} from '@odbvue/odb'

export function registerSettings(pkg: Pick<Package, 'proc'>) {
  const listSettings = pkg.proc(
    'list_settings',
    {
      in: {
        after: odbType.json(),
        limit: odbType.integer(),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.call(odbSettings.list(after, limit, items))
    },
  )
  defineService(listSettings, {
    auth: { roles: ['admin'] },
    method: 'GET',
    path: '/settings',
    summary: 'List settings',
    query: { cursor: listSettings.parameters.after, limit: listSettings.parameters.limit },
    response: { items: listSettings.parameters.items },
  })

  const readSetting = pkg.proc(
    'read_setting',
    {
      in: { id: odbSettings.types.id },
      out: {
        value: odbSettings.types.value,
        meta: odbSettings.types.meta,
        readonly: settingsStore.readonly,
      },
    },
    ({ params: { id, value, meta, readonly }, body }) => {
      body.call(odbSettings.readMasked(id, value, meta))
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(settingsStore.readonly)
          .into(readonly)
          .where(cond.eq(settingsStore.id, id)),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('SETTING_NOT_FOUND'))
    },
  )
  defineService(readSetting, {
    auth: { roles: ['admin'] },
    method: 'GET',
    path: '/settings/:id',
    summary: 'Read a setting',
    uri: { id: readSetting.parameters.id },
    response: {
      value: readSetting.parameters.value,
      meta: readSetting.parameters.meta,
      readonly: readSetting.parameters.readonly,
    },
  })

  const writeSetting = pkg.proc(
    'write_setting',
    {
      in: {
        id: odbSettings.types.id,
        value: odbSettings.types.value,
      },
    },
    ({ params: { id, value }, body }) => {
      body.call(odbSettings.updateValue(id, value))
    },
  )
  defineService(writeSetting, {
    auth: { roles: ['admin'] },
    method: 'PUT',
    path: '/settings/:id',
    summary: 'Update an existing setting value',
    uri: { id: writeSetting.parameters.id },
    body: { value: writeSetting.parameters.value },
  })
}
