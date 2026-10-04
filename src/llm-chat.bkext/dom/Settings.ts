import type { DOMExtensionContext, DOMProtocol } from 'bike/dom'

type SettingsValues = {
  defaultModel: string
  maxTokens: number
  reasoningEffort: 'none' | 'medium' | 'high' | 'xhigh'
  defaultSystemMessage: string
}

type ProviderApiKeyStatus = {
  provider: ProviderName
  label: string
  configured: boolean
}

type SettingsSnapshot = {
  values: SettingsValues
  modelOptions: string[]
  providerApiKeys?: ProviderApiKeyStatus[]
}

type SettingsPatch = Partial<{
  defaultModel: string | null
  maxTokens: number | null
  reasoningEffort: SettingsValues['reasoningEffort'] | null
  defaultSystemMessage: string | null
}>

type SettingsToDOMMessage = {
  type: 'llm-settings:snapshot'
  snapshot: SettingsSnapshot
}

type SettingsToAppMessage =
  | { type: 'llm-settings:ready' }
  | { type: 'llm-settings:update'; patch: SettingsPatch }
  | { type: 'llm-settings:api-key:update'; provider: ProviderName; value: string | null }

type ProviderName =
  | 'anthropic'
  | 'claude'
  | 'openai'
  | 'openai-codex'
  | 'openrouter'

const MASKED_API_KEY_VALUE = '*'.repeat(60)

interface SettingsProtocol extends DOMProtocol {
  toDOM: SettingsToDOMMessage
  toApp: SettingsToAppMessage
}

type SettingsRenderState = {
  latestSnapshot: SettingsSnapshot | null
  pendingSnapshot: SettingsSnapshot | null
}

export function activate(context: DOMExtensionContext<SettingsProtocol>) {
  const root = context.element
  const state: SettingsRenderState = {
    latestSnapshot: null,
    pendingSnapshot: null
  }
  applyRootStyle(root)

  context.onmessage = (message) => {
    if (message.type !== 'llm-settings:snapshot') return
    renderSnapshot(root, context, state, message.snapshot)
  }

  context.postMessage({ type: 'llm-settings:ready' })
}

function renderSnapshot(
  root: HTMLElement,
  context: DOMExtensionContext<SettingsProtocol>,
  state: SettingsRenderState,
  snapshot: SettingsSnapshot
): void {
  const decodedSnapshot = decodeTransportSnapshot(snapshot)
  state.latestSnapshot = decodedSnapshot

  if (shouldDeferSnapshot(root)) {
    state.pendingSnapshot = decodedSnapshot
    return
  }

  state.pendingSnapshot = null
  renderSettings(root, context, state, decodedSnapshot)
}

function renderSettings(
  root: HTMLElement,
  context: DOMExtensionContext<SettingsProtocol>,
  state: SettingsRenderState,
  snapshot: SettingsSnapshot
): void {
  root.replaceChildren()
  root.append(
    createModelRow(context, snapshot),
    createReasoningRow(context, snapshot),
    createMaxTokensRow(root, context, state, snapshot),
    createSystemMessageRow(root, context, state, snapshot),
    ...createApiKeyRows(root, context, state, snapshot)
  )
}

function createReasoningRow(
  context: DOMExtensionContext<SettingsProtocol>,
  snapshot: SettingsSnapshot
): HTMLDivElement {
  const select = document.createElement('select')
  applyControlStyle(select)
  for (const [value, label] of [
    ['none', 'None'],
    ['medium', 'Medium'],
    ['high', 'High'],
    ['xhigh', 'Extra high']
  ]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    select.append(option)
  }
  select.value = snapshot.values.reasoningEffort
  select.addEventListener('change', () => {
    postPatch(context, { reasoningEffort: select.value as SettingsValues['reasoningEffort'] })
  })
  const row = createRow('Reasoning level', select)
  const note = document.createElement('span')
  note.textContent = 'Uses the first four levels the model offers. Some models cannot turn reasoning off.'
  Object.assign(note.style, { display: 'block', marginTop: '5px', fontSize: '11px', opacity: '0.7' })
  row.append(note)
  return row
}

function shouldDeferSnapshot(root: HTMLElement): boolean {
  const activeElement = document.activeElement
  return (
    activeElement instanceof HTMLInputElement &&
    root.contains(activeElement) &&
    (activeElement.type === 'number' || activeElement.type === 'password')
  ) || (
    activeElement instanceof HTMLTextAreaElement &&
    root.contains(activeElement)
  )
}

function createModelRow(
  context: DOMExtensionContext<SettingsProtocol>,
  snapshot: SettingsSnapshot
): HTMLDivElement {
  const modelSelect = document.createElement('select')
  applyControlStyle(modelSelect)

  for (const option of snapshot.modelOptions) {
    const optionElement = document.createElement('option')
    optionElement.value = option
    optionElement.textContent = option
    modelSelect.append(optionElement)
  }

  modelSelect.value = snapshot.values.defaultModel
  modelSelect.addEventListener('change', () => {
    postPatch(context, { defaultModel: modelSelect.value })
  })

  return createRow('Default model', modelSelect)
}

function createMaxTokensRow(
  root: HTMLElement,
  context: DOMExtensionContext<SettingsProtocol>,
  state: SettingsRenderState,
  snapshot: SettingsSnapshot
): HTMLDivElement {
  const input = document.createElement('input')
  input.type = 'number'
  input.min = '1'
  input.step = '1'
  input.value = String(snapshot.values.maxTokens)
  applyControlStyle(input)

  const commit = () => {
    const trimmed = input.value.trim()
    if (!trimmed) {
      postPatch(context, { maxTokens: null })
      renderPendingSnapshot(root, context, state)
      return
    }

    const value = Number(trimmed)
    if (Number.isFinite(value) && value > 0) {
      postPatch(context, { maxTokens: Math.floor(value) })
    } else {
      input.value = String(snapshot.values.maxTokens)
    }
    renderPendingSnapshot(root, context, state)
  }

  input.addEventListener('blur', commit)
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') input.blur()
  })

  return createRow('Max tokens', input)
}

function createSystemMessageRow(
  root: HTMLElement,
  context: DOMExtensionContext<SettingsProtocol>,
  state: SettingsRenderState,
  snapshot: SettingsSnapshot
): HTMLDivElement {
  const textarea = document.createElement('textarea')
  textarea.rows = 5
  textarea.value = snapshot.values.defaultSystemMessage
  applyControlStyle(textarea)
  Object.assign(textarea.style, {
    minHeight: '96px',
    resize: 'vertical',
    padding: '7px 8px'
  })
  textarea.addEventListener('blur', () => {
    postPatch(context, {
      defaultSystemMessage: textarea.value.trim().length > 0 ? textarea.value : null
    })
    renderPendingSnapshot(root, context, state)
  })

  return createRow('System message', textarea)
}

function renderPendingSnapshot(
  root: HTMLElement,
  context: DOMExtensionContext<SettingsProtocol>,
  state: SettingsRenderState
): void {
  if (!state.pendingSnapshot) return

  const snapshot = state.pendingSnapshot
  state.pendingSnapshot = null
  renderSettings(root, context, state, snapshot)
}

function createApiKeyRows(
  root: HTMLElement,
  context: DOMExtensionContext<SettingsProtocol>,
  state: SettingsRenderState,
  snapshot: SettingsSnapshot
): HTMLDivElement[] {
  return (snapshot.providerApiKeys ?? []).map(status => (
    createApiKeyRow(root, context, state, status)
  ))
}

function createApiKeyRow(
  root: HTMLElement,
  context: DOMExtensionContext<SettingsProtocol>,
  state: SettingsRenderState,
  status: ProviderApiKeyStatus
): HTMLDivElement {
  const input = document.createElement('input')
  input.type = 'password'
  input.autocomplete = 'off'
  input.spellcheck = false
  input.placeholder = 'Paste API key'
  const initialValue = status.configured ? MASKED_API_KEY_VALUE : ''
  input.value = initialValue
  applyControlStyle(input)

  const restoreSnapshotValue = () => {
    input.value = initialValue
  }

  const commit = () => {
    const value = input.value.trim()
    if (value === initialValue) {
      renderPendingSnapshot(root, context, state)
      return
    }

    context.postMessage({
      type: 'llm-settings:api-key:update',
      provider: status.provider,
      value: value.length > 0 ? value : null
    })
    renderPendingSnapshot(root, context, state)
  }

  input.addEventListener('focus', () => {
    if (status.configured) input.select()
  })
  input.addEventListener('blur', commit)
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') input.blur()
    if (event.key === 'Escape') {
      restoreSnapshotValue()
      input.blur()
    }
  })

  return createRow(`${status.label} API key`, input)
}

function postPatch(
  context: DOMExtensionContext<SettingsProtocol>,
  patch: SettingsPatch
): void {
  context.postMessage({ type: 'llm-settings:update', patch: encodeTransportPatch(patch) })
}

function decodeTransportSnapshot(snapshot: SettingsSnapshot): SettingsSnapshot {
  return {
    ...snapshot,
    values: {
      ...snapshot.values,
      defaultSystemMessage: decodeTransportText(snapshot.values.defaultSystemMessage)
    }
  }
}

function encodeTransportPatch(patch: SettingsPatch): SettingsPatch {
  if (typeof patch.defaultSystemMessage !== 'string') return patch

  return {
    ...patch,
    defaultSystemMessage: encodeTransportText(patch.defaultSystemMessage)
  }
}

function encodeTransportText(value: string): string {
  return JSON.stringify(value)
}

function decodeTransportText(value: string): string {
  try {
    const parsed = JSON.parse(value)
    return typeof parsed === 'string' ? parsed : value
  } catch {
    return value
  }
}

function createRow(
  label: string | null,
  control: HTMLElement
): HTMLDivElement {
  const row = document.createElement('div')
  Object.assign(row.style, {
    padding: '8px 0',
    borderBottom: '1px solid rgba(128, 128, 128, 0.25)'
  })

  if (label) {
    const wrapper = document.createElement('label')
    Object.assign(wrapper.style, {
      display: 'flex',
      flexDirection: 'column',
      gap: '5px',
      minWidth: '0'
    })
    wrapper.append(createLabelText(label), control)
    row.append(wrapper)
  } else {
    row.append(control)
  }

  return row
}

function createLabelText(label: string): HTMLSpanElement {
  const element = document.createElement('span')
  element.textContent = label
  Object.assign(element.style, {
    fontSize: '12px',
    fontWeight: '600',
    letterSpacing: '0'
  })
  return element
}

function applyRootStyle(root: HTMLElement): void {
  Object.assign(root.style, {
    boxSizing: 'border-box',
    width: '100%',
    minWidth: '280px',
    padding: '14px 16px',
    color: 'CanvasText',
    backgroundColor: 'Canvas',
    colorScheme: 'light dark',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif',
    fontSize: '13px',
    lineHeight: '1.35'
  })
}

function applyControlStyle(control: HTMLElement): void {
  Object.assign(control.style, {
    boxSizing: 'border-box',
    width: '100%',
    minWidth: '0',
    height: '30px',
    borderRadius: '6px',
    border: '1px solid rgba(128, 128, 128, 0.45)',
    backgroundColor: 'Canvas',
    color: 'CanvasText',
    font: 'inherit',
    padding: '0 8px'
  })
}
