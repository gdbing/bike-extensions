import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, linkSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const cliPath = fileURLToPath(new URL('../cli.js', import.meta.url))

function run(args: string[], input?: string) {
  return spawnSync(process.execPath, [cliPath, ...args], { input, encoding: 'utf8' })
}

test('CLI supports both directions through standard input and output', () => {
  const native = run(['to-bike', '-'], '# Heading\n\nText\n')
  assert.equal(native.status, 0, native.stderr)
  assert.match(native.stdout, /data-type="heading"/)
  const markdown = run(['to-md', '-'], native.stdout)
  assert.equal(markdown.status, 0, markdown.stderr)
  assert.equal(markdown.stdout, '# Heading\n\nText\n')
})

test('CLI warns about dropped span formatting, and --strict rejects it', () => {
  const native = '<?xml version="1.0"?><html><head/><body><ul><li><p><span data-x="1">Text</span></p></li></ul></body></html>'
  const lenient = run(['to-md', '-'], native)
  assert.equal(lenient.status, 0, lenient.stderr)
  assert.equal(lenient.stdout, 'Text\n')
  assert.match(lenient.stderr, /warning: Dropped Bike text attribute "data-x"/)
  const strict = run(['to-md', '--strict', '-'], native)
  assert.equal(strict.status, 1)
  assert.match(strict.stderr, /Dropped Bike text attribute "data-x"/)
})

test('CLI protects existing output, source paths, symbolic links and hard links', () => {
  const folder = mkdtempSync(join(tmpdir(), 'bike-markdown-test-'))
  try {
    const input = join(folder, 'input.md')
    const output = join(folder, 'output.bike')
    const alias = join(folder, 'alias.bike')
    const hardlink = join(folder, 'hardlink.bike')
    writeFileSync(input, '# Heading\n')
    writeFileSync(output, 'Keep me')
    const protectedOutput = run(['to-bike', input, '-o', output])
    assert.equal(protectedOutput.status, 1)
    assert.equal(readFileSync(output, 'utf8'), 'Keep me')
    const forced = run(['to-bike', input, '-o', output, '--force'])
    assert.equal(forced.status, 0, forced.stderr)
    assert.match(readFileSync(output, 'utf8'), /data-type="heading"/)
    symlinkSync(input, alias)
    linkSync(input, hardlink)
    for (const destination of [input, alias, hardlink]) {
      const protectedSource = run(['to-bike', input, '-o', destination, '--force'])
      assert.equal(protectedSource.status, 1)
      assert.match(protectedSource.stderr, /source is never overwritten/)
    }
    assert.equal(readFileSync(input, 'utf8'), '# Heading\n')
    writeFileSync(input, '| Unsupported | table |\n| --- | --- |\n| A | B |')
    const before = readFileSync(output, 'utf8')
    const invalid = run(['to-bike', input, '-o', output, '--force', '--strict'])
    assert.equal(invalid.status, 1)
    assert.equal(readFileSync(output, 'utf8'), before)
  } finally {
    rmSync(folder, { recursive: true })
  }
})

test('CLI reports invalid arguments and offers help', () => {
  assert.equal(run(['--help']).status, 0)
  assert.equal(run(['unknown', '-']).status, 1)
  assert.equal(run(['to-md', '-', '--unknown']).status, 1)
})

test('CLI --structured converts in both directions and leaves the default mode alone', () => {
  const markdown = '# Heading\n\tText\n\t- [x] Done\n'
  const native = run(['to-bike', '--structured', '-'], markdown)
  assert.equal(native.status, 0, native.stderr)
  assert.match(native.stdout, /data-status="done"/)
  const structured = run(['to-md', '--structured', '-'], native.stdout)
  assert.equal(structured.status, 0, structured.stderr)
  assert.equal(structured.stdout, markdown)
  const ordinary = run(['to-md', '-'], native.stdout)
  assert.equal(ordinary.status, 0, ordinary.stderr)
  assert.equal(ordinary.stdout, '# Heading\n\nText\n\n- [x] Done\n')
})
