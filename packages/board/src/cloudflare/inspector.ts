import { createBoardClient } from '../client/client.ts'
import { inspectorRoute, type InspectorHandler } from '../inspect/route.ts'
import { ACCESS_HEADER, type CloudflareAccess } from './access.ts'

export type InspectorOptions = {
  /** The page's script: the default export of `@vercel/board/inspect/page`. */
  page: string
  /** The board's public URL, as `board({ url })` has it. */
  url: string
  /** The board's own handler: `team.fetch`, or its Durable Object's `fetch`. */
  fetch: (request: Request) => Promise<Response>
  access: CloudflareAccess
  basePath?: string
}

export function inspector(options: InspectorOptions): InspectorHandler {
  const { access, url } = options
  const page = async () => options.page
  return inspectorRoute({
    basePath: options.basePath ?? '',
    page,
    visitor: async (request) => {
      const visitor = await access.visitor(request.headers)
      if (visitor === null) return null
      return createBoardClient({
        url,
        fetch: (input, init) => {
          const sent = new Request(input, init)
          sent.headers.set(ACCESS_HEADER, visitor.assertion)
          return options.fetch(sent)
        },
      })
    },
  })
}
