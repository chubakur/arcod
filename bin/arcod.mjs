#!/usr/bin/env node
import { existsSync } from 'node:fs'

// Inside the repo we run the TypeScript sources directly (type stripping, Node 24+),
// so a stale dist can never shadow them. The published tarball ships only dist/.
const src = new URL('../src/cli.ts', import.meta.url)
const entry = existsSync(src) ? src : new URL('../dist/cli.js', import.meta.url)
const { main } = await import(entry.href)
main(process.argv.slice(2))
