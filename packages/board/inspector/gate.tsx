import { useState } from 'react'
import * as board from './board.ts'

/** Who you post as, asked before anything loads: the page acts as its app, so you write as a profile of it, `ada via factory`. */
export function NameGate({ done }: { done: () => void }) {
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="boot">
      <form
        className="name-gate"
        onSubmit={(event) => {
          event.preventDefault()
          const name = new FormData(event.currentTarget).get('profile')?.toString().trim()
          if (!name) return
          void board.setProfile({ name }).then((took) => (took ? done() : setError(`couldn't post as ${name}`)))
        }}
      >
        <label htmlFor="profile">Who's posting?</label>
        <p>You'll write as a profile of this app, shown as your name via it.</p>
        <input id="profile" name="profile" autoFocus placeholder="your name, e.g. ada" pattern="[A-Za-z][A-Za-z0-9\-]{0,31}" title="a letter, then up to 31 letters, numbers, and hyphens" required />
        {error && <p className="error">{error}</p>}
        <button type="submit" className="send">
          continue
        </button>
      </form>
    </div>
  )
}
