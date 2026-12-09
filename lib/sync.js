import { access, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { collectAssetRefs, groupByUrl } from './assets.js';
import { normalizeConfig } from './config.js';
import { check } from './error.js';
import { downloadAssets, fetchJson, resolveAssets } from './net.js';

// Every hook sync() can call on its reporter. The CLI passes its log module here; library
// callers get silence. Deliberately undocumented: onProgress is the public progress API.
const SILENT = {
  source() {},
  referenced() {},
  wouldWrite() {},
  progress() {},
  downloaded() {},
  skipped() {},
  written() {},
  recovered() {}
};

/**
 * Downloads are staged in a work folder inside `outputDir`, not the OS temp folder. Being on the
 * same disk as the content is what lets a finished source be moved into place with a rename,
 * which is near-instant, instead of a copy that a crash or power cut can leave half done.
 */
const WORK_DIR = '.asset-sync';
const LOCK_FILE = '.asset-sync.lock';

/** Written just before a source's swap begins and removed once it is complete. */
const JOURNAL_FILE = 'swap.json';

/**
 * Syncs every source in `config`, one after another. Resolves with the caller's own source
 * objects, split into those written and those skipped (with what went wrong). A skipped source
 * is left exactly as it was on disk; only a bad config or an unexpected error rejects.
 */
export async function sync(config, { concurrency = 8, jsonOnly = false, dryRun = false, onProgress, reporter } = {}) {
  const { outputDir, sources } = normalizeConfig(config);
  check(Number.isInteger(concurrency) && concurrency > 0, `concurrency must be a positive integer, got: ${concurrency}`);

  const report = { ...SILENT, ...reporter };
  const options = { concurrency, jsonOnly, dryRun, onProgress, report, sourceCount: sources.length };

  const workDir = path.join(outputDir, WORK_DIR);
  const updated = [];
  const skipped = [];

  // A dry run promises not to touch the disk, so it neither locks nor cleans up
  const release = dryRun ? async () => {} : await prepare(outputDir, workDir, report);

  try {
    for (const [index, source] of sources.entries()) {
      const failures = await syncSource(source, index, { workDir, options });
      if (failures) {
        skipped.push({ source: config.sources[index], failures });
      } else {
        updated.push(config.sources[index]);
      }
    }
  } finally {
    // An unfinished swap's journal keeps the work folder, and the old content in it, for the next run
    if (!dryRun && !(await exists(path.join(workDir, JOURNAL_FILE)))) await rm(workDir, { recursive: true, force: true });
    await release();
  }

  return { updated, skipped };
}

/**
 * Takes the lock on `outputDir`, then puts right anything an interrupted run left behind, so this
 * run starts from content that is whole. Resolves with a function that releases the lock.
 */
async function prepare(outputDir, workDir, report) {
  await mkdir(outputDir, { recursive: true });
  const release = await lock(outputDir);

  try {
    await recover(workDir, report);
    await rm(workDir, { recursive: true, force: true });
    await removeLegacyTempDirs();
  } catch (error) {
    await release();
    throw error;
  }

  return release;
}

/**
 * Two runs writing one `outputDir` would clear each other's staging and swap folders out from
 * under each other, so only one may run at a time. The lock file holds its owner's PID: a lock
 * whose process has gone (killed, crashed, the machine restarted) is stale, and is taken over.
 */
async function lock(outputDir) {
  const lockPath = path.join(outputDir, LOCK_FILE);

  for (;;) {
    try {
      await writeFile(lockPath, String(process.pid), { flag: 'wx' });
      return () => rm(lockPath, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }

    const pid = Number(await readFile(lockPath, 'utf8').catch(() => ''));
    check(!isRunning(pid), `Another sync (process ${pid}) is already writing to ${outputDir}`);
    await rm(lockPath, { force: true });
  }
}

function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0); // signal 0 checks the process exists without touching it
    return true;
  } catch (error) {
    return error.code === 'EPERM'; // exists, but belongs to someone else
  }
}

/**
 * Finishes or undoes a swap that a previous run was interrupted in the middle of, using the
 * journal it wrote first. The JSON file is moved last, so it decides which way to go: still
 * staged means the swap never completed, and the old asset folder goes back beside the old JSON.
 * Already moved means the new JSON and assets are both in place, and only cleanup was left.
 */
async function recover(workDir, report) {
  let journal;
  try {
    journal = JSON.parse(await readFile(path.join(workDir, JOURNAL_FILE), 'utf8'));
  } catch {
    return; // no swap was in progress
  }

  const { stagedJson, stagedAssets, assetPath, displacedAssets } = journal;
  if (!(await exists(stagedJson))) return;

  if (await exists(displacedAssets)) {
    if (!(await exists(stagedAssets))) await rm(assetPath, { recursive: true, force: true });
    await retry(() => rename(displacedAssets, assetPath));
    report.recovered(assetPath);
  }
}

/**
 * Versions before 1.3 staged in the OS temp folder, where a killed run left its downloads behind
 * for good. Clear any still lying there.
 */
async function removeLegacyTempDirs() {
  const dir = tmpdir();
  const entries = await readdir(dir).catch(() => []);

  for (const name of entries) {
    if (/^asset-sync-\w{6}$/.test(name)) await rm(path.join(dir, name), { recursive: true, force: true });
  }
}

/**
 * Brings down one source's JSON and every asset it references, and writes them into the
 * project only once all of them have arrived intact. If any single thing fails, the source
 * is left exactly as it was on disk: old data that works beats new data that doesn't.
 * Returns the failures that stopped it, or null once it is written.
 */
async function syncSource(source, index, { workDir, options }) {
  const { report, sourceCount } = options;
  const staging = path.join(workDir, String(index));
  const hasAssets = !options.jsonOnly && source.assetFields.length > 0;

  report.source(index + 1, sourceCount, source.url);

  // 1. Read the JSON. Without it there is nothing to do for this source.
  let data;
  try {
    data = await fetchJson(source.url, source.headers);
  } catch (error) {
    const failures = [{ url: source.url, error }];
    report.skipped(failures, source);
    return failures;
  }

  // 2. Find the assets the JSON references
  const refs = collectAssetRefs(data, source.assetFields);

  for (const ref of refs) {
    ref.tempDir = path.join(staging, 'assets');
    ref.pathDir = source.assetsFolder; // relative to outputDir, and so to the JSON file landing there
  }

  const jobs = groupByUrl(refs);
  report.referenced(jobs.length);

  if (options.dryRun) {
    report.wouldWrite(jobs, source, hasAssets, options);
    return null;
  }

  // 3. Fetch every asset. One failure is enough to call the whole source off, but we let
  //    the rest finish first, so a single run reports everything that is broken.
  if (jobs.length > 0 && options.jsonOnly) {
    await resolveAssets(jobs, options.concurrency);
  } else if (jobs.length > 0) {
    const progress = (done, total, bytes, url) => {
      report.progress(done, total, bytes);
      options.onProgress?.({ source: index + 1, sourceCount, url, done, total, bytes });
    };

    const { failures, bytes } = await downloadAssets(jobs, options.concurrency, progress);

    if (failures.length > 0) {
      report.skipped(failures, source);
      return failures;
    }

    report.downloaded(jobs.length, bytes);
  }

  // 4. Everything arrived, so it is safe to update the project
  await stage(staging, source, data, hasAssets);
  await publish(staging, workDir, source, hasAssets);
  report.written(source, hasAssets);

  return null;
}

/** Writes the rewritten JSON into the staging folder, beside the assets it now points at. */
async function stage(staging, source, data, hasAssets) {
  await mkdir(staging, { recursive: true });
  if (hasAssets) await mkdir(path.join(staging, 'assets'), { recursive: true });

  await writeFile(path.join(staging, source.outputFile), JSON.stringify(data, null, 2));
}

/**
 * Moves a fully downloaded source into place with renames, never deleting the old content until
 * the new is in. The JSON goes last, since it is what points at the assets: until it moves, the
 * old JSON and old assets are still a matching pair, and `recover` can put them back together.
 */
async function publish(staging, workDir, source, hasAssets) {
  const stagedJson = path.join(staging, source.outputFile);

  if (hasAssets) {
    const journalPath = path.join(workDir, JOURNAL_FILE);
    const journal = {
      stagedJson,
      stagedAssets: path.join(staging, 'assets'),
      assetPath: source.assetPath,
      displacedAssets: path.join(workDir, 'displaced', source.assetsFolder)
    };

    await mkdir(path.dirname(journal.displacedAssets), { recursive: true });
    await writeFile(journalPath, JSON.stringify(journal));

    try {
      if (await exists(source.assetPath)) await retry(() => rename(source.assetPath, journal.displacedAssets));
      await retry(() => rename(journal.stagedAssets, source.assetPath));
      await retry(() => rename(stagedJson, source.outputPath));
    } catch (error) {
      // Put the old content back now if possible. If even that fails, the journal stays, and so
      // does the work folder with it, for the next run to finish the job.
      await recover(workDir, report).then(() => rm(journalPath, { force: true }), () => {});
      throw error;
    }

    await rm(journalPath, { force: true });
    await rm(journal.displacedAssets, { recursive: true, force: true });
    return;
  }

  await retry(() => rename(stagedJson, source.outputPath));
}

const exists = (p) => access(p).then(() => true, () => false);

/**
 * Windows refuses to rename a file or folder while something has a file in it open, such as an app
 * streaming a video or a virus scanner checking a new download. Those holds are brief, so wait
 * them out rather than abandon the swap halfway.
 */
async function retry(fn, attempts = 6) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 250));
    }
  }
}
