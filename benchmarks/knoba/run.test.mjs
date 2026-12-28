import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { evaluate } from './run.mjs'

test('scores recall, reciprocal rank, irrelevant passages and no-answer questions', () => {
  const questions = [{ relevant: ['a', 'b'] }, { relevant: ['c'] }, { relevant: [] }]
  const results = [
    { items: [{ fileName: 'x' }, { fileName: 'a' }, { fileName: 'a' }], latencyMs: 10 },
    { items: [{ fileName: 'c' }], latencyMs: 20 },
    { items: [{ fileName: 'x' }], latencyMs: 30 },
  ]
  const report = evaluate(questions, results, 3)
  assert.equal(report.recallAtK, 0.75)
  assert.equal(report.meanReciprocalRank, 0.75)
  assert.equal(report.irrelevantResultFrequency, 0.4)
  assert.equal(report.noAnswerResultFrequency, 1)
  assert.equal(report.meanLatencyMs, 20)
  assert.equal(report.p95LatencyMs, 30)
})

test('benchmark uploads, waits, searches and records a report', async () => {
  const dataset = JSON.parse(await readFile(new URL('./dataset.json', import.meta.url), 'utf8'))
  const documents = []
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    let result
    if (url.pathname === '/knoba/documents' && request.method === 'POST') {
      const id = String(documents.length + 1)
      documents.push({
        id,
        fileName: url.searchParams.get('fileName'),
        status: 'READY',
        searchStatus: 'READY',
      })
      result = { id }
    } else if (url.pathname === '/knoba/documents') {
      result = { items: documents }
    } else if (url.pathname === '/knoba/jobs') {
      result = {
        items: documents.map((document) => ({
          documentId: document.id,
          jobType: 'INDEX',
          totalChunks: 1,
        })),
      }
    } else if (url.pathname === '/knoba/chat/search') {
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const question = dataset.questions.find((item) => item.question === body.question)
      result = { items: question.relevant.map((fileName) => ({ fileName })) }
    } else {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const reportPath = join(tmpdir(), `knoba-evaluation-${randomUUID()}.json`)
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL('./run.mjs', import.meta.url)), reportPath],
      {
        env: {
          ...process.env,
          KNOBA_BENCH_URL: `http://127.0.0.1:${address.port}/`,
          KNOBA_BENCH_TOKEN: 'test',
        },
      },
    )
    const report = JSON.parse(await readFile(reportPath, 'utf8'))
    assert.equal(report.dataset, 'knoba-synthetic-v2')
    assert.equal(report.generatedChunks, dataset.documents.length)
    assert.equal(report.recallAtK, 1)
    assert.equal(report.noAnswerResultFrequency, 0)
    assert.equal(report.results.length, dataset.questions.length)
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
    await unlink(reportPath).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
  }
})

test('comparison rejects reports from different datasets', async () => {
  const paths = ['v1', 'v2'].map((version) =>
    join(tmpdir(), `knoba-evaluation-${version}-${randomUUID()}.json`),
  )
  try {
    await Promise.all(
      paths.map((path, index) =>
        writeFile(path, JSON.stringify({ dataset: `knoba-synthetic-v${index + 1}` })),
      ),
    )
    await assert.rejects(
      promisify(execFile)(process.execPath, [
        fileURLToPath(new URL('./run.mjs', import.meta.url)),
        '--compare',
        ...paths,
      ]),
      /different or unspecified datasets/,
    )
  } finally {
    await Promise.all(paths.map((path) => unlink(path)))
  }
})

test('dataset contains unique source names and valid answerable and unanswerable questions', async () => {
  const dataset = JSON.parse(await readFile(new URL('./dataset.json', import.meta.url), 'utf8'))
  const names = new Set(dataset.documents.map((document) => document.name))
  assert.equal(names.size, dataset.documents.length)
  assert.ok(dataset.documents.length >= 10 && dataset.documents.length <= 20)
  assert.ok(dataset.questions.length >= 30 && dataset.questions.length <= 50)
  assert.ok(dataset.questions.some((question) => question.relevant.length === 0))
  assert.ok(dataset.questions.some((question) => question.relevant.length > 0))
  for (const question of dataset.questions) {
    for (const name of question.relevant) assert.ok(names.has(name))
  }
})
