import { LOGINS, type Authenticate } from '../server/auth.ts'
import { unauthorized } from '../server/errors.ts'

export function callers(...verifiers: readonly Authenticate[]): Authenticate {
  const authenticate: Authenticate = async (request) => {
    for (const verify of verifiers) {
      const found = await verify(request)
      if (found !== null && found !== undefined) return found
    }
    if (request.credential !== null) throw unauthorized('invalid token')
    return null
  }
  return Object.assign(authenticate, { [LOGINS]: true })
}
