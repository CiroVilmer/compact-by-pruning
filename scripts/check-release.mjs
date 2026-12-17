#!/usr/bin/env node
// Checks that a release is consistent: the version in the plugin's manifest has its section in
// the changelog and, when a tag is given, the tag names that version.
//
//   node scripts/check-release.mjs                  the manifest's version is in the changelog
//   node scripts/check-release.mjs --tag v0.6.0     and the tag is that version
//   node scripts/check-release.mjs --notes          prints that version's section, for the release
//   node scripts/check-release.mjs --notes 0.5.0    the same for another version
// Exits 1 with one line saying what does not agree.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const fail = (why) => { console.error(`check-release: ${why}`); process.exit(1) }
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? undefined : process.argv[i + 1] ?? '' }

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8')).version
if (!/^\d+\.\d+\.\d+$/.test(manifest ?? '')) fail(`the manifest's version is "${manifest}", not three numbers`)

// The changelog, cut at its version headings: "## 0.6.0 — 2026-12-03".
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n')
const sections = new Map()
const heading = /^## (\d+\.\d+\.\d+) — (\d{4}-\d{2}-\d{2})$/gm
const marks = [...changelog.matchAll(/^## .*$/gm)]
for (const m of changelog.matchAll(heading)) {
  const next = marks.find((x) => x.index > m.index)
  sections.set(m[1], changelog.slice(m.index + m[0].length, next?.index ?? changelog.length).trim())
}

const wanted = arg('notes') || manifest
if (!sections.has(wanted)) fail(`CHANGELOG.md has no "## ${wanted} — <date>" section`)
if (!sections.get(wanted)) fail(`the section of ${wanted} in CHANGELOG.md is empty`)

const tag = arg('tag')
if (tag !== undefined && tag !== `v${manifest}`) fail(`the tag is "${tag}" and the manifest says ${manifest}: the tag should be v${manifest}`)

if (arg('notes') !== undefined) console.log(sections.get(wanted))
else console.log(`check-release: ${manifest} is in the changelog${tag === undefined ? '' : ` and ${tag} names it`}`)
