import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'

const statusSource = await readFile(new URL('../src/components/status/StatusBar.tsx', import.meta.url), 'utf8')
const homeSource = await readFile(new URL('../src/components/dashboard/DashboardHome.tsx', import.meta.url), 'utf8')

test('VPN status and core share one dialog trigger; power controls stay separate', () => {
  const button = statusSource.match(/<Button\s+variant="outline"\s+className="xkeen-service-summary"[\s\S]+?<\/Button>/)?.[0]
  assert.ok(button)
  assert.match(button, /onClick=\{onOpenCoreManage\}/)
  assert.match(button, /aria-haspopup="dialog"/)
  assert.match(button, /\{statusLabel\}/)
  assert.match(button, /\{coreLabel\}/)
  assert.equal((statusSource.match(/onClick=\{onOpenCoreManage\}/g) ?? []).length, 1)
  assert.match(statusSource, /onClick=\{stopService\}/)
  assert.match(statusSource, /onClick=\{startService\}/)
})

test('overview polls independently, never overlaps a slow request, and stops when hidden or unmounted', async () => {
  // Execute the overview effect in isolation with deterministic requests, clock and document visibility.
  const calls = []
  const pending = new Map()
  const timers = new Map()
  const onVisibility = new Set()
  const snapshots = []
  let timerId = 0
  const document = {
    hidden: false,
    addEventListener(_type, listener) {
      onVisibility.add(listener)
    },
    removeEventListener(_type, listener) {
      onVisibility.delete(listener)
    },
  }
  const window = {
    setTimeout(run, ms) {
      timers.set(++timerId, { run, ms })
      return timerId
    },
    clearTimeout(id) {
      timers.delete(id)
    },
  }
  const apiCall = (_method, endpoint) => {
    calls.push(endpoint)
    assert.ok(!pending.has(endpoint), `overlap: ${endpoint}`)
    return new Promise((resolve, reject) => pending.set(endpoint, { resolve, reject }))
  }
  const constants = homeSource.match(/^const (?:SYSTEM|CONNECTIONS|SUBSCRIPTIONS)_REFRESH_MS = .+$/gm).join('\n')
  const effect = homeSource.slice(
    homeSource.indexOf('  useEffect(() => {'),
    homeSource.indexOf('  }, [currentCore])') + '  }, [currentCore])'.length
  )
  const { outputText } = ts.transpileModule(`${constants}\nlet homeStatsSnapshot = null; const emptyStats = {};\n${effect}`, {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  })
  let cleanup
  const run = new Function('useEffect', 'currentCore', 'apiCall', 'window', 'document', 'setStats', outputText)
  run(
    (effectCallback) => {
      cleanup = effectCallback()
    },
    'xray',
    apiCall,
    window,
    document,
    (s) => snapshots.push(s)
  )
  assert.deepEqual(calls, ['system', 'connections/overview', 'xray-subscriptions'])
  const finish = async (endpoint, data) => {
    const { resolve, reject } = pending.get(endpoint)
    pending.delete(endpoint)
    if (data instanceof Error) reject(data)
    else resolve(data)
    await Promise.resolve()
  }
  const tick = (ms) => {
    const pair = [...timers].find(([, timer]) => timer.ms === ms)
    assert.ok(pair, `missing timeout ${ms}`)
    timers.delete(pair[0])
    pair[1].run()
  }

  await finish('system', { success: true, cpuUsage: 8 })
  assert.equal(snapshots.at(-1).cpu, 8)
  for (const listener of onVisibility) listener()
  assert.equal(calls.length, 3)
  tick(5000)
  assert.deepEqual(calls.slice(3), ['system'])
  await finish('system', new Error('router busy'))
  assert.equal(snapshots.at(-1).cpu, 8)
  await finish('connections/overview', { success: true, devices: 4 })
  await finish('xray-subscriptions', { success: true, subscriptions: [{ enabled: true }] })
  assert.deepEqual(
    [...timers.values()].map(({ ms }) => ms),
    [5000, 15000, 60000]
  )
  document.hidden = true
  tick(15000)
  assert.equal(calls.length, 4)
  document.hidden = false
  for (const listener of onVisibility) listener()
  assert.deepEqual(calls.slice(4), ['connections/overview'])
  cleanup()
  await finish('connections/overview', { success: true, devices: 8 })
  assert.equal(snapshots.at(-1).devices, 4)
  assert.equal(onVisibility.size, 0)
  assert.equal(timers.size, 0)

  run(
    (effectCallback) => {
      cleanup = effectCallback()
    },
    'mihomo',
    apiCall,
    window,
    document,
    (s) => snapshots.push(s)
  )
  assert.deepEqual(calls.slice(5), ['system', 'connections/overview'])
  assert.equal(snapshots.at(-1).subscriptions, 0)
  cleanup()
})
