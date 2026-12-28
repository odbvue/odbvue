import {
  cond,
  defineService,
  odbAuth,
  odbHttp,
  odbRateLimitApi,
  odbSettings,
  odbStorage,
  odbEmails,
  odbLiteral,
  odbOracle,
  odbType,
  plsqlExpr,
  type Package,
} from '@odbvue/odb'
import { refreshCookie } from './cookies.js'

export function registerAccount(pkg: Pick<Package, 'proc'>) {
  const getMe = pkg.proc(
    'get_me',
    {
      in: { subject: odbAuth.types.userId },
      out: {
        userId: odbAuth.types.userId,
        username: odbAuth.types.username,
        displayName: odbAuth.types.displayName,
        avatarUrl: odbType.clob(),
        avatarUploaded: odbType.number(),
        avatarId: odbStorage.types.id,
        passwordConnected: odbType.number(),
        googleConnected: odbType.number(),
        roles: odbType.json(),
        permissions: odbType.json(),
        cacheControl: odbType.string(32),
      },
    },
    ({
      params: {
        subject,
        userId,
        username,
        displayName,
        avatarUrl,
        avatarUploaded,
        avatarId,
        passwordConnected,
        googleConnected,
        roles,
        permissions,
        cacheControl,
      },
      body,
    }) => {
      body.set(userId, subject)
      body.set(cacheControl, 'no-store')
      body.call(odbAuth.readUser(userId, username, displayName))
      body.call(odbAuth.readAuthorization(userId, roles, permissions))
      body.call(
        odbAuth.profile.read(
          userId,
          avatarUrl,
          avatarUploaded,
          passwordConnected,
          googleConnected,
          avatarId,
        ),
      )
    },
  )
  defineService(getMe, {
    auth: 'authenticated',
    method: 'GET',
    path: '/me',
    module: 'auth',
    basePath: '/auth',
    summary: 'Return the authenticated user, profile and authorization',
    context: { userId: getMe.parameters.subject },
    responseMediaType: 'application/json',
    headers: { 'Cache-Control': getMe.parameters.cacheControl },
    response: {
      userId: getMe.parameters.userId,
      username: getMe.parameters.username,
      displayName: getMe.parameters.displayName,
      avatarUrl: getMe.parameters.avatarUrl,
      avatarUploaded: getMe.parameters.avatarUploaded,
      avatarId: getMe.parameters.avatarId,
      passwordConnected: getMe.parameters.passwordConnected,
      googleConnected: getMe.parameters.googleConnected,
      roles: getMe.parameters.roles,
      permissions: getMe.parameters.permissions,
    },
  })

  const signup = pkg.proc(
    'signup',
    {
      in: {
        email: odbType.string(128),
        fullName: odbAuth.types.displayName,
        password: odbAuth.types.password,
        passwordRepeat: odbAuth.types.password,
      },
    },
    ({ params: { email, fullName, password, passwordRepeat }, body }) => {
      const { token, appUrl, meta, emailId, address, ip, recipientId } = body.variables({
        token: odbType.string(64),
        appUrl: odbSettings.types.value,
        meta: odbSettings.types.meta,
        emailId: odbEmails.types.id,
        address: odbType.string(128),
        ip: odbType.string(128),
        recipientId: odbAuth.types.userId,
      })
      body.set(ip, odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('IP_ADDRESS')))
      body.call(odbRateLimitApi.enforce(odbLiteral('AUTH_SIGNUP_IP'), ip))
      body.call(odbRateLimitApi.failure(odbLiteral('AUTH_SIGNUP_IP'), ip))
      body.ifThen(
        cond.or([cond.isNull(passwordRepeat), cond.ne(password, passwordRepeat)]),
        (then) => then.invalid('SIGNUP_PASSWORD_MISMATCH'),
      )
      body.call(odbSettings.read(odbLiteral('APP_PUBLIC_URL'), appUrl, meta))
      body.ifThen(
        cond.or([
          cond.isNull(appUrl),
          cond.not(cond.regexpLike(appUrl, '^https?://[^[:space:]<>"\'&?#]+$')),
        ]),
        (then) => then.invalid('SIGNUP_URL_NOT_CONFIGURED'),
      )
      body.call(odbAuth.signupWithUser(email, password, fullName, token, recipientId))
      body.set(address, odbOracle.lower(odbOracle.trim(email)))
      const link = plsqlExpr.concat(
        odbOracle.rtrim(appUrl, odbLiteral('/')),
        odbLiteral('/confirm-email#token='),
        token,
      )
      body.call(
        odbEmails.mail(
          address,
          odbOracle.null(),
          odbLiteral('Confirm your OdbVue email address'),
          odbOracle.toClob(
            plsqlExpr.concat(
              odbLiteral('<p>Confirm your email address to activate your account.</p><p><a href="'),
              link,
              odbLiteral(
                '">Confirm email address</a></p><p>This link expires in 24 hours. If you did not sign up, ignore this email.</p>',
              ),
            ),
          ),
          odbLiteral(1),
          emailId,
        ),
      )
      body.call(
        odbEmails.ref(emailId, odbLiteral('auth.user'), recipientId, odbLiteral('recipient')),
      )
      // SMTP delivery runs autonomously and must see the committed queue entry.
      body.commit()
      body.call(odbEmails.send(emailId))
    },
  )
  defineService(signup, {
    auth: 'anonymous',
    method: 'POST',
    module: 'auth',
    basePath: '/auth',
    path: '/signup',
    summary: 'Register an inactive account and send an email confirmation link',
    body: {
      email: signup.parameters.email,
      fullName: signup.parameters.fullName,
      password: signup.parameters.password,
      passwordRepeat: signup.parameters.passwordRepeat,
    },
  })

  const confirmSignup = pkg.proc(
    'confirm_signup',
    { in: { token: odbType.string(64) } },
    ({ params: { token }, body }) => {
      const { ip } = body.variables({ ip: odbType.string(128) })
      body.set(ip, odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('IP_ADDRESS')))
      body.call(odbRateLimitApi.enforce(odbLiteral('AUTH_CONFIRM_IP'), ip))
      body.call(odbRateLimitApi.failure(odbLiteral('AUTH_CONFIRM_IP'), ip))
      body.call(odbAuth.confirmSignup(token))
    },
  )
  defineService(confirmSignup, {
    auth: 'anonymous',
    method: 'POST',
    module: 'auth',
    basePath: '/auth',
    path: '/signup/confirm',
    summary: 'Activate an account using a single-use email confirmation token',
    body: { token: confirmSignup.parameters.token },
  })
  const recoverPassword = pkg.proc(
    'recover_password',
    { in: { email: odbType.string(128) } },
    ({ params: { email }, body }) => {
      const { token, appUrl, meta, emailId, address, ip, recipientId } = body.variables({
        token: odbType.string(64),
        appUrl: odbSettings.types.value,
        meta: odbSettings.types.meta,
        emailId: odbEmails.types.id,
        address: odbType.string(128),
        ip: odbType.string(128),
        recipientId: odbAuth.types.userId,
      })
      body.set(ip, odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('IP_ADDRESS')))
      body.call(odbRateLimitApi.enforce(odbLiteral('AUTH_RECOVERY_IP'), ip))
      body.call(odbRateLimitApi.failure(odbLiteral('AUTH_RECOVERY_IP'), ip))
      body.call(odbSettings.read(odbLiteral('APP_PUBLIC_URL'), appUrl, meta))
      body.ifThen(
        cond.or([
          cond.isNull(appUrl),
          cond.not(cond.regexpLike(appUrl, '^https?://[^[:space:]<>"\'&?#]+$')),
        ]),
        (then) => then.invalid('RECOVERY_URL_NOT_CONFIGURED'),
      )
      body.call(odbAuth.password.recoverWithUser(email, token, recipientId))
      body.ifThen(cond.isNull(token), (then) => then.return())
      body.set(address, odbOracle.lower(odbOracle.trim(email)))
      const link = plsqlExpr.concat(
        odbOracle.rtrim(appUrl, odbLiteral('/')),
        odbLiteral('/reset-password#token='),
        token,
      )
      body.call(
        odbEmails.mail(
          address,
          odbOracle.null(),
          odbLiteral('Reset your OdbVue password'),
          odbOracle.toClob(
            plsqlExpr.concat(
              odbLiteral('<p>A password reset was requested for your account.</p><p><a href="'),
              link,
              odbLiteral(
                '">Reset password</a></p><p>This link expires in one hour. If you did not request this, ignore this email. Your password has not changed.</p>',
              ),
            ),
          ),
          odbLiteral(1),
          emailId,
        ),
      )
      body.call(
        odbEmails.ref(emailId, odbLiteral('auth.user'), recipientId, odbLiteral('recipient')),
      )
      body.commit()
      body.call(odbEmails.send(emailId))
    },
  )
  defineService(recoverPassword, {
    auth: 'anonymous',
    method: 'POST',
    module: 'auth',
    basePath: '/auth',
    path: '/password/recover',
    summary: 'Request a password reset email without disclosing account existence',
    body: { email: recoverPassword.parameters.email },
  })

  const resetPassword = pkg.proc(
    'reset_password',
    {
      in: {
        token: odbType.string(64),
        password: odbAuth.types.password,
        passwordRepeat: odbAuth.types.password,
      },
    },
    ({ params: { token, password, passwordRepeat }, body }) => {
      const { ip } = body.variables({ ip: odbType.string(128) })
      body.set(ip, odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('IP_ADDRESS')))
      body.call(odbRateLimitApi.enforce(odbLiteral('AUTH_RESET_IP'), ip))
      body.call(odbRateLimitApi.failure(odbLiteral('AUTH_RESET_IP'), ip))
      body.ifThen(
        cond.or([cond.isNull(passwordRepeat), cond.ne(password, passwordRepeat)]),
        (then) => then.invalid('PASSWORD_RESET_PASSWORD_MISMATCH'),
      )
      body.call(odbAuth.password.reset(token, password))
    },
  )
  defineService(resetPassword, {
    auth: 'anonymous',
    method: 'POST',
    module: 'auth',
    basePath: '/auth',
    path: '/password/reset',
    summary: 'Consume a single-use recovery token and revoke existing sessions',
    body: {
      token: resetPassword.parameters.token,
      password: resetPassword.parameters.password,
      passwordRepeat: resetPassword.parameters.passwordRepeat,
    },
  })

  const updateAvatar = pkg.proc(
    'update_avatar',
    { in: { userId: odbAuth.types.userId, avatar: odbType.clob() } },
    ({ params: { userId, avatar }, body }) =>
      body.call(odbAuth.profile.updateAvatar(userId, avatar)),
  )
  defineService(updateAvatar, {
    auth: 'authenticated',
    method: 'PUT',
    module: 'auth',
    basePath: '/auth',
    path: '/me/avatar',
    summary: 'Set a JPEG thumbnail, or remove the uploaded avatar with null',
    context: { userId: updateAvatar.parameters.userId },
    body: { avatar: updateAvatar.parameters.avatar },
  })

  const downloadAvatar = pkg.proc(
    'download_avatar',
    { in: { userId: odbAuth.types.userId, id: odbStorage.types.id } },
    ({ params: { userId, id }, body }) => {
      const {
        avatarUrl,
        avatarUploaded,
        passwordConnected,
        googleConnected,
        avatarId,
        fileName,
        mimeType,
        fileSize,
        content,
        meta,
      } = body.variables({
        avatarUrl: odbType.clob(),
        avatarUploaded: odbType.integer(),
        passwordConnected: odbType.integer(),
        googleConnected: odbType.integer(),
        avatarId: odbStorage.types.id,
        fileName: odbStorage.types.fileName,
        mimeType: odbStorage.types.mimeType,
        fileSize: odbStorage.types.fileSize,
        content: odbStorage.types.content,
        meta: odbStorage.types.meta,
      })
      body.call(
        odbAuth.profile.read(
          userId,
          avatarUrl,
          avatarUploaded,
          passwordConnected,
          googleConnected,
          avatarId,
        ),
      )
      body.ifThen(cond.or([cond.isNull(avatarId), cond.ne(avatarId, id)]), (then) =>
        then.notFound('PROFILE_AVATAR_NOT_FOUND'),
      )
      body.call(odbStorage.read(userId, id, fileName, mimeType, fileSize, content, meta))
      body.call(odbHttp.download(content, fileName, mimeType))
    },
  )
  defineService(downloadAvatar, {
    auth: 'authenticated',
    method: 'GET',
    module: 'auth',
    basePath: '/auth',
    path: '/avatar/:id',
    summary: "Download the authenticated owner's current avatar",
    context: { userId: downloadAvatar.parameters.userId },
    uri: { id: downloadAvatar.parameters.id },
    responseMediaType: 'image/jpeg',
  })

  const changePassword = pkg.proc(
    'change_password',
    {
      in: {
        userId: odbAuth.types.userId,
        currentPassword: odbAuth.types.password,
        password: odbAuth.types.password,
        passwordRepeat: odbAuth.types.password,
      },
      out: { setCookie: odbType.string(4000) },
    },
    ({ params: { userId, currentPassword, password, passwordRepeat, setCookie }, body }) => {
      body.ifThen(
        cond.or([cond.isNull(passwordRepeat), cond.ne(password, passwordRepeat)]),
        (then) => then.invalid('PASSWORD_CHANGE_PASSWORD_MISMATCH'),
      )
      body.call(odbAuth.password.change(userId, currentPassword, password))
      body.set(setCookie, refreshCookie.expire())
    },
  )
  defineService(changePassword, {
    auth: 'authenticated',
    method: 'POST',
    module: 'auth',
    basePath: '/auth',
    path: '/password/change',
    summary: 'Change a local password after reauthentication and revoke all sessions',
    context: { userId: changePassword.parameters.userId },
    body: {
      currentPassword: changePassword.parameters.currentPassword,
      password: changePassword.parameters.password,
      passwordRepeat: changePassword.parameters.passwordRepeat,
    },
    headers: { 'Set-Cookie': changePassword.parameters.setCookie },
  })
}
