import { factoryDestination } from 'micromark-factory-destination'
import { factoryLabel } from 'micromark-factory-label'
import { factoryTitle } from 'micromark-factory-title'
import { factoryWhitespace } from 'micromark-factory-whitespace'
import { autolink, codeText } from 'micromark-core-commonmark'
import { asciiPunctuation, markdownLineEndingOrSpace } from 'micromark-util-character'
import { normalizeIdentifier } from 'micromark-util-normalize-identifier'
import type { Code, Construct, Extension, State as Step, Token } from 'micromark-util-types'

type MdNode = { type: string; value?: string; id?: string; children?: MdNode[]; data?: unknown }

// A mention is `@[actor-id]` or `@[email]`, as the board stores one: any other `@word` is text. It's
// read as one piece where markdown is, so nothing in its ID is markdown: not `_joe_` in
// `@[tailscale:user:_joe_@acme.dev]`, and not the email GFM would link.
type Compile = { enter: (node: MdNode, token: Token) => void; exit: (token: Token) => void; sliceSerialize: (token: Token) => string; stack: MdNode[] }

const AT = 64
const OPEN = 91
const CLOSE = 93
const PAREN = 40
const BACKSLASH = 92
const LESS = 60
const TICK = 96
const char = (code: Code) => (code === null || code < 0 ? ' ' : String.fromCharCode(code))
/** What can come just before a mention: not a word, an `@`, a `.`, or a `-`, so an email or a longer token holds none. */
const starts = (code: Code) => !/[\w@.-]/.test(char(code))
/** What an ID holds, as in board: anything but a space or `]`, which ends it. */
const held = (code: Code) => !/\s/.test(char(code))

// What makes `[label]` a link after it, as CommonMark reads one: `(destination "title")`, or a
// `[reference]` the text defines. These are micromark's own steps for them.
const resource: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const end: Step = (code) => {
      if (code !== 41) return nok(code)
      effects.enter('resourceMarker')
      effects.consume(code)
      effects.exit('resourceMarker')
      effects.exit('resource')
      return ok
    }
    const titled: Step = (code) => (markdownLineEndingOrSpace(code) ? factoryWhitespace(effects, end)(code) : end(code))
    const between: Step = (code) =>
      code === 34 || code === 39 || code === 40 ? factoryTitle(effects, titled, nok, 'resourceTitle', 'resourceTitleMarker', 'resourceTitleString')(code) : end(code)
    const destined: Step = (code) => (markdownLineEndingOrSpace(code) ? factoryWhitespace(effects, between)(code) : end(code))
    const open: Step = (code) =>
      code === 41
        ? end(code)
        : factoryDestination(effects, destined, nok, 'resourceDestination', 'resourceDestinationLiteral', 'resourceDestinationLiteralMarker', 'resourceDestinationRaw', 'resourceDestinationString', 32)(code)
    return (code) => {
      effects.enter('resource')
      effects.enter('resourceMarker')
      effects.consume(code)
      effects.exit('resourceMarker')
      return (next) => (markdownLineEndingOrSpace(next) ? factoryWhitespace(effects, open)(next) : open(next))
    }
  },
}

const reference: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const self = this
    const labeled: Step = (code) => (self.parser.defined.includes(normalizeIdentifier(self.sliceSerialize(self.events.at(-1)![1]).slice(1, -1))) ? ok(code) : nok(code))
    return factoryLabel.call(self, effects, labeled, nok, 'reference', 'referenceMarker', 'referenceString')
  },
}

// `[]`, after a `[label]` the text defines.
const collapsed: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const close: Step = (code) => {
      if (code !== CLOSE) return nok(code)
      effects.enter('referenceMarker')
      effects.consume(code)
      effects.exit('referenceMarker')
      effects.exit('reference')
      return ok
    }
    return (code) => {
      effects.enter('reference')
      effects.enter('referenceMarker')
      effects.consume(code)
      effects.exit('referenceMarker')
      return close
    }
  },
}

// The last mention a parse gave up on: from its start to where it gave up, by offset in the text.
// A mention that starts inside that span reads what the first did from there on, the same way, and
// gives up where it did: its `@[` is a `[` the first's ID holds, so the label its `]` would close
// starts at the same `[`. Skipping it keeps `@[@[@[…` linear, not a read to the end from each `@[`.
const abandoned = new WeakMap<object, { from: number; until: number }>()

/**
 * Markdown the author wrote wins over a mention, as it does in GFM, where a mention is text: a link
 * its `]` closes, an autolink, or a code span that starts in its ID. The rest of what's in an ID,
 * a lone `[`, `<`, or `` ` `` included, is the ID's.
 */
const mention: Construct = {
  name: 'boardMention',
  previous: starts,
  tokenize(effects, ok, outright) {
    const self = this
    const from = self.now().offset
    const nok: Step = (code) => {
      abandoned.set(self.parser, { from, until: self.now().offset })
      return outright(code)
    }
    let id = ''
    // Where the label its `]` would close starts in the ID: after the ID's last `[` that isn't
    // escaped, as CommonMark matches a `]` with the nearest `[` before it.
    let label = 0
    // Whether the last of the ID is a `\` that escapes what's next, or a `` ` `` that isn't escaped.
    let slash = false
    let tick = false
    let escapedClose = false
    // As CommonMark reads `[label]` and what follows it: `(…)` that's a resource, or else the label
    // defined; `[…]` a defined reference, or else the label defined and `[]`; anything else, the
    // label defined. An undefined `[reference]` keeps it from being a shortcut.
    const after: Step = (code) => {
      if (escapedClose) return ok(code)
      const defined = self.parser.defined.includes(normalizeIdentifier(id.slice(label)))
      if (code === PAREN) return effects.check(resource, nok, defined ? nok : ok)(code)
      if (code === OPEN) return effects.check(reference, nok, defined ? effects.check(collapsed, nok, ok) : ok)(code)
      return defined ? nok(code) : ok(code)
    }
    const take: Step = (code) => {
      const escaped = slash && asciiPunctuation(code)
      if (code === OPEN && !escaped) label = id.length + 1
      slash = code === BACKSLASH && !escaped
      tick = code === TICK && !escaped
      id += char(code)
      effects.consume(code)
      return inside
    }
    const inside: Step = (code) => {
      if (code === CLOSE && id !== '') {
        escapedClose = slash
        effects.exit('boardMentionId')
        effects.enter('boardMentionMarker')
        effects.consume(code)
        effects.exit('boardMentionMarker')
        effects.exit('boardMention')
        return after
      }
      if (code === CLOSE || !held(code)) return nok(code)
      if (slash && asciiPunctuation(code)) return take(code)
      if (code === LESS) return effects.check(autolink, nok, take)(code)
      // A run of backticks opens a code span at its first.
      if (code === TICK && !tick) return effects.check(codeText, nok, take)(code)
      return take(code)
    }
    const at: Step = (code) => {
      if (code !== AT) return nok(code)
      effects.consume(code)
      return open
    }
    const open: Step = (code) => {
      if (code !== OPEN) return nok(code)
      effects.consume(code)
      effects.exit('boardMentionMarker')
      effects.enter('boardMentionId')
      return inside
    }
    return (code) => {
      // `\@[…]` is one as well, as board reads it: markdown's escape would make its `@` text.
      const escaped = code === BACKSLASH
      const last = abandoned.get(self.parser)
      if (last && last.from < from && from < last.until) return outright(code)
      if (!escaped && !starts(self.previous)) return outright(code)
      effects.enter('boardMention')
      effects.enter('boardMentionMarker')
      if (!escaped) return at(code)
      effects.consume(code)
      return at
    }
  },
}
// Tried before markdown's escape, which would take `\@` first, as an extension's constructs are.
// What comes before its `@` is the `\`, which may.
const escapedMention: Construct = { name: 'boardMentionEscaped', tokenize: mention.tokenize }

const fromMarkdown = {
  enter: {
    boardMention(this: Compile, token: Token) {
      this.enter({ type: 'mention', id: '' }, token)
    },
  },
  exit: {
    boardMentionId(this: Compile, token: Token) {
      this.stack.at(-1)!.id = this.sliceSerialize(token)
    },
    // As board writes it, for what reads a mention as text: an image's alt, made when its label is read.
    boardMention(this: Compile, token: Token) {
      const node = this.stack.at(-1)!
      node.value = `@[${node.id}]`
      this.exit(token)
    },
  },
}

/** Reads the mentions in text, but not inside code or links: each reads as who it mentions, by `names`, or as it's written. */
export const remarkMentions = (names: Record<string, string>) =>
  function (this: { data(): unknown }) {
    const data = this.data() as { micromarkExtensions?: unknown[]; fromMarkdownExtensions?: unknown[] }
    ;(data.micromarkExtensions ??= []).push({ text: { [AT]: mention, [BACKSLASH]: escapedMention } } satisfies Extension)
    ;(data.fromMarkdownExtensions ??= []).push(fromMarkdown)
    const walk = (node: MdNode, linked: boolean) => {
      node.children = node.children?.map((child) => {
        if (child.type !== 'mention') {
          walk(child, linked || child.type === 'link' || child.type === 'linkReference')
          return child
        }
        const id = child.id ?? ''
        if (linked) return { type: 'text', value: `@[${id}]` }
        const shown = `@${names[id] ?? id}`
        return { type: 'mention', value: shown, data: { hName: 'span', hProperties: { className: ['mention'], title: id }, hChildren: [{ type: 'text', value: shown }] } }
      })
    }
    return (tree: MdNode) => walk(tree, false)
  }
