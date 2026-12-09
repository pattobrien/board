import 'micromark-util-types'

declare module 'micromark-util-types' {
  interface TokenTypeMap {
    boardMention: 'boardMention'
    boardMentionMarker: 'boardMentionMarker'
    boardMentionId: 'boardMentionId'
  }
}
