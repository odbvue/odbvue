import { odbTable } from '../../schema/table.js'

export const aiModels = odbTable('odb_ai_models', (table) => ({
  id: table.guid().primaryKey().defaultSysGuid(),
  modelLabel: table.string('name', 128).notNull(),
  modelName: table.string(128).notNull(),
  sourceUri: table.string(4000).notNull(),
  status: table.string(16).notNull().default('AVAILABLE'),
  dimensions: table.number().precision(10),
  meta: table.json().default({}).notNull(),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
  updatedAt: table.timestamp(),
}))
  .unique('odb_ai_models_uq_name', (columns) => [columns.modelLabel])
  .unique('odb_ai_models_uq_model', (columns) => [columns.modelName])
  .check(
    'odb_ai_models_chk_status',
    "status IN ('AVAILABLE', 'INSTALLING', 'INSTALLED', 'FAILED', 'REMOVED')",
  )
  .index('odb_ai_models_ix_status', (columns) => [columns.status, columns.modelLabel])

export const aiModelCatalog = odbTable('user_mining_models', (table) => ({
  modelName: table.string('model_name', 128).primaryKey(),
  algorithm: table.string('algorithm', 30),
  miningFunction: table.string('mining_function', 30),
}))

export const aiHuggingFaceModels = odbTable('odb_ai_hf_models', (table) => ({
  id: table.string(600).primaryKey(),
  repository: table.string(255).notNull(),
  revision: table.string(40).notNull(),
  modelPath: table.string(255).notNull(),
  label: table.string(128).notNull(),
  languages: table.string(128).notNull(),
  license: table.string(64).notNull(),
  dimensions: table.number().precision(10),
  modelSizeBytes: table.number().precision(19).notNull(),
  modelSha256: table.string(64),
  distanceMetric: table.string(16).notNull(),
  upstreamRepository: table.string(255).notNull(),
  upstreamRevision: table.string(40).notNull(),
}))

export const aiHuggingFaceState = odbTable('odb_ai_hf_state', (table) => ({
  id: table.string(16).primaryKey(),
  repositories: table.string(2000),
  refreshedAt: table.timestamp(),
}))
