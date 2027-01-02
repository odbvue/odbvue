import { ref } from 'vue'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'

export type DocumentReference = {
  id: string
  fileName: string
  fileSize: number
  mimeType?: string
}

export function documentReference(
  row: unknown,
  idKey: 'id' | 'documentId',
): DocumentReference | undefined {
  if (
    !row ||
    typeof row !== 'object' ||
    !('fileName' in row) ||
    typeof row.fileName !== 'string' ||
    !('fileSize' in row) ||
    typeof row.fileSize !== 'number'
  )
    return
  const id = idKey === 'id' ? 'id' in row && row.id : 'documentId' in row && row.documentId
  if (typeof id !== 'string') return
  return {
    id,
    fileName: row.fileName,
    fileSize: row.fileSize,
    mimeType: 'mimeType' in row && typeof row.mimeType === 'string' ? row.mimeType : undefined,
  }
}

export function useDocumentActions() {
  const http = useHttp()
  const ui = useUi()
  const showPreview = ref(false)
  const preview = ref<{ id: string; mimeType: string }>()

  function previewDocument(document: DocumentReference) {
    if (document.mimeType === undefined) {
      ui.error('knoba.previewFailed')
      return
    }
    preview.value = { id: document.id, mimeType: document.mimeType }
    showPreview.value = true
  }

  async function downloadDocument(document: DocumentReference) {
    await ui.action('knoba.downloadDocument', () =>
      http.download(
        `/knoba/documents/${encodeURIComponent(document.id)}/download`,
        document.fileName,
        {
          expectedSize: document.fileSize,
        },
      ),
    )
  }

  return { previewDocument, downloadDocument, preview, showPreview }
}
