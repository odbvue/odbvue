import { defineService, odbHttp, odbStorage, odbType, type Package } from '@odbvue/odb'

export function registerStorage(pkg: Pick<Package, 'proc'>) {
  const listStorage = pkg.proc(
    'list_storage',
    {
      in: {
        ownerId: odbStorage.types.ownerId,
        after: odbType.json(),
        limit: odbType.integer(),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { ownerId, after, limit, items }, body }) => {
      body.call(odbStorage.list(ownerId, after, limit, items))
    },
  )
  defineService(listStorage, {
    auth: 'authenticated',
    method: 'GET',
    path: '/storage',
    summary: 'List your stored files',
    context: { userId: listStorage.parameters.ownerId },
    query: { cursor: listStorage.parameters.after, limit: listStorage.parameters.limit },
    response: { items: listStorage.parameters.items },
  })

  const uploadStorage = pkg.proc(
    'upload_storage',
    {
      in: {
        ownerId: odbStorage.types.ownerId,
        fileName: odbStorage.types.fileName,
        mimeType: odbStorage.types.mimeType,
        content: odbStorage.types.content,
        meta: odbStorage.types.meta,
      },
      out: { id: odbStorage.types.id },
    },
    ({ params: { ownerId, fileName, mimeType, content, meta, id }, body }) => {
      body.call(odbStorage.write(ownerId, fileName, mimeType, content, meta, id))
    },
  )
  defineService(uploadStorage, {
    auth: 'authenticated',
    method: 'POST',
    path: '/storage',
    summary: 'Upload a binary file (up to 10 MiB)',
    context: { userId: uploadStorage.parameters.ownerId },
    body: { content: uploadStorage.parameters.content },
    query: {
      fileName: uploadStorage.parameters.fileName,
      mimeType: uploadStorage.parameters.mimeType,
      meta: uploadStorage.parameters.meta,
    },
    response: { id: uploadStorage.parameters.id },
  })

  const downloadStorage = pkg.proc(
    'download_storage',
    {
      in: { ownerId: odbStorage.types.ownerId, id: odbStorage.types.id },
    },
    ({ params: { ownerId, id }, body }) => {
      const { fileName, mimeType, fileSize, binaryContent, meta } = body.variables({
        fileName: odbStorage.types.fileName,
        mimeType: odbStorage.types.mimeType,
        fileSize: odbStorage.types.fileSize,
        binaryContent: odbStorage.types.content,
        meta: odbStorage.types.meta,
      })
      body.call(odbStorage.read(ownerId, id, fileName, mimeType, fileSize, binaryContent, meta))
      body.call(odbHttp.download(binaryContent, fileName, mimeType))
    },
  )
  defineService(downloadStorage, {
    auth: 'authenticated',
    method: 'GET',
    path: '/storage/:id',
    summary: 'Download your file',
    responseMediaType: 'application/octet-stream',
    context: { userId: downloadStorage.parameters.ownerId },
    uri: { id: downloadStorage.parameters.id },
  })

  const removeStorage = pkg.proc(
    'remove_storage',
    { in: { ownerId: odbStorage.types.ownerId, id: odbStorage.types.id } },
    ({ params: { ownerId, id }, body }) => body.call(odbStorage.remove(ownerId, id)),
  )
  defineService(removeStorage, {
    auth: 'authenticated',
    method: 'DELETE',
    path: '/storage/:id',
    summary: 'Delete your file',
    context: { userId: removeStorage.parameters.ownerId },
    uri: { id: removeStorage.parameters.id },
  })
}
