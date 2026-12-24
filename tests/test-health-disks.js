import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildComprehensiveHealthCheckCommand, parseComprehensiveHealthCheck, checkAlertThresholds, buildProcessListCommand, buildProcessInfoCommand, parseProcessList } from '../src/health-monitor.js';

const records = [
  { filesystem: 'ext4', mount: '/', size: '29G', used: '25G', avail: '4.4G', percent: 85 },
  { filesystem: 'overlay', mount: '/var/lib/docker/rootfs/overlayfs/abcdef', percent: 85 },
  { filesystem: 'tmpfs', mount: '/run', percent: 1 },
  { filesystem: 'devtmpfs', mount: '/dev', percent: 0 },
  { filesystem: 'squashfs', mount: '/snap/core/123', percent: 100 },
  { filesystem: 'vfat', mount: '/boot/efi', percent: 6 },
  { filesystem: 'xfs', mount: '/srv/customer-data', percent: 87 },
  { filesystem: 'nfs4', mount: '/mnt/backup', percent: 92 },
];
const newline = String.fromCharCode(10);
const parse = disks => parseComprehensiveHealthCheck('=== DISK ===' + newline + disks.map(d => JSON.stringify(d)).join(newline)).disks;
const disks = parse(records);
assert.deepEqual(disks.map(d => d.mount), ['/', '/boot/efi', '/srv/customer-data', '/mnt/backup']);
assert.equal(parse([{ filesystem: 'overlay', mount: '/', percent: 85 }]).length, 1, 'containerized hosts retain their root disk');
assert.equal(parse([{ mount: '/', percent: 85 }]).length, 1, 'older metric payloads remain readable');
const alerts = checkAlertThresholds({ disks }, { disk: 85 });
assert.deepEqual(alerts.map(a => a.mount), ['/', '/srv/customer-data', '/mnt/backup'], 'each real disk alerts once, including at the threshold');

// Exercise the generated Linux df formatter with deterministic output; awk is
// unavailable on a bare Windows runner, where parser checks above still run.
if (process.platform !== 'win32') {
  const command = buildComprehensiveHealthCheckCommand().split(newline).find(line => line.includes('df -PTh'));
  const formatter = command.slice(command.indexOf('awk '));
  const output = execFileSync('sh', ['-c', formatter], {
    input: ['Filesystem Type Size Used Avail Use% Mounted on', '/dev/vda1 ext4 29G 25G 4.4G 85% /', 'overlay overlay 29G 25G 4.4G 85% /var/lib/docker/rootfs/test', ''].join(newline),
    encoding: 'utf8',
  });
  const rows = output.trim().split(newline).map(line => JSON.parse(line));
  assert.equal(rows[0].filesystem, 'ext4');
  assert.equal(rows[0].mount, '/');
  assert.equal(rows[0].percent, 85);
  assert.equal(rows[1].filesystem, 'overlay');
  assert.equal(parse(rows).length, 1);
}

// The generated process commands, run on a fixed process table: a fake `ps` prints it
// for the list, and answers the columns it is asked for one process of last month.
if (process.platform !== 'win32') {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-process-list-'));
  try {
    const row = (user, pid, command) => `${user} ${pid} 0.5 1.0 1000 200 ? Ss Nov23 0:01 ${command}`;
    const busy = Array.from({ length: 30 }, (_, i) => row('root', 100 + i, `worker ${i}`));
    const app = String.raw`node server.js --config {"port":80,"dir":"C:\\app"}`;
    fs.writeFileSync(path.join(bin, 'table'), [
      'USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND', ...busy,
      row('node', 201, app), row('www', 202, 'nginx: worker process'), row('www', 203, 'nginx: worker process'),
      row('root', 301, 'bash -c ps aux --sort=-pcpu | grep -i -e \'nginx\' | awk'), row('root', 302, 'grep -i -e nginx'), ''].join(newline));
    fs.writeFileSync(path.join(bin, 'ps'), ['#!/bin/sh', `if [ "$1" = aux ]; then cat '${bin}/table'; exit; fi`,
      'for column in $(echo "$4" | tr , " "); do case $column in',
      'user) printf "node ";; pid) printf "201 ";; tty) printf "? ";; stat) printf "Ss ";; time) printf "00:00:01 ";;',
      `start) printf "Nov 23 ";; start_time) printf "Nov23 ";; cmd) printf '%s\\n' '${app}';; *) printf "1 ";; esac; done`, ''].join(newline), { mode: 0o755 });
    const run = command => execFileSync('sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const list = options => parseProcessList(run(buildProcessListCommand(options)));

    assert.deepEqual(list({ filter: 'nginx' }).map(p => p.pid), [202, 203], 'every match is listed, however idle, and only those');
    assert.deepEqual(list({ filter: 'NGINX', limit: 1 }).map(p => p.pid), [202], 'the limit counts matches');
    assert.deepEqual(list({ filter: 'no-such-process' }), []);
    assert.deepEqual(list({ limit: 5 }).map(p => p.pid), [100, 101, 102, 103, 104]);
    assert.equal(list({ filter: 'server.js' })[0].command, app, 'quotes, backslashes and a user named like the command');
    const info = JSON.parse(run(buildProcessInfoCommand(201)));
    assert.deepEqual([info.start, info.time, info.command], ['Nov23', '00:00:01', app]);
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}
console.log('Persistent disk filtering, Linux collection, threshold and process list checks passed.');
