// 課程資料夾 folders linked from this PC ("從電腦加入" a folder) keep following that folder:
// new files and sub-folders appear, edited files are re-hashed, deleted ones disappear.
// Runs on a timer and whenever someone opens the drive. The PC is only ever read.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { JUNK_NAME, LINK_MAX_DEPTH, LINK_MAX_FILES } from './files.js';
import { log } from './log.js';

const POKE_GAP = 5000; // opening the drive re-checks the PC at most this often per group

export function createSyncService({ store, files, hub, interval = 30000 }) {
  const running = new Map(); // root folder id → { job, again } (one run per root at a time)
  const lastPoke = new Map(); // gid → time
  const unreadable = new Set(); // root paths already logged as missing
  const noted = new Set(); // skipped paths already logged
  let stopped = false;

  const statOf = (p) => fsp.stat(p).catch(() => null);
  const note = (p, reason) => {
    if (noted.has(p)) return;
    noted.add(p);
    log.warn(`sync skipped ${p}: ${reason}`);
  };

  /** Brings one linked folder (and its sub-folders) in line with the PC. */
  async function mirror(root) {
    if (stopped) return;
    const st = await statOf(root.srcPath);
    if (!st?.isDirectory()) {
      // Drive unplugged, folder renamed or moved: keep what students already have.
      if (!unreadable.has(root.srcPath)) log.warn(`sync paused, folder not found: ${root.srcPath}`);
      unreadable.add(root.srcPath);
      return;
    }
    unreadable.delete(root.srcPath);
    const gid = root.gid;
    const teacher = store.teacherOf(gid);
    if (!teacher) return;
    const items = store.listDrive(gid, { withPaths: true });
    const kidsOf = (id) => items.filter((it) => it.parentId === id);
    const alive = (id) => store.getDriveItem(id)?.gid === gid;
    let changed = false;
    let count = 0;

    function removeItem(id) {
      const orphans = store.deleteDriveItem(id);
      for (const f of orphans) hub.forgetFile(f.id);
      files.deleteFiles(orphans);
      changed = true;
    }

    /** A synced sub-folder that is gone from the PC: its synced content goes with it. */
    function prune(folder) {
      for (const kid of kidsOf(folder.id)) {
        if (kid.kind === 'folder' && kid.synced) prune(kid);
        else if (kid.locked) removeItem(kid.id);
      }
      // Anything the teacher put there by hand stays, in what is now an ordinary folder.
      if (store.driveChildCount(folder.id) === 0) removeItem(folder.id);
      else store.dropDriveSync(folder.id);
      changed = true;
    }

    async function visit(dir, folderId, depth) {
      let names;
      try {
        names = await fsp.readdir(dir);
      } catch (err) {
        note(dir, err.code ?? err.message);
        return; // can't tell what is gone, so nothing is removed
      }
      names = names.filter((n) => !JUNK_NAME.test(n)).sort((a, b) => a.localeCompare(b, 'zh-Hant'));
      const kids = kidsOf(folderId);
      const seen = new Set();
      for (const name of names) {
        if (stopped || !alive(folderId)) return;
        const p = path.join(dir, name);
        const st = await statOf(p);
        if (!st) continue;
        if (st.isDirectory()) {
          if (depth + 1 >= LINK_MAX_DEPTH) {
            note(p, `deeper than ${LINK_MAX_DEPTH} levels`);
            continue;
          }
          // Matched by path, not name: a same-named folder the teacher made stays theirs.
          let subId = kids.find((k) => k.kind === 'folder' && k.synced && k.srcPath === p)?.id;
          if (!subId) {
            subId = store.addDriveItem({ gid, parentId: folderId, kind: 'folder', name, mid: teacher.id });
            store.setDriveSync({ folderId: subId, gid, rootId: root.folderId, srcPath: p });
            changed = true;
          }
          seen.add(subId);
          await visit(p, subId, depth + 1);
          continue;
        }
        if (!st.isFile()) continue;
        count += 1;
        const known = kids.find((k) => k.kind === 'file' && k.srcPath === p);
        if (known) {
          seen.add(known.id);
          const row = store.getFileRow(known.file.id);
          if (row && (row.size !== st.size || row.src_mtime !== Math.floor(st.mtimeMs))) {
            try {
              await files.ensureFresh(row);
              changed = true;
            } catch (err) {
              note(p, err.message);
            }
          }
          continue;
        }
        if (count > LINK_MAX_FILES) {
          note(p, `more than ${LINK_MAX_FILES} files`);
          continue;
        }
        try {
          const row = await files.linkFile({ gid, mid: teacher.id, src: p });
          if (!alive(folderId)) return;
          if (!store.driveHasFile(gid, folderId, row.id)) {
            store.addDriveItem({ gid, parentId: folderId, kind: 'file', name: row.name, fileId: row.id, mid: teacher.id });
            changed = true;
          }
        } catch (err) {
          note(p, err.message);
        }
      }
      // Gone from the PC: only what the sync itself added (uploads and older links stay).
      for (const kid of kids) {
        if (stopped || seen.has(kid.id) || !kid.locked || (await statOf(kid.srcPath))) continue;
        if (kid.kind === 'folder') prune(kid);
        else removeItem(kid.id);
      }
    }

    try {
      await visit(root.srcPath, root.folderId, 0);
    } finally {
      if (changed && !stopped) hub.broadcast(gid, { t: 'drive' });
    }
  }

  function syncRoot(root) {
    const cur = running.get(root.folderId);
    if (cur) {
      // A check is under way and may have read the folder already: one more pass afterwards.
      cur.again ??= cur.job.then(() => syncRoot(root));
      return cur.again;
    }
    const entry = { again: null };
    entry.job = mirror(root)
      .catch((err) => log.error(`sync ${root.srcPath}`, err))
      .finally(() => running.delete(root.folderId));
    running.set(root.folderId, entry);
    return entry.job;
  }

  /** One root after another, so several big folders don't hash at once. */
  async function syncRoots(roots) {
    for (const r of roots) {
      if (stopped) return;
      await syncRoot(r);
    }
  }

  const syncGroup = (gid) => (stopped ? Promise.resolve() : syncRoots(store.driveSyncRoots(gid)));

  /** Someone opened the drive: check the PC now (throttled), the listing updates when done. */
  function poke(gid) {
    const now = Date.now();
    if (stopped || now - (lastPoke.get(gid) ?? 0) < POKE_GAP) return;
    lastPoke.set(gid, now);
    syncGroup(gid);
  }

  let sweeping = null;
  const timer = setInterval(() => {
    if (stopped || sweeping) return;
    sweeping = syncRoots(store.driveSyncRoots()).finally(() => {
      sweeping = null;
    });
  }, interval);
  timer.unref();

  async function stop() {
    stopped = true;
    clearInterval(timer);
    await Promise.allSettled([...[...running.values()].flatMap((e) => [e.job, e.again]), sweeping]);
  }

  return { syncGroup, poke, stop };
}
