import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveAuthState } from '../src/lib/auth-state.mjs'

test('authorization disabled opens the dashboard', () => {
  assert.equal(resolveAuthState({ enabled: false }), 'authenticated')
})

test('enabled authorization without a password starts setup', () => {
  assert.equal(resolveAuthState({ enabled: true, has_password: false }), 'setup')
})

test('configured authorization requests login', () => {
  assert.equal(resolveAuthState({ enabled: true, has_password: true }), 'login')
})

test('default password session must change password before dashboard', () => {
  assert.equal(resolveAuthState({ enabled: true, authenticated: true, has_password: true, must_change_password: true }), 'change')
})

test('authenticated changed password opens the dashboard', () => {
  assert.equal(resolveAuthState({ enabled: true, authenticated: true, has_password: true }), 'authenticated')
})
