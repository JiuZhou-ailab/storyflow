export const RELEASE_MODEL_CANARY_AUDIENCE = 'storyflow-release-model-canary'
export const RELEASE_MODEL_CANARY_HEADER = 'x-storyflow-release-canary'
export const RELEASE_MODEL_CANARY_SCOPE = 'model:release-canary'

export async function releaseModelCanarySessionHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
}
