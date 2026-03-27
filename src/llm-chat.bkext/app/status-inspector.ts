import { DOMScriptHandle, Window } from 'bike/app'

type CacheStatusMessage =
  | { type: 'llm-cache-status'; state: 'idle' }
  | {
      type: 'llm-cache-status'
      state: 'active'
      cacheReadTokens: number
      cacheWriteTokens: number
      ttlSeconds: number
      startedAt: number
    }

type ActiveCacheStatusMessage = Extract<CacheStatusMessage, { state: 'active' }>

type CacheStatusProtocol = {
  toDOM: CacheStatusMessage
  toApp: { type: 'bike:dismissed' }
}

const STATUS_SCRIPT = 'LLMChatStatus.js'
const handles = new Map<Window, DOMScriptHandle<CacheStatusProtocol>>()

export async function registerStatusInspector(window: Window): Promise<void> {
  const handle = await window.inspector.addItem<CacheStatusProtocol>({
    label: 'LLM Cache',
    script: STATUS_SCRIPT
  })
  handles.set(window, handle)
}

function getHandle(window?: Window): DOMScriptHandle<CacheStatusProtocol> | undefined {
  if (!window) return undefined
  return handles.get(window)
}

export function resetStatus(window?: Window): void {
  const handle = getHandle(window)
  handle?.postMessage({ type: 'llm-cache-status', state: 'idle' } satisfies CacheStatusMessage)
}

export function updateCacheStatus(
  window: Window | undefined,
  data: Omit<ActiveCacheStatusMessage, 'state' | 'type'>
): void {
  const handle = getHandle(window)
  if (!handle) return
  handle.postMessage({
    type: 'llm-cache-status',
    state: 'active',
    ...data
  } satisfies CacheStatusMessage)
}
