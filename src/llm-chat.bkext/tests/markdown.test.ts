import { AttributedString } from 'bike/app'
import { streamResponseToOutline } from '../app/response-inserter'

describe('LLM Chat Markdown', () => {
  it('uses Bike Markdown for inserted response text', async () => {
    const outline = bike.testOutline()
    const user = outline.insertRows([{ text: '<user>' }], outline.root)[0]

    await streamResponseToOutline(
      outline,
      user,
      (async function* () {
        yield '- **Bold** and *italic* with `code`, ~~strike~~, [link](https://example.com), and 🐺\n' +
          '<result>value</result>\n' +
          '## Heading\n' +
          '---'
      })()
    )

    const [row, xml, heading, rule] = outline.root.children[1].children
    assert.equal(row.type, 'unordered')
    assert.equal(row.text.string, 'Bold and italic with code, strike, link, and 🐺')
    assert.equal(row.text.attributeAt('strong', 0, 'downstream'), '')
    assert.equal(row.text.attributeAt('em', 9, 'downstream'), '')
    assert.equal(row.text.attributeAt('code', 21, 'downstream'), '')
    assert.equal(row.text.attributeAt('s', 27, 'downstream'), '')
    assert.equal(row.text.attributeAt('a', 35, 'downstream'), 'https://example.com')

    const roundTrip = AttributedString.fromMarkdown(row.text.toMarkdown())
    assert.equal(roundTrip.string, row.text.string)
    assert.equal(roundTrip.attributeAt('strong', 0, 'downstream'), '')
    assert.equal(roundTrip.attributeAt('a', 35, 'downstream'), 'https://example.com')

    assert.equal(xml.text.string, '<result>value</result>')
    assert.equal(xml.text.toMarkdown(), '<result>value</result>')
    assert.equal(heading.type, 'heading')
    assert.equal(heading.text.string, 'Heading')
    assert.equal(rule.type, 'hr')
  })
})
