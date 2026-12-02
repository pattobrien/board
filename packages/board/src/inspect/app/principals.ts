import type { PrincipalInput } from '../../api/routes.ts'
import type { ExplainPrincipal } from '../../server/index.default.ts'

/** Who a grant, or a question, can be about, and what the page asks to name one. */
export const KINDS = {
  user: { label: 'user', fields: [{ name: 'id', placeholder: 'email, or a user ID' }] },
  project: {
    label: 'project',
    fields: [
      { name: 'id', placeholder: 'project name or ID' },
      { name: 'environment', placeholder: 'environment (production)' },
    ],
  },
  github: {
    label: 'github',
    fields: [
      { name: 'id', placeholder: 'owner/repository' },
      { name: 'workflow', placeholder: 'workflow, e.g. ci.yml (any)' },
      { name: 'branch', placeholder: 'branch (any)' },
    ],
  },
  app: { label: 'app', fields: [{ name: 'id', placeholder: 'app slug or client ID' }] },
} as const
export type Kind = keyof typeof KINDS
export const isKind = (value: string | null): value is Kind => value !== null && value in KINDS

/** The principal the fields name, as `explain` takes one. */
export function whomOf(kind: Kind | 'you', fields: Record<string, string>): ExplainPrincipal {
  const id = fields.id ?? ''
  if (kind === 'user') return { user: id }
  if (kind === 'project') return { project: id, ...(fields.environment ? { environment: fields.environment } : {}) }
  if (kind === 'github') return { github: id, ...(fields.workflow ? { workflow: fields.workflow } : {}), ...(fields.branch ? { branch: fields.branch } : {}) }
  if (kind === 'app') return { app: id }
  return {}
}

export const EXPLAIN_KINDS = ['you', 'user', 'project', 'github', 'app'] as const
export const EXPLAIN_LABELS = { you: 'you', user: 'user', project: 'project', github: 'github', app: 'app' }
export const FIELDS = ['id', 'environment', 'workflow', 'branch']

export const GRANT_KINDS = ['user', 'project', 'github', 'app', 'all-users', 'all-projects', 'all-apps', 'everyone'] as const
export const GRANT_LABELS = { user: 'user', project: 'project', github: 'github', app: 'app', 'all-users': 'every user', 'all-projects': 'every project', 'all-apps': 'every app', everyone: 'everyone' }

/** The principal the fields name, as a grant takes one. */
export function principalOf(kind: (typeof GRANT_KINDS)[number], fields: Record<string, string>): PrincipalInput {
  const id = (fields.id ?? '').trim()
  const environment = (fields.environment ?? '').trim()
  const environments = environment ? { environments: environment.split(',').map((name) => name.trim()).filter(Boolean) } : {}
  if (kind === 'user') return id.includes('@') ? { kind, email: id } : { kind, userId: id }
  if (kind === 'project') return { kind, project: id, ...environments }
  if (kind === 'github') return { kind, repository: id, ...(fields.workflow?.trim() ? { workflow: fields.workflow.trim() } : {}), ...(fields.branch?.trim() ? { branch: fields.branch.trim() } : {}) }
  if (kind === 'app') return { kind, app: id }
  return { kind }
}
