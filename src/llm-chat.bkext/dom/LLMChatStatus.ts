import { DOMExtensionContext, Message } from 'bike/dom'

type StatusState =
  | { state: 'idle' }
  | {
      state: 'active'
      cacheReadTokens: number
      cacheWriteTokens: number
      ttlSeconds: number
      startedAt: number
    }

type StatusMessage = { type: 'llm-cache-status' } & StatusState

export function activate(context: DOMExtensionContext) {
  const view = createStatusView(context.element)
  view.update({ state: 'idle' })

  context.onmessage = (message: Message) => {
    view.update(toStatusState(message))
  }
}

function createStatusView(root: HTMLElement) {
  applyTheme(root)

  const container = document.createElement('div')
  Object.assign(container.style, {
    fontFamily: '"Avenir Next", "Avenir", "Gill Sans", "Trebuchet MS", sans-serif',
    padding: '10px 12px',
    color: 'var(--llm-cache-text)',
    backgroundColor: 'var(--llm-cache-bg)'
  })

  const title = document.createElement('div')
  title.textContent = 'LLM Cache'
  Object.assign(title.style, {
    fontSize: '12px',
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
    fontWeight: '700',
    color: 'var(--llm-cache-title)',
    marginBottom: '8px'
  })

  const body = document.createElement('div')
  container.append(title, body)
  root.replaceChildren(container)

  let timer: ReturnType<typeof setInterval> | null = null

  const update = (status: StatusState) => {
    if (timer) {
      clearInterval(timer)
      timer = null
    }

    body.replaceChildren()
    if (status.state !== 'active' || (status.cacheReadTokens <= 0 && status.cacheWriteTokens <= 0)) {
      body.append(createMutedText('No cache activity yet.'))
      return
    }

    const metrics = document.createElement('div')
    Object.assign(metrics.style, {
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
      fontSize: '12px'
    })

    const expiresValue = document.createElement('span')
    applyValueStyle(expiresValue)
    metrics.append(
      createMetricRow('Cache read', formatNumber(status.cacheReadTokens)),
      createMetricRow('Cache write', formatNumber(status.cacheWriteTokens)),
      createMetricRow('Expires in', expiresValue)
    )
    body.append(metrics)

    const updateRemaining = () => {
      const elapsed = (Date.now() - status.startedAt) / 1000
      expiresValue.textContent = formatDuration(Math.max(status.ttlSeconds - elapsed, 0))
    }
    updateRemaining()
    timer = setInterval(updateRemaining, 1000)
  }

  return { update }
}

function createMutedText(text: string): HTMLDivElement {
  const element = document.createElement('div')
  element.textContent = text
  Object.assign(element.style, {
    fontSize: '12px',
    color: 'var(--llm-cache-muted)'
  })
  return element
}

function createMetricRow(label: string, value: string | HTMLElement): HTMLDivElement {
  const row = document.createElement('div')
  Object.assign(row.style, {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '6px 8px',
    borderRadius: '6px',
    backgroundColor: 'var(--llm-cache-panel)',
    border: '1px solid var(--llm-cache-border)'
  })

  const labelElement = document.createElement('span')
  labelElement.textContent = label
  labelElement.style.color = 'var(--llm-cache-muted)'

  const valueElement = typeof value === 'string' ? document.createElement('span') : value
  if (typeof value === 'string') {
    valueElement.textContent = value
    applyValueStyle(valueElement)
  }

  row.append(labelElement, valueElement)
  return row
}

function applyValueStyle(element: HTMLElement): void {
  Object.assign(element.style, {
    fontWeight: '600',
    color: 'var(--llm-cache-title)'
  })
}

function applyTheme(root: HTMLElement): void {
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  const setTheme = (isDark: boolean) => {
    if (isDark) {
      root.style.setProperty('--llm-cache-bg', 'rgb(30, 30, 30)')
      root.style.setProperty('--llm-cache-panel', 'rgb(46, 46, 46)')
      root.style.setProperty('--llm-cache-border', 'rgb(72, 72, 72)')
      root.style.setProperty('--llm-cache-text', 'rgb(235, 235, 235)')
      root.style.setProperty('--llm-cache-muted', 'rgb(165, 165, 165)')
      root.style.setProperty('--llm-cache-title', 'rgb(245, 245, 245)')
    } else {
      root.style.setProperty('--llm-cache-bg', 'rgb(255, 255, 255)')
      root.style.setProperty('--llm-cache-panel', 'rgb(248, 250, 252)')
      root.style.setProperty('--llm-cache-border', 'rgb(226, 232, 240)')
      root.style.setProperty('--llm-cache-text', 'rgb(31, 41, 55)')
      root.style.setProperty('--llm-cache-muted', 'rgb(100, 116, 139)')
      root.style.setProperty('--llm-cache-title', 'rgb(15, 23, 42)')
    }
    root.style.setProperty('color-scheme', isDark ? 'dark' : 'light')
  }

  setTheme(media.matches)
  const listener = (event: MediaQueryListEvent) => setTheme(event.matches)
  if (media.addEventListener) {
    media.addEventListener('change', listener)
  } else {
    media.addListener(listener)
  }
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return '0'
  return Math.max(0, Math.round(value)).toLocaleString('en-US')
}

function formatDuration(seconds: number): string {
  const totalSeconds = Math.ceil(seconds)
  const minutes = Math.floor(totalSeconds / 60)
  const remainingSeconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`
}

function toStatusState(message: Message): StatusState {
  if (message.type !== 'llm-cache-status') {
    return { state: 'idle' }
  }

  const statusMessage = message as StatusMessage
  if (statusMessage.state === 'active') {
    return {
      state: 'active',
      cacheReadTokens: Number(statusMessage.cacheReadTokens ?? 0),
      cacheWriteTokens: Number(statusMessage.cacheWriteTokens ?? 0),
      ttlSeconds: Number(statusMessage.ttlSeconds ?? 0),
      startedAt: Number(statusMessage.startedAt ?? Date.now())
    }
  }

  return { state: 'idle' }
}
