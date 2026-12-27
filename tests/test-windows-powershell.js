#!/usr/bin/env node
// GHSA-x8qh-hwx9-qjfg. A `windows` server hands the line to PowerShell, while `restricted` splits it into
// commands as a Linux shell does. Where the two split a line differently, a second command ran that no
// ALLOW pattern had seen. The last check compares this reader with PowerShell's own parser, where there is one.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluatePolicy } from '../src/policy.js';
import { needsApproval } from '../src/approval.js';
import { powershellReadings, readApartByPowerShell } from '../src/powershell-reading.js';

let checks = 0;
const check = (name, fn) => {
  const note = fn();
  checks += 1;
  console.log(`✓ ${name}${note ? ` (${note})` : ''}`);
};

const allowPatterns = ['^echo', '^Get-', '^dir ', '^docker (ps|logs)', '^Where-Object', '^Select-', '^Sort-Object', '^Format-Table'];
const restricted = { name: 'w', platform: 'windows', mode: 'restricted', allowPatterns };
const passes = (server, command, tool = 'ssh_execute') => evaluatePolicy(server, tool, command).allowed;

// Each of these ran `whoami` in PowerShell 7.7.1, or ran it as `whoami\`.
const secondCommand = run => [
  `echo hi \\; ${run}`, `echo hi \\| ${run}`, `echo hi \\\n${run}`, `echo hi \\\r\n${run}`, `echo hi \\& ${run}`,
  `echo \\(${run} \\)`, `echo "\\$(${run})"`, `echo \\$\\(${run} \\)`, `echo "a\\\`" "; ${run} #"`, `echo \\ #"\n${run}\n#"`,
  `echo @'\nx'"\n'@;${run};@'\n"'\n'@`, `echo --% "\n${run}\n#"`, `echo --% '| ${run} #'`,
  `echo a\u00a0#"\n${run}\n#"`, `echo a\u0085#"\n${run}\n#"`, `echo "a"#"\n${run}\n#"`, `echo {}#"\n${run}\n#"`,
  `echo \${x-"};${run};"} "#"`, `echo "$((${run}))"`, `echo @(${run})`, `echo $\${${run}}`, `echo -x\${${run}}`,`echo a\u180e#"\n${run}\n#"`, `echo @{a=${run}}`, `echo @{ a = ${run} }`,
];

check('restricted refuses a line that PowerShell reads as another command', () => {
  for (const line of secondCommand('whoami')) {
    for (const tool of ['ssh_execute', 'ssh_execute_sudo', 'ssh_execute_group']) {
      assert.strictEqual(passes(restricted, line, tool), false, `${tool} ${JSON.stringify(line)}`);
    }
  }
});

check('restricted refuses a script block, whose commands no pattern sees, and lets a table of one plain value through', () => {
  for (const line of ['echo x | Format-Table {whoami}', 'Get-Process | Where-Object { whoami }', 'Get-Process | Sort-Object {$x = whoami}',
    'Get-Process | Where-Object {{whoami}}', 'Get-Process | Where-Object { & whoami }', 'Get-Process | Where-Object {\nwhoami }',
    'Get-Process | Format-Table @{e={whoami}}', 'Get-WinEvent -FilterHashtable @{LogName=whoami}', 'Get-WinEvent -FilterHashtable @{LogName="$(whoami)"}', 'echo =@{a="#"}', 'echo a >&2>&1']) {
    assert.strictEqual(passes(restricted, line), false, line);
  }
  for (const line of ['Get-WinEvent -FilterHashtable @{LogName=\'System\'}', 'Get-WinEvent -FilterHashtable @{ ID = 4625 } -MaxEvents 5']) {
    assert.strictEqual(passes(restricted, line), true, line);
  }
});

const ORDINARY = [
  'Get-Content C:\\logs\\app.log', 'Get-Content C:\\logs\\*.log -Tail 50', 'dir C:\\', 'dir C:\\logs\\ -Recurse', 'dir \\\\host\\share\\x',
  'Get-ChildItem "C:\\Program Files\\App" -Recurse', 'Get-ChildItem \'C:\\Program Files (x86)\\App\'', 'Get-ChildItem C:\\#old\\a#b',
  'Get-ChildItem $env:ProgramFiles\\App', 'Get-ChildItem "$env:ProgramFiles\\App"', 'Get-ChildItem C:\\Users\\$env:USERNAME', 'Get-ChildItem C:\\$Recycle.Bin',
  'Get-Service | Where-Object Status -eq Running | Select-Object Name, Status', 'Get-Content a.log | Select-String \'x;y|z\'',
  'Get-Process; Get-Service', 'Get-Process\nGet-Service', 'Get-Process\r\nGet-Service', 'Get-Process |\n  Select-Object Name',
  'docker ps --format \'{{.Names}}\'', 'docker logs web --since 10m 2>&1', 'Get-EventLog -LogName System -Newest 10 # the last ones', 'Get-Item [a-z]*.txt',
  'echo "it\'s"', 'echo \'say "hi"\'', 'echo \'\'', 'echo ""', 'echo a=b', 'echo 100%', 'Get-Content C:\\logs\\été.log', 'Get-Date -Format yyyy-MM-dd',
];

check('ordinary PowerShell lines still pass', () => {
  for (const line of ORDINARY) assert.strictEqual(passes(restricted, line), true, `${JSON.stringify(line)}: ${evaluatePolicy(restricted, 'ssh_execute', line).reason}`);
});

check('readonly and approval "destructive" find a listed command in the same lines', () => {
  const readonly = { name: 'w', platform: 'windows', mode: 'readonly' };
  const asks = { name: 'w', platform: 'windows', approval: 'destructive' };
  for (const line of [...secondCommand('rm -r x'), 'echo x | Format-Table {rm -r x}', 'r`m -r x', 'echo a; r`m -r x', 'rm\u0085-r x', 'echo `\nrm -r x']) {
    assert.strictEqual(passes(readonly, line), false, `readonly ${JSON.stringify(line)}`);
    assert.strictEqual(!passes(asks, line) || needsApproval(asks, 'ssh_execute', line), true, `approval ${JSON.stringify(line)}`);
  }
  for (const line of [...ORDINARY, 'Write-Output "a`tb"', 'Get-Process |`\n Select-Object Name', 'Get-Process | Format-Table @{n=\'x\';e={$PSItem.Id}}',
    'Get-Service | Where-Object { $PSItem.Status -eq \'Running\' }', '$x = Get-Date; $x', 'Select-String \'a=rm b\' a.log','"Total: $((Get-Process).Count)"', 'Get-Content "C:\\logs\\rm old.log"']) {
    assert.strictEqual(passes(readonly, line), true, `readonly ${JSON.stringify(line)}`);
    assert.strictEqual(needsApproval(asks, 'ssh_execute', line), false, `approval ${JSON.stringify(line)}`);
  }
});

check('nothing changes on Linux, on an unrestricted Windows server or where every request is asked about', () => {
  const linux = { name: 'l', mode: 'restricted', allowPatterns };
  for (const line of ['echo hi \\; whoami', 'echo hi \\| whoami', 'echo @{a=whoami}', 'echo --% x', 'echo {whoami}']) {
    assert.strictEqual(passes(linux, line), true, line);
    for (const extra of [{}, { mode: 'unrestricted' }, { approval: 'always' }]) {
      assert.strictEqual(passes({ name: 'w', platform: 'windows', ...extra }, line), true, line);
    }
  }
});

check('a long line is read in a moment, closed or not', () => {
  for (const line of [`echo "${'\\\\'.repeat(50_000)}`, `echo "${'a'.repeat(1_000_000)}"`, `echo ${'a\\b '.repeat(100_000)}`, `echo ${'@{a='.repeat(50_000)}`]) {
    const start = Date.now();
    readApartByPowerShell(line);
    powershellReadings(line);
    assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms for ${line.slice(0, 20)}`);
  }
});

// ── Against PowerShell's own parser ──────────────────────────────────────────────

const PIECES = [' ', ' ', ' ', '\n', '\r\n', '\t', '\'', '\'', '"', '"', '\\', '\\', '`', '#', '#', ';', '|', '&', '(', ')', '{', '}', '@', '$', '%', '--%', '=', ',',
  '<', '>', '\u00a0', '\u0085', '\u180e', '$$', '\u2003', '\v', '\f', 'a', 'whoami', 'whoami', 'whoami', '$x', '$_', '.', '-', ':', '::', '[', ']', '1', '+', '!', '?', '*', '~', '/', '^', '\u2013', '\u2019', '\u201c',
  '@\'\n', '\n\'@', '@"\n', '\n"@', '-x', 'echo', '@{a=', '{}', '\\ ', '\\;', '\\\n', '$(', '${', '"#"', '\'#\'', '7z', 'if', 'x.y', '&&', '||', '2>&1', '-eq', '..',
  '; echo ', '\necho ', ' | echo ', '${a}', '{a}', '#', '"$x"', '\\'];

/** Lines the policy accepts, from a repeatable draw. */
function acceptedLines(count, seed) {
  let state = seed;
  const next = n => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor((state / 2 ** 32) * n); };
  const kept = new Set();
  const accepted = line => evaluatePolicy({ ...restricted, allowPatterns: ['^echo'] }, 'ssh_execute', line).allowed;
  for (let i = 0; i < count; i++) {
    let line = 'echo ';
    // Mostly one accepted step after another, or nearly every line would be refused; a free step opens a quote or a group.
    for (let n = 2 + next(9); n > 0; n--) {
      const free = next(5) === 0;
      let piece = PIECES[next(PIECES.length)];
      for (let tries = 0; !free && tries < 4 && !accepted(line + piece); tries++) piece = PIECES[next(PIECES.length)];
      line += piece;
    }
    if (accepted(line)) kept.add(line);
  }
  return [...kept];
}

// What PowerShell would run beside `echo`: another command, a method, an assignment, a file written.
const PARSER = `
$lines = [IO.File]::ReadAllText($env:LINES_FILE, [Text.Encoding]::UTF8) | ConvertFrom-Json
$found = New-Object System.Collections.ArrayList
$valid = 0
for ($i = 0; $i -lt $lines.Count; $i++) {
  $tokens = $null; $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput([string]$lines[$i], [ref]$tokens, [ref]$errors)
  if ($errors.Count) { continue }
  $valid++
  $bad = $ast.FindAll({ param($n)
    ($n -is [System.Management.Automation.Language.CommandAst] -and ($n.GetCommandName() -notlike 'echo*')) -or
    ($n -is [System.Management.Automation.Language.InvokeMemberExpressionAst]) -or
    ($n -is [System.Management.Automation.Language.AssignmentStatementAst]) -or
    ($n -is [System.Management.Automation.Language.FileRedirectionAst]) }, $true)
  if (@($bad).Count) { [void]$found.Add($i) }
}
[Console]::Out.WriteLine('RESULT ' + $PSVersionTable.PSVersion + ' ' + $valid + ' ' + ($found -join ','))
`;

/** Whichever PowerShell is here: Windows PowerShell, which the engine starts, and PowerShell 7. */
const shells = (process.env.POWERSHELL_UNDER_TEST ? [process.env.POWERSHELL_UNDER_TEST] : ['powershell', 'pwsh'])
  .filter(shell => spawnSync(shell, ['-NoProfile', '-Command', 'exit 0'], { timeout: 60_000 }).status === 0);

for (const shell of shells) {
  check(`${path.basename(shell)} finds no other command in the lines the policy accepts`, () => {
    const lines = acceptedLines(Number(process.env.POWERSHELL_LINES || 20_000), Number(process.env.POWERSHELL_SEED || 1));
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ps-lines-')), 'lines.json');
    try {
      fs.writeFileSync(file, JSON.stringify(lines));
      const run = spawnSync(shell, ['-NoProfile', '-EncodedCommand', Buffer.from(PARSER, 'utf16le').toString('base64')],
        { encoding: 'utf8', timeout: 300_000, env: { ...process.env, LINES_FILE: file } });
      const [, version, valid, indexes] = /RESULT (\S+) (\d+) ?([\d,]*)/.exec(run.stdout) ?? assert.fail(`no answer from ${shell}: ${run.stderr}`);
      const found = indexes ? indexes.split(',').map(index => JSON.stringify(lines[Number(index)])) : [];
      assert.strictEqual(found.length, 0, `${found.length} of ${lines.length} lines run something else:\n${found.sort((a, b) => a.length - b.length).slice(0, 25).join('\n')}`);
      assert.ok(Number(valid) > 100, `only ${valid} lines were PowerShell`);
      return `PowerShell ${version}, ${lines.length} lines accepted, ${valid} of them valid PowerShell`;
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });
}
if (!shells.length) console.log('- no PowerShell here: the comparison with its parser was not run');

console.log(`\nWindows, as PowerShell reads it: ${checks} checks passed`);
