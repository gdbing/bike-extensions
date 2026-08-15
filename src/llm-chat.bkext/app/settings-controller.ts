import type { DOMProtocol } from 'bike/core'
import type { AppExtensionContext, DOMScriptHandle } from 'bike/app'
import {
  readProviderApiKeyStatuses,
  writeProviderApiKey
} from './api-keys'
import type { ProviderName } from './config'
import { getBundledConfig } from './config'
import {
  applyUserSettingsPatch,
  readUserSettingsSnapshot,
  registerConfigDefaults,
  USER_SETTING_KEYS,
  UserSettingsPatch,
  UserSettingsSnapshot
} from './user-settings'

type SettingsToDOMMessage = {
  type: 'llm-settings:snapshot'
  snapshot: UserSettingsSnapshot
}

type SettingsToAppMessage =
  | { type: 'llm-settings:ready' }
  | { type: 'llm-settings:update'; patch: UserSettingsPatch }
  | { type: 'llm-settings:api-key:update'; provider: ProviderName; value: string | null }
  | { type: 'bike:dismissed' }

interface SettingsProtocol extends DOMProtocol {
  toDOM: SettingsToDOMMessage
  toApp: SettingsToAppMessage
}

const SETTINGS_SCRIPT = 'Settings.js'
const ERROR_STATUS_TIMEOUT_MS = 8_000

export function registerSettings(context: AppExtensionContext): void {
  let config: ReturnType<typeof getBundledConfig>
  try {
    config = getBundledConfig()
    registerConfigDefaults(bike.defaults, config)
  } catch (error) {
    console.error('LLM Chat: Failed to prepare settings UI', error)
    showSettingsErrorStatus()
    return
  }

  void bike.settings.addItem<SettingsProtocol>({
    label: 'LLM Chat',
    script: SETTINGS_SCRIPT
  }).then((handle) => {
    const postSnapshot = () => postSettingsSnapshot(handle)
    handle.onmessage = (message) => {
      switch (message.type) {
        case 'llm-settings:ready':
          postSnapshot()
          return
        case 'llm-settings:update':
          applyUserSettingsPatch(bike.defaults, config, decodeSettingsTransportPatch(message.patch))
          postSnapshot()
          return
        case 'llm-settings:api-key:update':
          if (!writeProviderApiKey(message.provider, message.value)) {
            console.error(`LLM Chat: Failed to update ${message.provider} API key`)
            showSettingsErrorStatus('Could not update API key')
          }
          postSnapshot()
          return
      }
    }

    const observers = Object.values(USER_SETTING_KEYS).map(key =>
      bike.defaults.observe(key, postSnapshot)
    )

    context['llm-chat-settings'] = {
      dispose: () => {
        handle.dispose()
        observers.forEach(observer => observer.dispose())
      }
    }
  }).catch((error) => {
    console.error('LLM Chat: Failed to register settings UI', error)
    showSettingsErrorStatus()
  })
}

function showSettingsErrorStatus(message = 'Settings unavailable'): void {
  bike.frontmostOutlineEditor?.showStatusMessage(
    `LLM Chat: ${message}. See Bike Logs for details.`,
    ERROR_STATUS_TIMEOUT_MS
  )
}

function postSettingsSnapshot(handle: DOMScriptHandle<SettingsProtocol>): void {
  const config = getBundledConfig()
  handle.postMessage({
    type: 'llm-settings:snapshot',
    snapshot: encodeSettingsTransportSnapshot(
      readUserSettingsSnapshot(config, bike.defaults, readProviderApiKeyStatuses(config))
    )
  })
}

export function encodeSettingsTransportSnapshot(
  snapshot: UserSettingsSnapshot
): UserSettingsSnapshot {
  return {
    ...snapshot,
    values: {
      ...snapshot.values,
      defaultSystemMessage: encodeSettingsTransportText(snapshot.values.defaultSystemMessage)
    }
  }
}

export function decodeSettingsTransportPatch(patch: UserSettingsPatch): UserSettingsPatch {
  if (typeof patch.defaultSystemMessage !== 'string') return patch

  return {
    ...patch,
    defaultSystemMessage: decodeSettingsTransportText(patch.defaultSystemMessage)
  }
}

function encodeSettingsTransportText(value: string): string {
  return JSON.stringify(value)
}

function decodeSettingsTransportText(value: string): string {
  try {
    const parsed = JSON.parse(value)
    return typeof parsed === 'string' ? parsed : value
  } catch {
    return value
  }
}
