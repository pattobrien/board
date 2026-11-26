import { github, repos } from '../../dist/sync-github.mjs'
import { linear, teams } from '../../dist/sync-linear.mjs'

let providers

export default {
  async fetch(request, env) {
    providers ??= {
      github: github({ token: env.GITHUB_TOKEN, webhookSecret: env.GITHUB_WEBHOOK_SECRET, apiUrl: env.GITHUB_API_URL }, repos({ 'acme/www': 'dev' })),
      linear: linear({ apiKey: env.LINEAR_API_KEY, webhookSecret: env.LINEAR_WEBHOOK_SECRET, apiUrl: env.LINEAR_API_URL }, teams({ ENG: 'dev' })),
    }
    const [, verb, key] = new URL(request.url).pathname.split('/')
    if (verb === 'runtime') return Response.json({ userAgent: navigator.userAgent })
    const provider = providers[key]
    if (!provider) return new Response('no such entry', { status: 404 })
    if (verb === 'webhooks') {
      const events = []
      const response = await provider.receive(key, request, async (received) => void events.push(received.event))
      return Response.json({ status: response.status, events })
    }
    if (verb === 'post') {
      const { target, markdown } = await request.json()
      return Response.json(await provider.post(target, 'thread', { markdown }))
    }
    return new Response('not found', { status: 404 })
  },
}
