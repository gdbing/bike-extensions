import { Color, defineEditorStyleModifier } from 'bike/style'

const CODE_BACKGROUND_ALPHA = 0.2
const CODE_CORNER_RADIUS = 3

const modifier = defineEditorStyleModifier('grahams-style', "Graham's Style")

modifier.layer('row-formatting', (row) => {
  row('.note', (_context, rowStyle) => {
    rowStyle.text.color = rowStyle.text.color.alphaSet(0.5)
  })

  row('.codeblock', (_context, rowStyle) => {
    rowStyle.text.decoration('grahams-style-codeblock-background', (background, layout) => {
      background.anchor.x = 0
      background.anchor.y = 0
      background.x = layout.leading
      background.y = layout.top
      background.width = layout.width
      background.height = layout.height
      background.color = Color.systemGray().alphaSet(CODE_BACKGROUND_ALPHA)
      background.zPosition = -1
      background.corners.radius = CODE_CORNER_RADIUS
      background.mergable = true
    })
  })
})

modifier.layer('run-formatting', (_row, run) => {
  run('.@code', (_context, text) => {
    text.decoration('grahams-style-code-background', (background, layout) => {
      background.anchor.x = 0
      background.anchor.y = 0
      background.x = layout.leading
      background.y = layout.top
      background.width = layout.width
      background.height = layout.height
      background.color = Color.systemGray().alphaSet(CODE_BACKGROUND_ALPHA)
      background.zPosition = -1
      background.corners.radius = CODE_CORNER_RADIUS
      background.mergable = true
    })
  })
})
