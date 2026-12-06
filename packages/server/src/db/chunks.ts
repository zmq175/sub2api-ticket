/** D1 rejects statements with more than 100 bound parameters; `IN (...)` lists stay well below. */
export const IN_CHUNK = 50

export function chunks<T>(xs: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size))
  return out
}
