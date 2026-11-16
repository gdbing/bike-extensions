import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { bikeToMarkdown, markdownToBike } from '../out/bike-markdown/index.js'

const examples = [
  readFileSync(new URL('../tools/bike-markdown/tests/fixtures/writing.md', import.meta.url), 'utf8'),
  '# Test\n\n[**Link**](https://example.com "Title") and hard\\\nbreak.\n\n```js\n\tcode\n\nend\n```\n\n- [x] Done\n',
  '<p align="center">\n<img src="image.png" />\n</p>\n\nText <span class="note">**bold**</span> and <!-- comment -->.\n',
  '![Screenshot](.github/images/screenshot.png)\n\nText ![Inline](image.png "Title") after.\n\n[![Linked](icon.png)](https://example.com)\n',
  '<p align="center">Intro</p>\n\n<h1 align="center">Title</h1>\n\n## Features\n\nText\n\n### Details\n\n## Downloads\n',
  '# Parent\n\n<h3 align="center">Skipped level</h3>\n\n#### Details\n'
]
const application = process.argv[2] ?? '/Applications/Bike-2.app'
const request = {
  input: JSON.stringify(examples.map(example => markdownToBike(example))),
  script: `(input) => {
    const { Outline } = require('bike/app');
    return JSON.stringify(JSON.parse(input).map(data => {
      const outline = new Outline({data, format:'bike'});
      return outline.archive('bike').data;
    }));
  }`
}
const script = `var app = Application(${JSON.stringify(application)});
if (!app.running()) throw new Error('The selected Bike app is not running');
app.evaluate(${JSON.stringify(request)});`
const result = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8' })
if (result.status !== 0) throw new Error(result.stderr || result.error?.message || 'Bike scripting failed')
const archives = JSON.parse(result.stdout)
for (let index = 0; index < examples.length; index++) {
  assert.equal(bikeToMarkdown(archives[index]), bikeToMarkdown(markdownToBike(examples[index])), `Bike round trip ${index + 1}`)
}
console.log(`Verified ${examples.length} round trips through temporary Bike outlines. Open documents were not modified.`)
