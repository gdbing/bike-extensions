import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'configs/tsconfig.bike-markdown.json'], {
  cwd: root, stdio: 'inherit'
})
copyFileSync(new URL('../tools/bike-markdown/package.json', import.meta.url), new URL('../out/bike-markdown/package.json', import.meta.url))
