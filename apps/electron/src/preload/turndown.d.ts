// The package ships no types. Only what page-clip.ts uses is declared.
declare module 'turndown' {
  interface Rule {
    filter: string | string[] | ((node: Node) => boolean)
    replacement: (content: string, node: Node) => string
  }
  export default class TurndownService {
    constructor(options?: Record<string, string>)
    escape: (text: string) => string
    addRule(key: string, rule: Rule): this
    turndown(input: string | HTMLElement): string
  }
}
