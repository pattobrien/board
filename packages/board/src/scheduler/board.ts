import type { A2Scheduler } from 'experimental-a2/server'

const ENGINE = Symbol('board.scheduler.engine')
const ATTACH = Symbol('board.scheduler.attach')

/**
 * What runs a board's timers off the process: pass it to `postgres({ scheduler })`, and mount it,
 * as the route its queue calls: `export { scheduler as POST }`.
 */
export type Scheduler = ((request: Request) => Promise<Response>) & { readonly __boardScheduler: true }

/** A scheduler on `engine`, whose route delivers to the board it's passed to. */
export function boardScheduler(engine: A2Scheduler): Scheduler {
  let deliver: ((request: Request) => Promise<Response>) | null = null
  const route = async (request: Request): Promise<Response> => {
    if (!deliver)
      return Response.json(
        { error: { code: 'no_board', message: 'this scheduler serves no board yet: pass it to postgres({ scheduler })' } },
        { status: 500 },
      )
    return deliver(request)
  }
  return Object.assign(route, {
    [ENGINE]: engine,
    [ATTACH]: (to: (request: Request) => Promise<Response>) => {
      if (deliver) throw new Error('this scheduler already serves a board: create one per postgres()')
      deliver = to
    },
  }) as unknown as Scheduler
}

/** The engine's scheduler behind one `boardScheduler()` made. */
export const engineScheduler = (scheduler: Scheduler): A2Scheduler => (scheduler as unknown as { [ENGINE]: A2Scheduler })[ENGINE]

/** Points `scheduler`'s route at the board that runs on it. */
export const attachScheduler = (scheduler: Scheduler, deliver: (request: Request) => Promise<Response>): void =>
  (scheduler as unknown as { [ATTACH]: (to: typeof deliver) => void })[ATTACH](deliver)
