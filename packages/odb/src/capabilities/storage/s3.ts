import { cond, odbLiteral, plsqlExpr } from '../../schema/attribute.js'
import { odbType, type PackageImpl } from '../../schema/package.js'
import {
  odbDbmsCrypto,
  odbDbmsLob,
  odbOracle,
  odbUtlHttp,
  odbUtlI18n,
  odbUtlRaw,
} from '../../oracle/index.js'
import { MAX_FILE_BYTES } from './constants.js'

const utf8 = (value: Parameters<typeof odbUtlI18n.stringToRaw>[0]) =>
  odbUtlI18n.stringToRaw(value, odbLiteral('AL32UTF8'))

export function defineStorageS3(pkg: PackageImpl) {
  const isRejectedPut = pkg.privateFunc('is_rejected_put', odbType.boolean(), (fn) => {
    const { status, responseBody } = fn.parameters({
      in: { status: odbType.number(), responseBody: odbType.string(32767) },
    })
    fn.body((body) =>
      body.return(
        cond.and([
          cond.eq(status, 403),
          cond.regexpLike(
            responseBody,
            '^[[:space:]]*(<\\?xml[^>]*\\?>[[:space:]]*)?<Error([[:space:]][^>]*)?>[[:space:]]*<Code>[[:space:]]*(SignatureDoesNotMatch|InvalidAccessKeyId)[[:space:]]*</Code>.*</Error>[[:space:]]*$',
            'cn',
          ),
        ]),
      ),
    )
  })

  const sign = pkg.privateFunc('s3_signature', odbType.string(4000), (fn) => {
    const { method, endpoint, region, accessKey, secretKey, uri, payloadHash, amzDate } =
      fn.parameters({
        in: {
          method: odbType.string(8),
          endpoint: odbType.string(2048),
          region: odbType.string(128),
          accessKey: odbType.string(128),
          secretKey: odbType.string(256),
          uri: odbType.string(2048),
          payloadHash: odbType.string(64),
          amzDate: odbType.string(16),
        },
      })
    fn.body((body) => {
      const {
        host,
        dateStamp,
        scope,
        canonicalHeaders,
        signedHeaders,
        canonicalRequest,
        canonicalHash,
        stringToSign,
        dateKey,
        regionKey,
        serviceKey,
        signingKey,
        signature,
      } = body.variables({
        host: odbType.string(256),
        dateStamp: odbType.string(8),
        scope: odbType.string(256),
        canonicalHeaders: odbType.string(2048),
        signedHeaders: odbType.string(128),
        canonicalRequest: odbType.string(8192),
        canonicalHash: odbType.string(64),
        stringToSign: odbType.string(8192),
        dateKey: odbType.raw(32),
        regionKey: odbType.raw(32),
        serviceKey: odbType.raw(32),
        signingKey: odbType.raw(32),
        signature: odbType.string(64),
      })
      body.set(
        host,
        odbOracle.regexpSubstr(endpoint, odbLiteral('^https?://([^/]+)'), {
          position: 1,
          occurrence: 1,
          matchParameter: odbLiteral('i'),
          subexpression: 1,
        }),
      )
      body.set(dateStamp, odbOracle.substr(amzDate, 1, 8))
      body.set(scope, plsqlExpr.concat(dateStamp, '/', region, '/s3/aws4_request'))
      body.set(
        canonicalHeaders,
        plsqlExpr.concat(
          'host:',
          odbOracle.lower(host),
          odbOracle.chr(10),
          'x-amz-content-sha256:',
          payloadHash,
          odbOracle.chr(10),
          'x-amz-date:',
          amzDate,
          odbOracle.chr(10),
        ),
      )
      body.set(signedHeaders, 'host;x-amz-content-sha256;x-amz-date')
      body.set(
        canonicalRequest,
        plsqlExpr.concat(
          method,
          odbOracle.chr(10),
          uri,
          odbOracle.chr(10),
          odbOracle.chr(10),
          canonicalHeaders,
          odbOracle.chr(10),
          signedHeaders,
          odbOracle.chr(10),
          payloadHash,
        ),
      )
      body.set(
        canonicalHash,
        odbOracle.lower(
          odbOracle.rawToHex(odbDbmsCrypto.hash(utf8(canonicalRequest), odbDbmsCrypto.HASH_SH256)),
        ),
      )
      body.set(
        stringToSign,
        plsqlExpr.concat(
          'AWS4-HMAC-SHA256',
          odbOracle.chr(10),
          amzDate,
          odbOracle.chr(10),
          scope,
          odbOracle.chr(10),
          canonicalHash,
        ),
      )
      body.set(
        dateKey,
        odbDbmsCrypto.mac(
          utf8(dateStamp),
          odbDbmsCrypto.HMAC_SH256,
          utf8(plsqlExpr.concat('AWS4', secretKey)),
        ),
      )
      body.set(regionKey, odbDbmsCrypto.mac(utf8(region), odbDbmsCrypto.HMAC_SH256, dateKey))
      body.set(
        serviceKey,
        odbDbmsCrypto.mac(utf8(odbLiteral('s3')), odbDbmsCrypto.HMAC_SH256, regionKey),
      )
      body.set(
        signingKey,
        odbDbmsCrypto.mac(utf8(odbLiteral('aws4_request')), odbDbmsCrypto.HMAC_SH256, serviceKey),
      )
      body.set(
        signature,
        odbOracle.lower(
          odbOracle.rawToHex(
            odbDbmsCrypto.mac(utf8(stringToSign), odbDbmsCrypto.HMAC_SH256, signingKey),
          ),
        ),
      )
      body.return(
        plsqlExpr.concat(
          'AWS4-HMAC-SHA256 Credential=',
          accessKey,
          '/',
          scope,
          ', SignedHeaders=',
          signedHeaders,
          ', Signature=',
          signature,
        ),
      )
    })
  })

  const request = pkg.privateProc('s3_request', (proc) => {
    const {
      endpoint,
      region,
      bucket,
      accessKey,
      secretKey,
      objectKey,
      method,
      contentIn,
      contentOut,
      probe,
    } = proc.parameters({
      in: {
        endpoint: odbType.string(2048),
        region: odbType.string(128),
        bucket: odbType.string(63),
        accessKey: odbType.string(128),
        secretKey: odbType.string(256),
        objectKey: odbType.string(1024),
        method: odbType.string(8),
        contentIn: odbType.blob(),
        probe: { ...odbType.boolean(), default: false },
      },
      out: { contentOut: odbType.blob() },
    })
    proc.body((body) => {
      const {
        context,
        httpRequest,
        response,
        open,
        timeoutChanged,
        priorTimeout,
        uri,
        url,
        amzDate,
        payloadHash,
        authorization,
        chunk,
        offset,
        responseCode,
        total,
        errorBody,
      } = body.variables({
        context: odbUtlHttp.context,
        httpRequest: odbUtlHttp.request,
        response: odbUtlHttp.response,
        open: odbType.boolean(),
        timeoutChanged: odbType.boolean(),
        priorTimeout: odbType.integer(),
        uri: odbType.string(2048),
        url: odbType.string(4096),
        amzDate: odbType.string(16),
        payloadHash: odbType.string(64),
        authorization: odbType.string(4000),
        chunk: odbType.raw(8192),
        offset: odbType.integer(),
        responseCode: odbType.number(),
        total: odbType.number(),
        errorBody: odbType.string(32767),
      })
      open.initialize(false)
      timeoutChanged.initialize(false)
      offset.initialize(1)
      total.initialize(0)
      body.set(contentOut, null)
      body.set(uri, plsqlExpr.concat('/', bucket, '/', objectKey))
      body.set(url, plsqlExpr.concat(odbOracle.rtrim(endpoint, odbLiteral('/')), uri))
      body.set(
        amzDate,
        odbOracle.toChar(
          odbOracle.utcNow(),
          odbLiteral('YYYYMMDD"T"HH24MISS"Z"'),
          odbLiteral('NLS_DATE_LANGUAGE=English'),
        ),
      )
      body.ifThen(
        cond.eq(method, 'PUT'),
        (put) =>
          put.set(
            payloadHash,
            odbOracle.lower(
              odbOracle.rawToHex(odbDbmsCrypto.hash(contentIn, odbDbmsCrypto.HASH_SH256)),
            ),
          ),
        (empty) =>
          empty.set(
            payloadHash,
            'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          ),
      )
      body.set(
        authorization,
        sign.invoke(method, endpoint, region, accessKey, secretKey, uri, payloadHash, amzDate),
      )
      body.set(context, odbUtlHttp.createRequestContext(false))
      body.call(odbUtlHttp.getTransferTimeout(priorTimeout))
      body.set(timeoutChanged, true)
      body.ifThen(
        cond.eq(probe, true),
        (health) => health.call(odbUtlHttp.setTransferTimeout(odbLiteral(5))),
        (normal) => normal.call(odbUtlHttp.setTransferTimeout(odbLiteral(60))),
      )
      body.set(httpRequest, odbUtlHttp.beginRequest(url, method, odbLiteral('HTTP/1.1'), context))
      body.call(odbUtlHttp.setFollowRedirect(httpRequest, odbLiteral(0)))
      body.call(odbUtlHttp.setHeader(httpRequest, odbLiteral('x-amz-content-sha256'), payloadHash))
      body.call(odbUtlHttp.setHeader(httpRequest, odbLiteral('x-amz-date'), amzDate))
      body.call(odbUtlHttp.setHeader(httpRequest, odbLiteral('Authorization'), authorization))
      body.ifThen(cond.eq(method, 'PUT'), (put) => {
        put.call(
          odbUtlHttp.setHeader(
            httpRequest,
            odbLiteral('Content-Length'),
            odbOracle.toChar(odbDbmsLob.getLength(contentIn), odbLiteral('FM999999999999999')),
          ),
        )
        put.while(cond.lte(offset, odbDbmsLob.getLength(contentIn)), (loop) => {
          loop.set(chunk, odbDbmsLob.substrRaw(contentIn, 8192, offset))
          loop.call(odbUtlHttp.writeRaw(httpRequest, chunk))
          loop.set(offset, plsqlExpr.add(offset, 8192))
        })
      })
      body.set(response, odbUtlHttp.getResponse(httpRequest))
      body.set(open, true)
      body.set(responseCode, response.field('status_code', 'NUMBER'))
      body.ifThen(cond.and([cond.eq(method, 'GET'), cond.eq(responseCode, 404)]), (missing) =>
        missing.raiseApplicationError(-20007, odbLiteral('STORAGE_OBJECT_NOT_FOUND')),
      )
      body.ifThen(cond.and([cond.eq(method, 'PUT'), cond.eq(responseCode, 403)]), (put) => {
        put.set(errorBody, null)
        put.block((read) => {
          read.while(cond.eq(odbLiteral(1), 1), (loop) => {
            loop.call(odbUtlHttp.readRaw(response, chunk, odbLiteral(8192)))
            loop.set(total, plsqlExpr.add(total, odbUtlRaw.length(chunk)))
            loop.ifThen(cond.gt(total, 16384), (tooLarge) =>
              tooLarge.raiseApplicationError(
                -20001,
                odbLiteral('STORAGE_OBJECT_REQUEST_FAILED: HTTP 403'),
              ),
            )
            loop.set(errorBody, plsqlExpr.concat(errorBody, odbUtlRaw.castToVarchar2(chunk)))
          })
          read.when(odbUtlHttp.END_OF_BODY, (done) => done.null())
        })
        put.ifThen(cond.eq(isRejectedPut.invoke(responseCode, errorBody), true), (rejected) =>
          rejected.raiseApplicationError(-20009, odbLiteral('STORAGE_PUT_REJECTED')),
        )
      })
      body.ifThen(
        cond.not(
          cond.or([
            cond.and([cond.eq(method, 'GET'), cond.eq(responseCode, 200)]),
            cond.and([cond.eq(method, 'PUT'), cond.eq(responseCode, 200)]),
            cond.and([
              cond.eq(method, 'DELETE'),
              cond.or([cond.eq(responseCode, 200), cond.eq(responseCode, 204)]),
            ]),
          ]),
        ),
        (failed) =>
          failed.raiseApplicationError(
            -20001,
            plsqlExpr.concat('STORAGE_OBJECT_REQUEST_FAILED: HTTP ', responseCode),
          ),
      )
      body.ifThen(cond.eq(method, 'GET'), (get) => {
        get.call(odbDbmsLob.createTemporary(contentOut, true, odbDbmsLob.CALL))
        get.block((read) => {
          read.while(cond.eq(odbLiteral(1), 1), (loop) => {
            loop.call(odbUtlHttp.readRaw(response, chunk, odbLiteral(8192)))
            loop.set(total, plsqlExpr.add(total, odbUtlRaw.length(chunk)))
            loop.ifThen(cond.gt(total, MAX_FILE_BYTES), (tooLarge) =>
              tooLarge.raiseApplicationError(-20005, odbLiteral('STORAGE_OBJECT_TOO_LARGE')),
            )
            loop.call(odbDbmsLob.writeAppend(contentOut, odbUtlRaw.length(chunk), chunk))
          })
          read.when(odbUtlHttp.END_OF_BODY, (done) => done.null())
        })
      })
      body.call(odbUtlHttp.endResponse(response))
      body.set(open, false)
      body.call(odbUtlHttp.setTransferTimeout(priorTimeout))
      body.set(timeoutChanged, false)
      body.call(odbUtlHttp.destroyRequestContext(context))
      body.set(context, null)
      body.when('OTHERS', (handler) => {
        for (const [condition, statement] of [
          [cond.eq(open, true), odbUtlHttp.endResponse(response)],
          [cond.isNotNull(context), odbUtlHttp.destroyRequestContext(context)],
          [cond.eq(timeoutChanged, true), odbUtlHttp.setTransferTimeout(priorTimeout)],
          [
            cond.and([cond.eq(method, 'GET'), cond.eq(odbDbmsLob.isTemporary(contentOut), 1)]),
            odbDbmsLob.freeTemporary(contentOut),
          ],
        ] as const) {
          handler.ifThen(condition, (then) =>
            then.block((cleanup) => {
              cleanup.call(statement)
              cleanup.when('OTHERS', (ignored) => ignored.null())
            }),
          )
        }
        handler.raise()
      })
    })
  })

  return { request }
}
