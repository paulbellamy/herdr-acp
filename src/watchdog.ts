// Started detached (its own process group) by a herdr-acp running with --on-exit close. A client
// may kill the shim's whole process group, SIGKILL included, before the shim closes what it
// started; once the shim is gone, this kills whatever its owned.json still lists.

import {execFileSync} from 'node:child_process';
import {readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';

type Job = {parent: number; root: string; bin: string; session?: string};

const job = JSON.parse(process.argv[2]!) as Job;

function alive(): boolean {
  try {
    process.kill(job.parent, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const env = job.session ? {...process.env, HC_SESSION: job.session} : process.env;

const timer = setInterval(() => {
  if (alive()) return;
  clearInterval(timer);
  let owned: {id: string}[] = [];
  try { owned = JSON.parse(readFileSync(join(job.root, 'owned.json'), 'utf8')); } catch { /* the shim cleaned up */ }
  for (const {id} of owned) {
    try { execFileSync(job.bin, ['kill', '--', id], {env, stdio: 'ignore', timeout: 15_000}); } catch { /* already gone */ }
    try { execFileSync(job.bin, ['rm', '--', id], {env, stdio: 'ignore', timeout: 15_000}); } catch { /* already gone */ }
  }
  rmSync(job.root, {recursive: true, force: true});
}, 500);