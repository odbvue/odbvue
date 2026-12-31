import { odbSettings } from '@odbvue/odb'

export function knobaSettings() {
  return odbSettings.seed(
    { id: 'KNOBA_CHUNK_SIZE', value: '160', meta: { label: 'Knoba chunk size', type: 'number' } },
    {
      id: 'KNOBA_CHUNK_OVERLAP',
      value: '24',
      meta: { label: 'Knoba chunk overlap', type: 'number' },
    },
    {
      id: 'KNOBA_CHUNK_BY',
      value: 'auto',
      meta: { label: 'Knoba chunk unit', type: 'string' },
    },
    {
      id: 'KNOBA_CHUNK_SPLIT',
      value: 'sentence',
      meta: { label: 'Knoba chunk splitting', type: 'string' },
    },
    {
      id: 'KNOBA_CHUNK_NORMALIZE',
      value: 'all',
      meta: { label: 'Knoba chunk normalization', type: 'string' },
    },
    {
      id: 'KNOBA_RETRIEVAL_LIMIT',
      value: '5',
      meta: { label: 'Knoba retrieval limit', type: 'number' },
    },
    {
      id: 'KNOBA_SEARCH_MODE',
      value: 'SEMANTIC',
      meta: { label: 'Knoba search mode (SEMANTIC, KEYWORD or HYBRID)', type: 'string' },
    },
    {
      id: 'KNOBA_VECTOR_CANDIDATE_LIMIT',
      value: '100',
      meta: { label: 'Knoba vector candidate limit', type: 'number' },
    },
    {
      id: 'KNOBA_TEXT_CANDIDATE_LIMIT',
      value: '100',
      meta: { label: 'Knoba text candidate limit', type: 'number' },
    },
    {
      id: 'KNOBA_RRF_K',
      value: '60',
      meta: { label: 'Knoba reciprocal rank fusion constant', type: 'number' },
    },
    {
      id: 'KNOBA_RETRIEVAL_MAX_PER_DOCUMENT',
      value: '2',
      meta: { label: 'Knoba passages per document', type: 'number' },
    },
    {
      id: 'KNOBA_RETRIEVAL_MAX_DISTANCE',
      value: '{}',
      meta: { label: 'Knoba maximum distances by model (JSON)', type: 'string' },
    },
    {
      id: 'KNOBA_INDEX_BUDGET_SECONDS',
      value: '55',
      meta: { label: 'Knoba indexing time budget (seconds)', type: 'number' },
    },
    {
      id: 'KNOBA_EMBEDDING_BATCH_SIZE',
      value: '16',
      meta: { label: 'Knoba embedding batch size', type: 'number' },
    },
    {
      id: 'KNOBA_MAX_FILE_SIZE_MB',
      value: '25',
      meta: { label: 'Knoba maximum file size (MiB)', type: 'number' },
    },
    {
      id: 'KNOBA_MAX_EXTRACTED_CHARS',
      value: '500000',
      meta: { label: 'Knoba maximum extracted characters', type: 'number' },
    },
    {
      id: 'KNOBA_MAX_CHUNKS_PER_DOCUMENT',
      value: '1000',
      meta: { label: 'Knoba maximum chunks per document', type: 'number' },
    },
    {
      id: 'KNOBA_ACTIVE_MODEL',
      value: 'DOC_MODEL',
      meta: { label: 'Knoba active embedding model', type: 'string' },
    },
    {
      id: 'KNOBA_MODEL_MAX_INPUT_BYTES',
      value: '{}',
      meta: { label: 'Knoba model input byte limits (JSON)', type: 'string' },
    },
    {
      id: 'KNOBA_MODEL_PREFIXES',
      value: '{}',
      meta: { label: 'Knoba model prefixes (JSON)', type: 'string' },
    },
    {
      id: 'KNOBA_HUGGINGFACE_REPOSITORIES',
      value: '[]',
      meta: { label: 'Knoba Hugging Face model collections (JSON)', type: 'string' },
    },
    {
      id: 'KNOBA_MODEL_DISTANCE_METRICS',
      value: '{}',
      meta: { label: 'Knoba model distance metrics (JSON)', type: 'string' },
    },
  )
}
