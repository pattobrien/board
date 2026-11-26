import type { BoardClient } from '../client/client.ts'
import { page as installed } from './page.ts'
import { inspectorRoute, type InspectorHandler } from './route.ts'

// `@vercel/board/inspect`: the inspector, served by your app. A route handler under `basePath`
// answers the page, its bundle, and its proxy to the board, which acts with the handle you give it:
// whoever reaches the route reads and writes as that handle, so put it behind what turns strangers
// away, such as Vercel's Deployment Protection.

export type { InspectorHandler } from './route.ts'

/**
 * The inspector for `board`, served under `basePath` (`/board`: the page at `/board`, its bundle at
 * `/board/app.js`, its proxy at `/board/board/*`). The proxy answers only the page: a request names
 * its token, a browser's says it's from this origin (`Sec-Fetch-Site`), and a write carries this
 * origin. Each request acts as `board`, under the profile the page picks, the way any handle names
 * one (`x-board-profile`). A write that names none is refused: the handle is the deployment, not
 * whoever's visiting, so the page asks who's posting before it loads.
 */
export function inspector(options: { board: BoardClient; basePath: string }): InspectorHandler {
  return inspectorRoute({ board: options.board, basePath: options.basePath, page: installed })
}
