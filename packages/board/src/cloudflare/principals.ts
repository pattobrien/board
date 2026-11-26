import { LOGIN, type HostPrincipal } from '../server/auth.ts'

const PROJECT = /^prj_([A-Za-z0-9]{1,64})$/
const ENVIRONMENT = /^[a-z][a-z0-9-]{0,63}$/

export const loginOf = (email: unknown): string | null => {
  const login = typeof email === 'string' ? email.trim().toLowerCase() : ''
  return LOGIN.test(login) ? login : null
}

export const personOf = (login: string): HostPrincipal => ({ id: `cloudflare:user:${login}`, kind: 'person', handle: login.slice(0, login.indexOf('@')) })

export function person(email: string): HostPrincipal {
  const login = loginOf(email)
  if (login === null) throw new TypeError(`person: a person is the email they sign in with, like ada@example.com, got ${JSON.stringify(email)}`)
  return personOf(login)
}

export function project(id: string, environment = 'production'): HostPrincipal {
  const name = PROJECT.exec(id)?.[1]
  if (name === undefined) throw new TypeError(`project: a project is its ID as a grant names it, like prj_ci, got ${JSON.stringify(id)}`)
  if (!ENVIRONMENT.test(environment)) throw new TypeError(`project: an environment is a name like production, got ${JSON.stringify(environment)}`)
  return { id: `vercel:project:${id}:${environment}`, kind: 'deployment', handle: name }
}
