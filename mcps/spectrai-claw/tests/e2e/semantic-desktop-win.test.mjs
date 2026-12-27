/**
 * Real-window E2E test over MCP stdio for `desktop_snapshot`, `desktop_act`, `desktop_batch`.
 * Runs on interactive Windows desktop without moving physical cursor.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const here = dirname(fileURLToPath(import.meta.url))
const skip = process.platform !== 'win32' && 'Windows only'
const marker = join(mkdtempSync(join(tmpdir(), 'claw-semantic-')), 'marker.txt')

let client
let fixture
let targetHwnd = 0
let frontHwnd = 0
let fixturePid = 0
let originalForeground = 0

const ps = (script) =>
  spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).stdout.trim()

const CURSOR_PS = `Add-Type 'using System;using System.Runtime.InteropServices;public class CursorCheck{[StructLayout(LayoutKind.Sequential)]public struct PT{public int X;public int Y;}[DllImport("user32.dll")]public static extern bool GetCursorPos(out PT p);[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);}';`

function getCursorPos() {
  const out = ps(`${CURSOR_PS}$p = New-Object CursorCheck+PT;[void][CursorCheck]::GetCursorPos([ref]$p);"$($p.X),$($p.Y)"`)
  const [x, y] = out.split(',').map(Number)
  return { x, y }
}

async function callSemantic(sessionId, name, args = {}) {
  const r = await client.callTool({ name, arguments: args, _meta: { 'spectrai/sessionId': sessionId } })
  const images = r.content.filter(c => c.type === 'image')
  assert.equal(images.length, 0, `${name} must never return image blocks`)
  const text = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
  return { isError: r.isError === true, data: JSON.parse(text), rawText: text }
}

function readMarkers() {
  if (!existsSync(marker)) return []
  return readFileSync(marker, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
}

before(async () => {
  if (skip) return
  originalForeground = Number(ps(`${CURSOR_PS}[CursorCheck]::GetForegroundWindow().ToInt64()`))
  fixture = spawn(
    'powershell',
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'semantic-desktop-fixture.ps1'), '-Marker', marker],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const ready = await new Promise((res, rej) => {
    let buf = ''
    fixture.stdout.on('data', d => {
      buf += d
      const m = buf.match(/READY\|(\d+)\|(\d+)\|(\d+)/)
      if (m) res(m)
    })
    fixture.on('exit', c => rej(new Error(`fixture exited ${c}`)))
    setTimeout(() => rej(new Error('fixture timeout')), 20000)
  })
  ;[targetHwnd, frontHwnd, fixturePid] = ready.slice(1).map(Number)

  client = new Client({ name: 'semantic-desktop-e2e', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(here, '..', '..', 'dist', 'index.js')] }))
})

after(async () => {
  if (skip) return
  await client?.close().catch(() => {})
  try { fixture?.kill() } catch {}
  if (originalForeground) {
    ps(`${CURSOR_PS}[CursorCheck]::SetForegroundWindow([IntPtr]::new(${originalForeground}))|Out-Null`)
  }
})

test('MCP exposes desktop_snapshot, desktop_act, desktop_batch', { skip }, async () => {
  const list = await client.listTools()
  const names = new Set(list.tools.map(t => t.name))
  assert.ok(names.has('desktop_snapshot'))
  assert.ok(names.has('desktop_act'))
  assert.ok(names.has('desktop_batch'))
})

test('occluded target window: screenshot-free snapshot + batch setValue/toggle/select/click + clear + password redaction + cursor untouched', { skip }, async () => {
  const cursorBefore = getCursorPos()

  const snap = await callSemantic('sess-A', 'desktop_snapshot', { windowId: targetHwnd })
  assert.equal(snap.isError, false, snap.rawText)
  assert.equal(snap.data.ok, true)
  assert.equal(snap.data.platform, 'windows')
  assert.ok(!snap.rawText.includes('super-secret-123'), 'password value must never leak in snapshot')

  const elements = snap.data.elements
  const nameEl = elements.find(e => e.automationId === 'NameInput')
  const pwEl = elements.find(e => e.automationId === 'SecretInput')
  const chkEl = elements.find(e => e.automationId === 'RememberCheck')
  const betaEl = elements.find(e => e.role === 'RadioButton' && e.name === 'Beta')
  const applyEl = elements.find(e => e.automationId === 'ApplyButton')

  assert.ok(nameEl && pwEl && chkEl && betaEl && applyEl, `missing expected elements in ${snap.rawText}`)
  assert.equal(pwEl.isPassword, true)
  assert.equal(pwEl.value, '[REDACTED]')

  // Cross-session isolation check before mutating
  const cross = await callSemantic('sess-B', 'desktop_act', { ref: applyEl.ref, action: 'click' })
  assert.equal(cross.isError, true)
  assert.equal(cross.data.code, 'STALE_REF')

  // Execute multi-step form fill + toggle + select + click in ONE batch call while occluded
  const batch = await callSemantic('sess-A', 'desktop_batch', {
    steps: [
      { ref: nameEl.ref, action: 'setValue', value: '测试名称-OK' },
      { ref: pwEl.ref, action: 'setValue', value: 'new-pw-999' },
      { ref: chkEl.ref, action: 'toggle' },
      { ref: betaEl.ref, action: 'select' },
      { ref: applyEl.ref, action: 'click' },
    ],
  })
  assert.equal(batch.isError, false, batch.rawText)
  assert.equal(batch.data.ok, true)
  assert.equal(batch.data.completedCount, 5)
  assert.ok(batch.data.results.every(r => r.requiresForeground === false && !String(r.method || '').startsWith('hid')), batch.rawText)
  assert.ok(!batch.rawText.includes('new-pw-999'), 'password write must never echo plaintext in batch result')
  assert.equal(batch.data.results[1].verification.status, 'unobserved_password')
  assert.equal(batch.data.results[4].verification.status, 'dispatched')

  // Wait briefly for WinForms click handler to flush marker
  for (let i = 0; i < 20 && readMarkers().length === 0; i++) {
    await new Promise(r => setTimeout(r, 100))
  }
  const lines = readMarkers()
  assert.equal(lines.length, 1)
  assert.equal(lines[0], 'CLICKED|name=测试名称-OK|pwLen=10|chk=True|sel=Beta')

  // Verify clear action sets empty string and strictly verifies
  const cleared = await callSemantic('sess-A', 'desktop_act', { ref: nameEl.ref, action: 'clear' })
  assert.equal(cleared.isError, false, cleared.rawText)
  assert.equal(cleared.data.verification.status, 'verified')
  assert.equal(cleared.data.verification.actualValue, '')

  // Regression: repeated toggles on the same snapshot ref must all verify.
  // Comparing against stale snapshot.beforeToggle failed every second toggle.
  for (let i = 0; i < 3; i++) {
    const toggled = await callSemantic('sess-A', 'desktop_act', { ref: chkEl.ref, action: 'toggle' })
    assert.equal(toggled.isError, false, `toggle #${i + 1}: ${toggled.rawText}`)
    assert.equal(toggled.data.verification.status, 'verified', `toggle #${i + 1}`)
  }

  // Physical mouse cursor must never be moved into the target window by semantic actions
  const cursorAfter = getCursorPos()
  const cursorMoved = cursorAfter.x !== cursorBefore.x || cursorAfter.y !== cursorBefore.y
  const movedIntoTarget = cursorAfter.x >= 80 && cursorAfter.x <= 860 && cursorAfter.y >= 80 && cursorAfter.y <= 700
  if (cursorMoved) {
    assert.equal(movedIntoTarget, false, `cursor jumped into target window: ${JSON.stringify({ cursorBefore, cursorAfter })}`)
  }

  // Verify path-drift / closed-window fail closed with WINDOW_GONE
  fixture.kill()
  await new Promise(r => setTimeout(r, 400))
  const afterClose = await callSemantic('sess-A', 'desktop_act', { ref: applyEl.ref, action: 'click' })
  assert.equal(afterClose.isError, true)
  assert.equal(afterClose.data.code, 'WINDOW_GONE')
})

test('strictRef rejects focus without allowForegroundFocus and returns STALE_REF when target control is removed', { skip }, async () => {
  // Re-spawn a tiny single-button form whose button disappears on click, then verify strictRef fails with STALE_REF
  const tmpMarker = join(mkdtempSync(join(tmpdir(), 'claw-stale-')), 'm.txt')
  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$f = New-Object System.Windows.Forms.Form
$f.Text = 'ClawStaleCheck'; $f.ShowInTaskbar = $false; $f.StartPosition = 'Manual'; $f.Location = New-Object System.Drawing.Point(900, 80); $f.Size = New-Object System.Drawing.Size(260, 140)
$b = New-Object System.Windows.Forms.Button; $b.Name = 'VanishBtn'; $b.AccessibleName = 'VanishBtn'; $b.Text = 'VanishBtn'; $b.Location = New-Object System.Drawing.Point(20, 20)
$b.Add_Click({
  $f.Controls.Remove($b); $b.Dispose()
  # Replace at the same child position with a NEW Button carrying the exact same Name & AutomationId
  $b2 = New-Object System.Windows.Forms.Button; $b2.Name = 'VanishBtn'; $b2.AccessibleName = 'VanishBtn'; $b2.Text = 'VanishBtn'; $b2.Location = New-Object System.Drawing.Point(20, 20)
  $b2.Add_Click({ [System.IO.File]::WriteAllText('${tmpMarker.replace(/\\/g, '\\\\')}', 'REPLACED_CLICKED') })
  $f.Controls.Add($b2)
})
$f.Controls.Add($b)
$f.Add_Shown({ [Console]::Out.WriteLine("READY|$($f.Handle.ToInt64())|$PID"); [Console]::Out.Flush() })
[void][System.Windows.Forms.Application]::Run($f)
`
  const staleFix = spawn('powershell', ['-NoProfile', '-STA', '-Command', psScript], { stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    const ready = await new Promise((res, rej) => {
      let buf = ''
      staleFix.stdout.on('data', d => { buf += d; const m = buf.match(/READY\|(\d+)\|(\d+)/); if (m) res(m) })
      setTimeout(() => rej(new Error('stale fixture timeout')), 15000)
    })
    const staleHwnd = Number(ready[1])
    await new Promise(r => setTimeout(r, 500))

    const snap = await callSemantic('sess-stale', 'desktop_snapshot', { windowId: staleHwnd })
    assert.equal(snap.isError, false, snap.rawText)
    const btn = snap.data.elements.find(e => e.automationId === 'VanishBtn')
    assert.ok(btn, snap.rawText)

    const focusBlocked = await callSemantic('sess-stale', 'desktop_act', { ref: btn.ref, action: 'focus' })
    assert.equal(focusBlocked.isError, true)
    assert.equal(focusBlocked.data.code, 'BACKGROUND_UNSUPPORTED')

    const clicked = await callSemantic('sess-stale', 'desktop_act', { ref: btn.ref, action: 'click' })
    assert.equal(clicked.isError, false, clicked.rawText)
    await new Promise(r => setTimeout(r, 200))

    const staleCall = await callSemantic('sess-stale', 'desktop_act', { ref: btn.ref, action: 'click' })
    assert.equal(staleCall.isError, true)
    assert.equal(staleCall.data.code, 'STALE_REF')
    assert.equal(existsSync(tmpMarker), false, 'stale ref must never click a newly replaced control with identical Name/AutomationId')
  } finally {
    try { staleFix.kill() } catch {}
  }
})
