import { readFile, writeFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

export function evaluate(questions, results, k) {
  if (!Number.isInteger(k) || k < 1 || questions.length !== results.length) {
    throw new Error('Invalid evaluation inputs')
  }
  let recall = 0
  let reciprocalRank = 0
  let answerable = 0
  let irrelevant = 0
  let returned = 0
  let noAnswer = 0
  let noAnswerWithResults = 0
  const latencies = []
  for (let i = 0; i < questions.length; i++) {
    const relevant = new Set(questions[i].relevant)
    const items = results[i].items.slice(0, k)
    latencies.push(results[i].latencyMs)
    returned += items.length
    irrelevant += items.filter((item) => !relevant.has(item.fileName)).length
    if (relevant.size === 0) {
      noAnswer++
      if (items.length) noAnswerWithResults++
      continue
    }
    answerable++
    const found = new Set(items.map((item) => item.fileName).filter((name) => relevant.has(name)))
    recall += found.size / relevant.size
    const rank = items.findIndex((item) => relevant.has(item.fileName))
    if (rank !== -1) reciprocalRank += 1 / (rank + 1)
  }
  const sorted = [...latencies].sort((a, b) => a - b)
  return {
    k,
    recallAtK: answerable ? recall / answerable : null,
    meanReciprocalRank: answerable ? reciprocalRank / answerable : null,
    irrelevantResultFrequency: returned ? irrelevant / returned : null,
    noAnswerResultFrequency: noAnswer ? noAnswerWithResults / noAnswer : null,
    meanLatencyMs: latencies.reduce((sum, value) => sum + value, 0) / latencies.length,
    p95LatencyMs: sorted[Math.ceil(sorted.length * 0.95) - 1],
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--compare' && args.length === 3) {
    const reports = await Promise.all(
      args.slice(1).map(async (path) => JSON.parse(await readFile(path, 'utf8'))),
    )
    if (!reports[0].dataset || reports[0].dataset !== reports[1].dataset) {
      throw new Error('Cannot compare reports from different or unspecified datasets')
    }
    console.log(JSON.stringify({ baseline: reports[0], candidate: reports[1] }, null, 2))
    return
  }
  if (args.length < 1 || args.length > 2) {
    throw new Error(
      'Usage: node run.mjs <report.json> [baseline-chunk-count] | --compare <baseline.json> <candidate.json>',
    )
  }
  const base = process.env.KNOBA_BENCH_URL
  const token = process.env.KNOBA_BENCH_TOKEN
  if (!base || !token) throw new Error('Set KNOBA_BENCH_URL and KNOBA_BENCH_TOKEN')
  const baseUrl = new URL(base.endsWith('/') ? base : `${base}/`)
  if (
    baseUrl.protocol !== 'https:' &&
    baseUrl.hostname !== 'localhost' &&
    baseUrl.hostname !== '127.0.0.1'
  ) {
    throw new Error('Use HTTPS unless benchmarking localhost')
  }
  const dataset = JSON.parse(await readFile(new URL('./dataset.json', import.meta.url), 'utf8'))
  const request = async (path, options = {}) => {
    const response = await fetch(new URL(path, baseUrl), {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...options.headers },
    })
    if (!response.ok)
      throw new Error(`${options.method ?? 'GET'} ${path} failed with HTTP ${response.status}`)
    if (response.status === 204) return null
    return response.json()
  }
  const pages = async (path) => {
    const items = []
    let cursor
    do {
      const query = new URLSearchParams({ limit: '100' })
      if (cursor) query.set('cursor', typeof cursor === 'string' ? cursor : JSON.stringify(cursor))
      const page = await request(`${path}?${query}`)
      items.push(...page.items)
      cursor = page.nextCursor
    } while (cursor)
    return items
  }
  if ((await pages('knoba/documents')).length) {
    throw new Error(
      'Benchmark requires an empty, isolated Knoba corpus; no documents were uploaded',
    )
  }
  const started = performance.now()
  const documentIds = new Set()
  for (const document of dataset.documents) {
    const content = Buffer.from(document.text, 'utf8')
    const query = new URLSearchParams({
      fileName: document.name,
      mimeType: 'text/plain',
      fileSize: String(content.length),
    })
    const uploaded = await request(`knoba/documents?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: content,
    })
    documentIds.add(uploaded.id)
  }
  const deadline = Date.now() + 30 * 60 * 1000
  while (true) {
    const documents = (await pages('knoba/documents')).filter((item) => documentIds.has(item.id))
    const failed = documents.find((item) => item.status === 'FAILED')
    if (failed) throw new Error(`Indexing failed for ${failed.fileName}: ${failed.error}`)
    if (
      documents.length === documentIds.size &&
      documents.every((item) => item.searchStatus === 'READY')
    )
      break
    if (Date.now() >= deadline) throw new Error('Timed out waiting for indexing')
    await new Promise((resolve) => setTimeout(resolve, 5000))
  }
  const indexingDurationMs = performance.now() - started
  const jobs = await pages('knoba/jobs')
  const latest = new Map()
  for (const job of jobs) {
    if (job.jobType === 'INDEX' && documentIds.has(job.documentId) && !latest.has(job.documentId)) {
      latest.set(job.documentId, job)
    }
  }
  const suppliedChunkCount = args[1] === undefined ? null : Number(args[1])
  if (
    suppliedChunkCount !== null &&
    (!Number.isInteger(suppliedChunkCount) || suppliedChunkCount < 1)
  ) {
    throw new Error('Baseline chunk count must be a positive integer')
  }
  const generatedChunks =
    latest.size === documentIds.size &&
    [...latest.values()].every((job) => Number.isInteger(job.totalChunks))
      ? [...latest.values()].reduce((sum, job) => sum + job.totalChunks, 0)
      : suppliedChunkCount
  if (generatedChunks === null) {
    console.warn(
      'Chunk counts are unavailable; record the independently measured count in the report',
    )
  }
  const results = []
  for (const { question } of dataset.questions) {
    const start = performance.now()
    const result = await request('knoba/chat/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, limit: 5 }),
    })
    results.push({ items: result.items, latencyMs: performance.now() - start })
  }
  const report = {
    dataset: 'knoba-synthetic-v2',
    documentCount: dataset.documents.length,
    questionCount: dataset.questions.length,
    indexingDurationMs,
    generatedChunks,
    ...evaluate(dataset.questions, results, 5),
    results,
  }
  await writeFile(args[0], `${JSON.stringify(report, null, 2)}\n`)
  console.log(`Report written to ${args[0]}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
