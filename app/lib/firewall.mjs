import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Lets people through Windows Firewall to the server that runs in this app. Adapted from an earlier app.
 *
 *  - Looking runs PowerShell as the current user and changes nothing.
 *  - Allowing runs one short PowerShell as administrator, so Windows asks for permission every time. CaelisLux itself
 *    never runs as administrator.
 *  - The one rule it makes allows incoming TCP connections on HOST_PORTS, only for the exact program that runs the
 *    server. Rules of others stay as they are, except that `unblock` switches off those that block this program.
 */

export const HOST_PORTS = Object.freeze({ first: 47480, last: 47489 });
const TITLE = 'CaelisLux server';
const DECLINED = 1223; // Windows' own number for "The operation was canceled by the user"

/** `code`: 'blocked' (a rule of someone else blocks the server), 'declined', 'timeout' or 'failed'. */
export class FirewallError extends Error {
  constructor(message, code = 'failed') { super(message); this.code = code; }
}

/** A text in PowerShell's single quotes. It also takes typographic quotes as the end of a text, so they are doubled too. */
const psLiteral = (value) => `'${String(value).replace(/['\u2018\u2019\u201A\u201B]/g, (quote) => quote + quote)}'`;
export const encodeCommand = (script) => Buffer.from(script, 'utf16le').toString('base64');

function runPowerShell(script, { timeout }) {
  const program = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve) => {
    execFile(program, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodeCommand(script)], { windowsHide: true, timeout, encoding: 'utf8' },
      (error, stdout) => resolve({ code: error ? (Number.isInteger(error.code) ? error.code : -1) : 0, stdout: String(stdout), timedOut: Boolean(error?.killed) }));
  });
}

const START = "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n";
/** Each program has a rule of its own: the installed app, and the Node of the browser version. */
const ruleName = (program) => `CaelisLux-Server-${createHash('sha256').update(program.toLowerCase()).digest('hex').slice(0, 12)}`;
const blockingRules = (program) => `@(Get-NetFirewallApplicationFilter -Program ${psLiteral(program)} -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue |
  Where-Object { [string]$_.Direction -eq 'Inbound' -and [string]$_.Action -eq 'Block' -and [string]$_.Enabled -eq 'True' } |
  Where-Object { @('TCP', 'Any') -contains [string]@($_ | Get-NetFirewallPortFilter)[0].Protocol })`;

export const lookScript = (program) => `${START}$own = @(Get-NetFirewallRule -Name ${psLiteral(ruleName(program))} -ErrorAction SilentlyContinue | Where-Object { [string]$_.Action -eq 'Allow' -and [string]$_.Enabled -eq 'True' })
$blocking = ${blockingRules(program)}
[Console]::Out.Write("own=$($own.Count) blocking=$($blocking.Count)")
`;

/** Runs as administrator. */
export const allowScript = (program, { unblock = false } = {}) => `${START}try {
  Get-NetFirewallRule -Name ${psLiteral(ruleName(program))} -ErrorAction SilentlyContinue | Remove-NetFirewallRule
${unblock ? `  ${blockingRules(program)} | Disable-NetFirewallRule\n` : ''}  New-NetFirewallRule -Name ${psLiteral(ruleName(program))} -DisplayName '${TITLE}' -Group 'CaelisLux' -Description 'Lets people reach the server that runs in CaelisLux on this PC.' -Direction Inbound -Action Allow -Protocol TCP -LocalPort '${HOST_PORTS.first}-${HOST_PORTS.last}' -Program ${psLiteral(program)} -Profile Any -Enabled True | Out-Null
  exit 0
} catch { exit 2 }
`;

/** Runs as the current user: asks Windows for permission and waits for the script above. */
export const askingScript = (script) => `${START}try {
  $process = Start-Process -FilePath "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', '${encodeCommand(script)}')
  exit $process.ExitCode
} catch { exit ${DECLINED} } # the question was declined, or can't be shown
`;

/** `run` is for the tests, so they never touch a real firewall. */
export function createFirewall({ platform = process.platform, program = process.execPath, run = runPowerShell } = {}) {
  return {
    /** False where this app doesn't know the firewall. Then there is nothing to allow. */
    supported: platform === 'win32',
    /** 'fine', 'missing' (there is no rule yet), 'blocked', or null when Windows doesn't tell. */
    async look() {
      const { code, stdout } = await run(lookScript(program), { timeout: 30_000 });
      const [, own, blocking] = /own=(\d+) blocking=(\d+)/.exec(stdout) ?? [];
      if (code !== 0 || !own) return null;
      return Number(blocking) ? 'blocked' : Number(own) ? 'fine' : 'missing';
    },
    /** Windows asks for permission here. */
    async allow({ unblock = false } = {}) {
      const { code, timedOut } = await run(askingScript(allowScript(program, { unblock })), { timeout: 180_000 });
      if (timedOut) throw new FirewallError('Windows didn’t get an answer to its question in time, so nothing was changed. Try again.', 'timeout');
      if (code === DECLINED) throw new FirewallError('Windows didn’t get your permission, so nothing was changed. Without it, only you can reach your server.', 'declined');
      if (code !== 0) throw new FirewallError('Windows Firewall didn’t accept the rule. If someone else looks after this PC, ask them.');
    },
  };
}
