const REMEMBERED_MAX = 2000
const PENDING_WAIT_MS = 5000

export type OwnWrites = {
  write<T>(run: () => Promise<T>, idOf: (result: T) => string): Promise<T>
  has(id: string): Promise<boolean>
}

export function ownWrites(): OwnWrites {
  const pending = new Set<Promise<void>>()
  const ids = new Set<string>()
  const remember = (id: string) => {
    ids.add(id)
    for (const oldest of ids) {
      if (ids.size <= REMEMBERED_MAX) break
      ids.delete(oldest)
    }
  }
  const settled = async () => {
    if (pending.size === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PENDING_WAIT_MS)
    })
    await Promise.race([Promise.all(pending), waited])
    clearTimeout(timer)
  }
  return {
    write(run, idOf) {
      const writing = run().then((result) => {
        remember(idOf(result))
        return result
      })
      const done = writing.then(
        () => {},
        () => {},
      )
      pending.add(done)
      void done.then(() => pending.delete(done))
      return writing
    },
    async has(id) {
      await settled()
      return ids.has(id)
    },
  }
}
