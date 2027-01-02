import { cond, odbLiteral, plsqlExpr } from '../../../schema/attribute.js'
import { odbType, type PackageImpl } from '../../../schema/package.js'
import { odbDbmsLob, odbOracle, odbUtlHttp, odbUtlRaw } from '../../../oracle/index.js'
import type { InstallationContext } from './installation.js'

export function defineHuggingFaceMetadataRequest(pkg: PackageImpl) {
  return pkg.privateProc('huggingface_metadata', (proc) => {
    const { url, result, link, status } = proc.parameters({
      in: { url: odbType.string(4000) },
      out: { result: odbType.clob(), link: odbType.string(4000), status: odbType.integer() },
    })
    proc.body((body) => {
      const {
        context,
        request,
        response,
        responseOpen,
        timeout,
        timeoutChanged,
        errorCheck,
        errorCheckChanged,
        piece,
        size,
        blob,
        headerName,
        headerValue,
        dest,
        src,
        lang,
        warning,
        cleanupFailed,
        originalError,
      } = body.variables({
        context: odbUtlHttp.context,
        request: odbUtlHttp.request,
        response: odbUtlHttp.response,
        responseOpen: odbType.boolean(),
        timeout: odbType.integer(),
        timeoutChanged: odbType.boolean(),
        errorCheck: odbType.boolean(),
        errorCheckChanged: odbType.boolean(),
        piece: odbType.raw(8192),
        size: odbType.integer(),
        blob: odbType.blob(),
        headerName: odbType.string(256),
        headerValue: odbType.string(4000),
        dest: odbType.integer(),
        src: odbType.integer(),
        lang: odbType.integer(),
        warning: odbType.integer(),
        cleanupFailed: odbType.boolean(),
        originalError: odbType.string(1500),
      })
      body.set(responseOpen, false)
      body.set(timeoutChanged, false)
      body.set(errorCheckChanged, false)
      body.set(result, null)
      body.set(link, null)
      body.set(status, null)
      body.set(size, 0)
      body.set(dest, 1)
      body.set(src, 1)
      body.set(lang, 0)
      body.ifThen(
        cond.or([
          cond.isNull(url),
          cond.not(cond.regexpLike(url, '^https://huggingface[.]co/[^[:space:]#]*$', 'c')),
        ]),
        (invalid) => invalid.invalid('AI_HUGGINGFACE_REQUEST_INVALID'),
      )
      body.set(context, odbUtlHttp.createRequestContext(false))
      body.call(odbUtlHttp.getTransferTimeout(timeout))
      body.set(timeoutChanged, true)
      body.call(odbUtlHttp.setTransferTimeout(odbLiteral(60)))
      body.call(odbUtlHttp.getResponseErrorCheck(errorCheck))
      body.set(errorCheckChanged, true)
      body.call(odbUtlHttp.setResponseErrorCheck(false))
      body.set(
        request,
        odbUtlHttp.beginRequest(url, odbLiteral('GET'), odbLiteral('HTTP/1.1'), context),
      )
      body.call(odbUtlHttp.setFollowRedirect(request, odbLiteral(0)))
      body.call(odbUtlHttp.setHeader(request, odbLiteral('Accept'), odbLiteral('application/json')))
      body.set(response, odbUtlHttp.getResponse(request))
      body.set(responseOpen, true)
      body.set(status, plsqlExpr.cast<'PLS_INTEGER'>(response.field('status_code', 'NUMBER')))
      body.forRange('header_index', 1, odbUtlHttp.getHeaderCount(response), (index, each) => {
        each.call(odbUtlHttp.getHeader(response, index, headerName, headerValue))
        each.ifThen(cond.eq(odbOracle.lower(headerName), 'link'), (found) =>
          found.set(link, headerValue),
        )
      })
      body.ifThen(cond.eq(status, 200), (success) => {
        success.call(odbDbmsLob.createTemporary(blob, true, odbDbmsLob.CALL))
        success.block((read) => {
          read.while(cond.eq(odbLiteral(1), 1), (part) => {
            part.call(odbUtlHttp.readRaw(response, piece, odbLiteral(8192)))
            part.set(size, plsqlExpr.add(size, odbUtlRaw.length(piece)))
            part.ifThen(cond.gt(size, 4194304), (tooLarge) =>
              tooLarge.raiseApplicationError(
                -20001,
                odbLiteral('Hugging Face metadata is too large'),
              ),
            )
            part.call(odbDbmsLob.writeAppend(blob, odbUtlRaw.length(piece), piece))
          })
          read.when(odbUtlHttp.END_OF_BODY, (done) => done.null())
        })
      })
      body.call(odbUtlHttp.endResponse(response))
      body.set(responseOpen, false)
      body.call(odbUtlHttp.setResponseErrorCheck(errorCheck))
      body.set(errorCheckChanged, false)
      body.call(odbUtlHttp.setTransferTimeout(timeout))
      body.set(timeoutChanged, false)
      body.call(odbUtlHttp.destroyRequestContext(context))
      body.set(context, null)
      body.ifThen(cond.eq(status, 200), (success) => {
        success.call(odbDbmsLob.createTemporary(result, true, odbDbmsLob.CALL))
        success.call(
          odbDbmsLob.convertToClob(
            result,
            blob,
            odbDbmsLob.LOBMAXSIZE,
            dest,
            src,
            odbOracle.nlsCharsetId(odbLiteral('AL32UTF8')),
            lang,
            warning,
          ),
        )
        success.ifThen(cond.ne(warning, 0), (invalid) =>
          invalid.raiseApplicationError(
            -20001,
            odbLiteral('Hugging Face metadata is not valid UTF-8'),
          ),
        )
        success.call(odbDbmsLob.freeTemporary(blob))
        success.set(blob, null)
      })
      body.whenOthers((handler) => {
        handler.set(originalError, odbOracle.substr(odbOracle.sqlerrm(), 1, 1500))
        handler.set(cleanupFailed, false)
        for (const [condition, statement] of [
          [cond.eq(responseOpen, true), odbUtlHttp.endResponse(response)],
          [cond.isNotNull(context), odbUtlHttp.destroyRequestContext(context)],
          [cond.eq(timeoutChanged, true), odbUtlHttp.setTransferTimeout(timeout)],
          [cond.eq(errorCheckChanged, true), odbUtlHttp.setResponseErrorCheck(errorCheck)],
          [cond.eq(odbDbmsLob.isTemporary(blob), 1), odbDbmsLob.freeTemporary(blob)],
          [cond.eq(odbDbmsLob.isTemporary(result), 1), odbDbmsLob.freeTemporary(result)],
        ] as const) {
          handler.ifThen(condition, (then) =>
            then.block((cleanup) => {
              cleanup.call(statement)
              cleanup.whenOthers((failed) => failed.set(cleanupFailed, true))
            }),
          )
        }
        handler.ifThen(cond.eq(cleanupFailed, true), (failed) =>
          failed.raiseApplicationError(
            -20001,
            plsqlExpr.concat('Hugging Face metadata cleanup failed: ', originalError),
          ),
        )
        handler.raise()
      })
    })
  })
}

function downloadArtifact(
  state: InstallationContext,
  size: InstallationContext['artifactSize'],
  artifact: 'artifact' | 'vocabulary',
) {
  const {
    body,
    fail,
    request,
    httpResponse,
    context,
    responseOpen,
    currentUrl,
    location,
    blob,
    piece,
    bytes,
    status,
    attempts,
    finished,
  } = state
  body.while(cond.and([cond.eq(finished, false), cond.lt(attempts, 6)]), (download) => {
    download.set(attempts, plsqlExpr.add(attempts, 1))
    download.set(
      request,
      odbUtlHttp.beginRequest(currentUrl, odbLiteral('GET'), odbLiteral('HTTP/1.1'), context),
    )
    download.call(odbUtlHttp.setFollowRedirect(request, odbLiteral(0)))
    download.set(httpResponse, odbUtlHttp.getResponse(request))
    download.set(responseOpen, true)
    download.set(status, httpResponse.field('status_code', 'NUMBER'))
    download.ifThen(
      cond.eq(status, 200),
      (ok) => {
        ok.block((read) => {
          read.while(cond.eq(odbLiteral(1), 1), (part) => {
            part.call(odbUtlHttp.readRaw(httpResponse, piece, odbLiteral(8192)))
            part.set(bytes, plsqlExpr.add(bytes, odbUtlRaw.length(piece)))
            part.ifThen(cond.gt(bytes, size), (tooLarge) =>
              fail(tooLarge, `Hugging Face ${artifact} exceeded its declared size`),
            )
            part.call(odbDbmsLob.writeAppend(blob, odbUtlRaw.length(piece), piece))
          })
          read.when(odbUtlHttp.END_OF_BODY, (done) => done.null())
        })
        ok.set(finished, true)
      },
      (redirect) => {
        redirect.ifThen(
          cond.not(
            cond.or([
              cond.eq(status, 301),
              cond.eq(status, 302),
              cond.eq(status, 303),
              cond.eq(status, 307),
              cond.eq(status, 308),
            ]),
          ),
          (failed) => fail(failed, `Hugging Face ${artifact} download failed`),
        )
        redirect.call(odbUtlHttp.getHeaderByName(httpResponse, odbLiteral('Location'), location))
        redirect.ifThen(
          cond.regexpLike(location, '^/[^/]', 'c'),
          (relative) =>
            relative.set(currentUrl, plsqlExpr.concat('https://huggingface.co', location)),
          (absolute) => {
            absolute.ifThen(
              cond.not(
                cond.regexpLike(
                  location,
                  '^https://(huggingface[.]co|us[.]aws[.]cdn[.]hf[.]co|cdn-lfs[.]huggingface[.]co)/[^[:space:]#]+$',
                  'i',
                ),
              ),
              (invalid) => fail(invalid, `Hugging Face ${artifact} redirect host is not approved`),
            )
            absolute.set(currentUrl, location)
          },
        )
      },
    )
    download.call(odbUtlHttp.endResponse(httpResponse))
    download.set(responseOpen, false)
  })
}

export function downloadModelArtifact(state: InstallationContext) {
  const {
    body,
    repositoryId,
    artifactPath,
    resolvedRevision,
    artifactSize,
    context,
    timeout,
    timeoutChanged,
    currentUrl,
    blob,
  } = state
  body.set(
    currentUrl,
    plsqlExpr.concat(
      'https://huggingface.co/',
      repositoryId,
      '/resolve/',
      resolvedRevision,
      '/',
      artifactPath,
    ),
  )
  body.call(odbDbmsLob.createTemporary(blob, true, odbDbmsLob.CALL))
  body.set(context, odbUtlHttp.createRequestContext(false))
  body.call(odbUtlHttp.getTransferTimeout(timeout))
  body.call(odbUtlHttp.setTransferTimeout(odbLiteral(60)))
  body.set(timeoutChanged, true)
  downloadArtifact(state, artifactSize, 'artifact')
}

export function downloadVocabularyArtifact(state: InstallationContext) {
  const {
    body,
    vocabularyRepositoryId,
    vocabularyArtifactPath,
    resolvedVocabularyRevision,
    vocabularySize,
    currentUrl,
    blob,
    bytes,
    attempts,
    finished,
  } = state
  body.set(bytes, 0)
  body.set(attempts, 0)
  body.set(finished, false)
  body.set(
    currentUrl,
    plsqlExpr.concat(
      'https://huggingface.co/',
      vocabularyRepositoryId,
      '/resolve/',
      resolvedVocabularyRevision,
      '/',
      vocabularyArtifactPath,
    ),
  )
  body.call(odbDbmsLob.createTemporary(blob, true, odbDbmsLob.CALL))
  downloadArtifact(state, vocabularySize, 'vocabulary')
}

export function finishArtifactDownload(state: InstallationContext) {
  const { body, context, timeout, timeoutChanged, blob } = state
  body.call(odbDbmsLob.freeTemporary(blob))
  body.set(blob, null)
  body.call(odbUtlHttp.setTransferTimeout(timeout))
  body.set(timeoutChanged, false)
  body.call(odbUtlHttp.destroyRequestContext(context))
  body.set(context, null)
}
