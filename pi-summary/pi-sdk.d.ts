// Provided by the running Pi CLI. No second Pi installation or private import paths.
declare module '@earendil-works/pi-coding-agent' {
  export function convertToLlm(messages: readonly unknown[]): unknown[]
  export function serializeConversation(messages: readonly unknown[]): string
}
