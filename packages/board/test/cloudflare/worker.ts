import { DurableObject } from 'cloudflare:workers'
import { createLocalJWKSet } from 'jose'
import { board } from '@vercel/board'
import { oidcTokens } from '@vercel/board/access'
import { cloudflare } from '@vercel/board/backend-cloudflare'

export type Env = {
  BOARD: DurableObjectNamespace<BoardObject>
  FILES: R2Bucket
  BOARD_URL: string
  BOARD_ISSUER: string
  BOARD_JWKS: string
}

export class BoardObject extends DurableObject<Env> {
  backend = cloudflare({ storage: this.ctx.storage, bucket: this.env.FILES })
  team = board({
    backend: this.backend,
    url: this.env.BOARD_URL,
    authenticate: oidcTokens({ local: { issuer: this.env.BOARD_ISSUER, jwks: createLocalJWKSet(JSON.parse(this.env.BOARD_JWKS)) } }),
  })

  override fetch(request: Request) {
    return this.team.fetch(request)
  }

  override alarm() {
    return this.backend.alarm()
  }
}

export default {
  fetch(request, env) {
    return env.BOARD.getByName('board').fetch(request)
  },
} satisfies ExportedHandler<Env>
