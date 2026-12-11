import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const routingSource = await readFile(new URL('../src/components/configuration/xray/XrayRouting.tsx', import.meta.url), 'utf8')
const settingsSource = await readFile(new URL('../src/components/modals/Settings.tsx', import.meta.url), 'utf8')
const stylesSource = await readFile(new URL('../src/globals.css', import.meta.url), 'utf8')

test('device routing uses a registered popper list and reports discovery failures', () => {
  assert.match(routingSource, /items=\{deviceSelectItems\}/)
  assert.match(routingSource, /<SelectContent position="popper" align="start" className="max-h-80">/)
  assert.match(routingSource, /devicesError \|\| 'Устройства не найдены'/)
})

test('route list drafts preserve separators while normalized values update', () => {
  assert.match(routingSource, /value=\{valuesDraft\}/)
  assert.match(routingSource, /setValuesDraft\(event\.target\.value\)/)
  assert.match(routingSource, /value=\{sourceDraft\}/)
  assert.match(routingSource, /value=\{inboundTagsDraft\}/)
  assert.doesNotMatch(routingSource, /value=\{route\.values\.join\('\n'\)\}/)
  assert.doesNotMatch(routingSource, /value=\{route\.source\.join\(', '\)\}/)
  assert.doesNotMatch(routingSource, /value=\{route\.inboundTags\.join\(', '\)\}/)
})

test('route numeric fields can be cleared while editing', () => {
  assert.match(routingSource, /value=\{priorityDraft\}/)
  assert.match(routingSource, /value=\{probeAttemptsDraft\}/)
})

test('current routes keep a large independently scrollable workspace', () => {
  assert.match(routingSource, /h-full min-h-0 overflow-y-auto p-3 sm:p-4/)
  assert.match(routingSource, /h-\[min\(68vh,720px\)\] min-h-\[480px\] shrink-0/)
  assert.match(routingSource, /min-h-0 flex-1 overflow-y-auto p-3/)
})

test('settings opens directly on section navigation without overview tiles', () => {
  assert.doesNotMatch(settingsSource, /SettingsOverview/)
  assert.doesNotMatch(stylesSource, /xkeen-settings-overview/)
})
