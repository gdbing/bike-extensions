import { Color, defineEditorStyleModifier } from 'bike/style'
import configJson from '../config.json'

const MARKER_ATTRIBUTE = 'llm-marker'

type MarkerColors = {
  user?: string
  system?: string
  assistant?: string
  default?: string
}

const DEFAULT_COLORS: Required<MarkerColors> = {
  user: '#2F6FDB',
  system: '#B25E00',
  assistant: '#18794E',
  default: '#6B7280'
}

const markerColors: MarkerColors =
  (configJson as { ui?: { markerColors?: MarkerColors } }).ui?.markerColors ?? {}

function colorFromHex(value?: string): Color | null {
  if (!value) return null
  const hex = value.trim().replace(/^#/, '')
  if (!(hex.length === 6 || hex.length === 8)) return null

  const red = Number.parseInt(hex.slice(0, 2), 16)
  const green = Number.parseInt(hex.slice(2, 4), 16)
  const blue = Number.parseInt(hex.slice(4, 6), 16)
  const alpha = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255

  if ([red, green, blue, alpha].some(Number.isNaN)) return null
  return new Color(red / 255, green / 255, blue / 255, alpha / 255)
}

function resolveColor(name: keyof MarkerColors): Color | null {
  return (
    colorFromHex(markerColors[name]) ??
    colorFromHex(DEFAULT_COLORS[name])
  )
}

const modifier = defineEditorStyleModifier('llm-chat', 'LLM Chat Markers')

modifier.layer('row-formatting', (row) => {
  const defaultColor = resolveColor('default')
  if (defaultColor) {
    row(`.@${MARKER_ATTRIBUTE}`, (context, rowStyle) => {
      rowStyle.text.color = defaultColor
    })
  }

  const userColor = resolveColor('user')
  if (userColor) {
    row(`.@${MARKER_ATTRIBUTE} = user`, (context, rowStyle) => {
      rowStyle.text.color = userColor
    })
  }

  const systemColor = resolveColor('system')
  if (systemColor) {
    row(`.@${MARKER_ATTRIBUTE} = system`, (context, rowStyle) => {
      rowStyle.text.color = systemColor
    })
  }

  const assistantColor = resolveColor('assistant')
  if (assistantColor) {
    row(`.@${MARKER_ATTRIBUTE} = assistant`, (context, rowStyle) => {
      rowStyle.text.color = assistantColor
    })
  }
})
