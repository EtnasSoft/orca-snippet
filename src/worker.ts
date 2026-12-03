// The worker does what a sandboxed panel cannot: type into a terminal and write the clipboard.
import type { OrcaWorkerApi } from 'orca/worker'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { activeTerminalFromLayout } from './terminal-layout'

type ClipboardCommand = { cmd: string; args: string[]; env?: Record<string, string> }

/** How long one clipboard command may take before we kill it and try the next. */
const CLIPBOARD_TIMEOUT_MS = 5000

/** The OS clipboard commands for this platform, in order of preference, reading text from stdin. */
function clipboardCommands(): ClipboardCommand[] {
  if (process.platform === 'win32') {
    return [
      {
        cmd: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())'
        ]
      }
    ]
  }
  if (process.platform === 'darwin') {
    // pbcopy decodes stdin by the locale; apps opened from Finder have none, so non-ASCII
    // text (e.g. Chinese) would land on the clipboard as MacRoman mojibake.
    return [{ cmd: 'pbcopy', args: [], env: { LC_ALL: 'en_US.UTF-8' } }]
  }
  return [
    { cmd: 'wl-copy', args: [] },
    { cmd: 'xclip', args: ['-selection', 'clipboard'] },
    { cmd: 'xsel', args: ['--clipboard', '--input'] }
  ]
}

export function pipeTo(
  { cmd, args, env }: ClipboardCommand,
  text: string,
  timeoutMs = CLIPBOARD_TIMEOUT_MS
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env
    })
    const timer = setTimeout(() => {
      child.kill()
      finish(false)
    }, timeoutMs)
    child.on('error', () => finish(false))
    child.on('close', (code) => finish(code === 0))
    // A missing or early-exiting command makes this write fail (EPIPE); without a listener
    // that error would crash the worker instead of falling through to the next command.
    child.stdin.on('error', () => finish(false))
    child.stdin.end(text, 'utf8')
  })
}

export async function copyToClipboard(text: string): Promise<boolean> {
  for (const command of clipboardCommands()) {
    if (await pipeTo(command, text)) return true
  }
  return false
}

function orcaCli(): string {
  if (process.platform !== 'win32') return 'orca'
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resources) {
    const cli = join(resources, 'bin', 'orca.exe')
    if (existsSync(cli)) return cli
  }
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) {
    const cli = join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (existsSync(cli)) return cli
  }
  return 'orca.exe'
}

/** The plugin host API lists workspace terminals without reporting tab or pane focus. */
function readActiveTerminal(workspaceId = 'active'): Promise<string | null> {
  const args = ['terminal', 'list', '--worktree', workspaceId, '--include-visual-layouts', '--limit', '50', '--json']
  const env = { ...process.env }
  delete env.ORCA_ENVIRONMENT
  delete env.ORCA_PAIRING_CODE
  return new Promise((resolve) => {
    const options = { env, windowsHide: true, timeout: 3500, maxBuffer: 8 * 1024 * 1024 }
    execFile(orcaCli(), args, options, (error, stdout) => {
      if (error) return resolve(null)
      try {
        resolve(activeTerminalFromLayout(JSON.parse(stdout)))
      } catch {
        resolve(null)
      }
    })
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('snippet.send', async ({ terminalId, text, enter }) => {
    if (terminalId !== null) {
      return orca.host.call('terminal.sendText', { terminalId, text, enter })
    }
    const workspace = await orca.host.call('workspace.readContext', {})
    const terminals = workspace?.terminals ?? []
    if (terminals.length === 1) {
      return orca.host.call('terminal.sendText', { terminalId: terminals[0].id, text, enter })
    }
    if (terminals.length > 1) {
      const activeId = await readActiveTerminal(workspace?.workspaceId)
      if (activeId && terminals.some(({ id }) => id === activeId)) {
        return orca.host.call('terminal.sendText', { terminalId: activeId, text, enter })
      }
    }
    return { accepted: false, reason: 'active-terminal-unavailable' }
  })

  orca.panels.handle('snippet.copy', async ({ text }) => {
    const copied = await copyToClipboard(text)
    if (!copied) orca.log('snippets: no clipboard command worked on this system')
    return { copied }
  })
}
