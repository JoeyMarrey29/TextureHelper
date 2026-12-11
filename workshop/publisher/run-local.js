// Runs the trusted validator on this PC for queued drafts when GitHub Actions is unavailable.
// Default: check only, nothing is changed.
//   --publish    submit results: valid skins go public, invalid ones are rejected and deleted
//   --only <id>  handle a single submission
//   --auto       for the scheduled task: leave recent uploads and active GitHub jobs alone, log only activity
// VALIDATOR_SECRET comes from the environment, or from the copy encrypted for this Windows account.
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {publicPackage} from '../src/package.js';

const REPO = 'JoeyMarrey29/TextureHelper-Workshop';
const ORIGIN = 'https://texture-helper-workshop.work-855.workers.dev';
const MAX = 24 * 1024 * 1024;
const GITHUB_HEAD_START = 10 * 60 * 1000;
const BACKUP_LIFETIME = 30 * 24 * 60 * 60 * 1000;
const args = process.argv.slice(2);
const publish = args.includes('--publish'), auto = args.includes('--auto');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
const stamp = () => auto ? `${new Date().toISOString()}  ` : '';
const log = text => console.log(stamp() + text);

const gh = (...params) => execFileSync('gh', params, {maxBuffer:64 * 1024 * 1024, timeout:180000, windowsHide:true, stdio:['ignore', 'pipe', 'pipe']});

function validatorSecret() {
  if (process.env.VALIDATOR_SECRET) return process.env.VALIDATOR_SECRET;
  const file = join(process.env.LOCALAPPDATA || '', 'TextureHelperBuildTools', 'validator-secret.dpapi');
  if (!existsSync(file)) throw new Error('No VALIDATOR_SECRET set and no encrypted copy found');
  const env = {...process.env, SECRET_FILE:file};
  // A PowerShell 7 module path stops Windows PowerShell loading its own modules.
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$s = Get-Content -LiteralPath $env:SECRET_FILE -ErrorAction Stop | ConvertTo-SecureString -ErrorAction Stop; '
    + "[Console]::Out.Write((New-Object Net.NetworkCredential('', $s)).Password)"],
  {env, timeout:60000, windowsHide:true, stdio:['ignore', 'pipe', 'pipe']}).toString().trim();
}

async function checkSecret(secret) {
  // The validator deletes the raw upload before reporting, so prove the secret works first.
  // An empty result is refused with 400 after the secret is accepted, and 403 if it is wrong.
  const probe = await fetch(`${ORIGIN}/internal/validated`, {method:'POST', redirect:'error',
    headers:{Authorization:`Bearer ${secret}`, 'Content-Type':'application/json'}, body:'{}', signal:AbortSignal.timeout(30000)});
  if (probe.status !== 400) throw new Error(`Workshop service did not accept VALIDATOR_SECRET (HTTP ${probe.status}); nothing changed`);
}

function queuedUploads() {
  return gh('api', '--paginate', `repos/${REPO}/releases?per_page=100`, '--jq',
    '.[] | select(.draft and (.assets|length)==1 and .assets[0].name=="submission.json" and .assets[0].state=="uploaded") | {id,tag:.tag_name,body,asset:.assets[0].id,size:.assets[0].size,uploaded:.assets[0].created_at} | @json')
    .toString().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
    .filter(item => /^skin-[a-f0-9]{32}$/.test(item.tag) && item.size <= MAX && (!only || item.tag === `skin-${only}`)
      && (!auto || Date.now() - Date.parse(item.uploaded) > GITHUB_HEAD_START));
}

function releaseState(item) {
  try { return gh('api', `repos/${REPO}/releases/${item.id}`, '--jq', '.draft').toString().trim() === 'false' ? 'published' : 'draft'; }
  catch (error) {
    if (/HTTP 404/.test(String(error.stderr))) return 'deleted';
    throw error;
  }
}

async function main() {
  if (args.includes('--only') && !/^[a-f0-9]{32}$/.test(only || '')) throw new Error('--only needs a 32-character submission ID');
  const queued = queuedUploads();
  if (!queued.length) { if (!auto) log('No queued uploads.'); return; }
  if (auto) {
    const active = Number(gh('api', `repos/${REPO}/actions/runs?per_page=50`, '--jq', '[.workflow_runs[]|select(.status!="completed")]|length'));
    if (active) { log(`GitHub is running ${active} job(s); leaving ${queued.length} upload(s) for the next check.`); return; }
  }
  const backups = join(tmpdir(), 'texture-helper-workshop-backup');
  let secret;
  if (publish) {
    secret = validatorSecret();
    await checkSecret(secret);
    mkdirSync(backups, {recursive:true});
    for (const name of readdirSync(backups)) {
      const file = join(backups, name);
      if (/^skin-[a-f0-9]{32}\.json$/.test(name) && Date.now() - statSync(file).mtimeMs > BACKUP_LIFETIME) rmSync(file);
    }
  }
  log(`${queued.length} queued upload(s). ${publish ? `Publishing. Raw backups: ${backups}` : 'Check only, nothing will be changed.'}`);

  for (const item of queued) {
    const id = item.tag.slice(5);
    let title = id;
    try {
      title = JSON.parse(item.body).title;
      // A failed download throws here, leaving the upload queued instead of rejecting it.
      const raw = gh('api', '-H', 'Accept: application/octet-stream', `repos/${REPO}/releases/assets/${item.asset}`);
      if (raw.length !== item.size) throw new Error('Incomplete download; still queued');
      let invalid = null;
      try { await publicPackage({...JSON.parse(raw.toString('utf8')), title}); } catch (error) { invalid = error.message; }
      if (!publish) {
        if (invalid) throw new Error(invalid);
        log(`PASS  ${id}  ${title}`);
        continue;
      }
      writeFileSync(join(backups, `${item.tag}.json`), raw);
      // Invalid uploads go through the validator too, so the uploader is told why.
      spawnSync(process.execPath, [fileURLToPath(new URL('./validate.js', import.meta.url))], {
        stdio:'ignore', timeout:300000, windowsHide:true, env:{...process.env, GITHUB_TOKEN:gh('auth', 'token').toString().trim(),
          VALIDATOR_SECRET:secret, SUBMISSION_ID:id, RELEASE_ID:String(item.id)}});
      const state = releaseState(item);
      if (state === 'published') log(`PUBLISHED  ${id}  ${title}`);
      else if (state === 'deleted' && invalid) log(`REJECTED  ${id}  ${title}: ${invalid}`);
      else throw new Error(`Not published (release ${state}); raw backup kept`);
    } catch (error) {
      process.exitCode = 1;
      log(`FAILED  ${id}  ${title}: ${error.message}`);
    }
  }
}

main().catch(error => { log(`STOPPED  ${error.message}`); process.exitCode = 1; });
