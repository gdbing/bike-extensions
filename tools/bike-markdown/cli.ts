import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { bikeToMarkdown, ConversionError, markdownToBike } from './index.js'

const help = `Convert native Bike documents and ordinary Markdown.

Usage:
  npm run convert -- to-md input.bike [-o output.md] [--structured] [--force] [--strict]
  npm run convert -- to-bike input.md [-o output.bike] [--structured] [--force] [--strict]

Without -o, writes to standard output. Use "-" as the input for standard input.
Existing output files are protected unless --force is given.
Content the other format cannot represent falls back to the closest
equivalent, with a warning on standard error. Add --strict to fail instead.
The input file itself is never overwritten.

--structured keeps Bike's outline instead of mapping indentation to headings:
one line per row, one tab per level, row attributes as {key=value}.
`

let strict = false

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      force: { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      structured: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h' }
    }
  })
  if (values.help) {
    process.stdout.write(help)
    return
  }
  const [direction, input] = positionals
  if (positionals.length !== 2 || !['to-md', 'to-bike'].includes(direction)) throw new Error(help)
  if (values.output && input !== '-') {
    const inputPath = await realpath(input)
    const outputPath = await realpath(values.output).catch(() => resolve(values.output!))
    const sourceStat = await stat(inputPath)
    const outputStat = await stat(outputPath).catch(() => undefined)
    if (inputPath === outputPath || (outputStat?.dev === sourceStat.dev && outputStat.ino === sourceStat.ino)) {
      throw new Error('Choose a different output file; the source is never overwritten.')
    }
  }
  const source = input === '-'
    ? await readStandardInput()
    : await readFile(input, 'utf8')
  const warn = (message: string) => process.stderr.write(`bike-markdown: warning: ${message}\n`)
  strict = values.strict
  const result = direction === 'to-md'
    ? bikeToMarkdown(source, { strict: values.strict, structured: values.structured, warn })
    : markdownToBike(source, { strict: values.strict, structured: values.structured, warn })
  if (values.output) await writeFile(values.output, result, { encoding: 'utf8', flag: values.force ? 'w' : 'wx' })
  else process.stdout.write(result)
}

async function readStandardInput(): Promise<string> {
  process.stdin.setEncoding('utf8')
  let result = ''
  for await (const chunk of process.stdin) result += chunk
  return result
}

main().catch(error => {
  const bug = (error instanceof ConversionError && !strict) || error instanceof TypeError || error instanceof RangeError
  process.stderr.write(`bike-markdown: ${bug ? 'internal error (this is a bug; please report the document): ' : ''}${error?.message ?? error}\n`)
  process.exitCode = 1
})
