/**
 * dsh-vscode — host half.
 *
 * Registers the `open_in_vscode` tool: open a file, a folder, or a diff view
 * in the local Visual Studio Code. Code.exe is spawned directly by the host
 * process, so the sandboxed shell cannot block it (running `code …` through
 * the pwsh tool hits the workspace-executable boundary).
 */
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const name = 'dsh-vscode'

export const inject = ['tools']

/** Loader-validated config schema (schemastery, bundled at build time). */
export const Config = Schema.object({
  /** Override the Code executable: Code.exe, or a bin\code.cmd path (its Code.exe is derived). Empty = auto-detect. */
  codeExe: Schema.string().default(''),
})

interface ResolvedConfig {
  codeExe: string
}

interface OpenArgs {
  path: string
  line?: number
  column?: number
  diffPath?: string
  wait?: boolean
}

const DETECT_CANDIDATES = [
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft VS Code', 'Code.exe'),
  join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft VS Code', 'Code.exe'),
]

/** Resolve the executable to run: Code.exe directly, or `code.cmd` (via cmd.exe) as fallback. */
function resolveCodeExe(configured: string): string {
  if (configured.trim() !== '') {
    if (/code\.cmd$/i.test(configured)) return join(dirname(dirname(configured)), 'Code.exe')
    return configured
  }
  for (const candidate of DETECT_CANDIDATES) {
    if (candidate.trim() !== '' && existsSync(candidate)) return candidate
  }
  return 'code.cmd'
}

/** Quote one argument for a cmd.exe /c command line. */
function quoteCmd(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`
}

/** Launch the resolved executable; wait = block until the window closes. */
function launch(exe: string, argv: readonly string[], wait: boolean): void {
  const isCmd = /\.(cmd|bat)$/i.test(exe)
  if (isCmd) {
    const line = [exe, ...argv].map(quoteCmd).join(' ')
    if (wait) {
      spawnSync('cmd.exe', ['/d', '/s', '/c', line], { stdio: 'ignore', windowsHide: true })
    } else {
      const child = spawn('cmd.exe', ['/d', '/s', '/c', line], { stdio: 'ignore', detached: true, windowsHide: true })
      child.unref()
    }
    return
  }
  if (wait) {
    spawnSync(exe, [...argv], { stdio: 'ignore', windowsHide: true })
  } else {
    const child = spawn(exe, [...argv], { stdio: 'ignore', detached: true, windowsHide: true })
    child.unref()
  }
}

function buildArgs(args: OpenArgs, workspaceRoot: string | undefined): { argv: string[]; label: string } {
  const base = workspaceRoot ?? process.cwd()
  const target = isAbsolute(args.path) ? args.path : resolve(base, args.path)
  const argv: string[] = []
  let label: string
  if (typeof args.diffPath === 'string' && args.diffPath.trim() !== '') {
    const other = isAbsolute(args.diffPath) ? args.diffPath : resolve(base, args.diffPath)
    argv.push('--diff', target, other)
    label = `对比 ${target} 与 ${other}`
  } else if (typeof args.line === 'number') {
    const column = typeof args.column === 'number' ? `:${args.column}` : ''
    argv.push('--goto', `${target}:${args.line}${column}`)
    label = `打开 ${target}:${args.line}`
  } else {
    argv.push(target)
    label = `打开 ${target}`
  }
  if (args.wait === true) argv.push('--wait')
  return { argv, label }
}

async function executeOpen(rawArgs: unknown, exec: ToolRunContext, codeExe: string): Promise<string> {
  const args = rawArgs as OpenArgs
  if (typeof args.path !== 'string' || args.path.trim() === '') {
    throw new Error('open_in_vscode: path 参数必填')
  }
  const workspaceRoot = exec.agent?.session.header.cwd
  const { argv, label } = buildArgs(args, workspaceRoot)
  const exe = resolveCodeExe(codeExe)
  if (!/\.(cmd|bat)$/i.test(exe) && !existsSync(exe)) {
    throw new Error(`open_in_vscode: 找不到 VS Code 可执行文件（${exe}）。请在 cordis.patch.yml 的 config.codeExe 里指定路径。`)
  }
  launch(exe, argv, args.wait === true)
  return `已在 VS Code 中${label}${args.wait === true ? '（等待窗口关闭）' : ''}。`
}

const openInVscodeBase: Omit<ToolDefinition, 'execute'> = {
  name: 'open_in_vscode',
  description: '在本地 Visual Studio Code 中打开文件、文件夹，或对比两个文件（diff）。需要用户查看/编辑界面时使用。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '要打开的文件或文件夹路径；相对路径基于当前会话工作区' },
      line: { type: 'number', description: '可选：跳转到第几行（从 1 开始）' },
      column: { type: 'number', description: '可选：跳转到第几列（从 1 开始，配合 line 使用）' },
      diffPath: { type: 'string', description: '可选：第二个文件路径，打开 diff 对比视图' },
      wait: { type: 'boolean', description: '可选：等待 VS Code 窗口关闭后再返回（默认 false，立即返回）' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'string' },
    render: (_args: unknown, value: unknown): ContentBlock[] => [{ type: 'text', text: String(value) }],
  },
}

// Arrow function on purpose: cordis 4 treats a prototype-bearing function
// declaration as a class constructor.
export const apply = (ctx: Context, config?: Partial<ResolvedConfig>) => {
  const resolved = Config(config ?? {}) as ResolvedConfig
  const tool: ToolDefinition = {
    ...openInVscodeBase,
    execute: (rawArgs, exec) => executeOpen(rawArgs, exec, resolved.codeExe),
  }
  ctx.effect(() => ctx.tools.register(tool), 'dsh-vscode: tool registration')
}
