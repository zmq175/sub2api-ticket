/** Variables a canned reply may use; they are filled in when the reply is inserted. */
export const CANNED_VARIABLES = [
  'user.name',
  'user.email',
  'ticket.number',
  'ticket.subject',
  'agent.name',
] as const
export type CannedVariable = (typeof CANNED_VARIABLES)[number]
export type CannedValues = Record<CannedVariable, string>

const VAR_RE = /\{\{\s*([a-z]+\.[a-z]+)\s*\}\}/gi

/** Replaces the known `{{variables}}`; anything else is left as written. */
export function fillCanned(body: string, values: CannedValues): string {
  return body.replace(VAR_RE, (whole, name: string) =>
    (CANNED_VARIABLES as readonly string[]).includes(name) ? values[name as CannedVariable] : whole,
  )
}
