import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { matchesStoreMount, verifyExpectedStoreMount } from "../lib/strict-store-mount.mjs";

const linux = { skip: process.platform !== "linux" };
const EXT4_MAGIC = 0xef53;

test("F5: matchesStoreMount refuses NUL, U+FFFD, and lone surrogates even when mountinfo matches verbatim", () => {
  const cleanRow = "10 1 8:32 / /owned rw - ext4 /dev/sdd rw\n";
  const expected = { mountPoint: "/owned", type: "ext4", source: "/dev/sdd" };

  for (const badChar of ["\0", "\uFFFD", "\uD800"]) {
    const badSource = "/dev/sd" + badChar;
    const badSourceRow = `10 1 8:32 / /owned rw - ext4 ${badSource} rw\n`;
    assert.equal(
      matchesStoreMount(
        { directory: "/owned/store", dev: 0x820, fdInfo: "mnt_id: 10\n", mountInfo: badSourceRow },
        { ...expected, source: badSource },
      ),
      false,
    );

    const badDir = "/owned/store" + badChar;
    const badMount = "/owned/store" + badChar;
    const badDirRow = `10 1 8:32 / ${badMount} rw - ext4 /dev/sdd rw\n`;
    assert.equal(
      matchesStoreMount(
        { directory: badDir, dev: 0x820, fdInfo: "mnt_id: 10\n", mountInfo: cleanRow },
        expected,
      ),
      false,
    );
    assert.equal(
      matchesStoreMount(
        { directory: badDir, dev: 0x820, fdInfo: "mnt_id: 10\n", mountInfo: badDirRow },
        { ...expected, mountPoint: badMount },
      ),
      false,
    );
  }
});

test("F5: matchesStoreMount refuses non-canonical paths, invalid escapes, binds, covering, and nested mounts", () => {
  const expected = { mountPoint: "/", type: "ext4", source: "/dev/sdd" };
  const rootRow = "75 60 8:48 / / rw - ext4 /dev/sdd rw\n";
  const observed = { directory: "/srv/strict-store", dev: 0x830, fdInfo: "pos:\t0\nmnt_id:\t75\n", mountInfo: rootRow };

  // Positive baseline and sibling/WSLg aliases
  assert.equal(matchesStoreMount(observed, expected), true);
  assert.equal(
    matchesStoreMount(
      { ...observed, mountInfo: rootRow + "76 75 8:48 / /mnt/wslg/distro ro - ext4 /dev/sdd rw\n" },
      expected,
    ),
    true,
  );
  assert.equal(
    matchesStoreMount(
      { ...observed, mountInfo: rootRow + "77 75 0:50 / /srv/strict-store-other rw - tmpfs tmpfs rw\n" },
      expected,
    ),
    true,
  );

  // Non-canonical and trailing-slash directory paths
  for (const badDir of ["/srv/strict-store/", "srv/strict-store", "/srv/../srv/strict-store", ""]) {
    assert.equal(matchesStoreMount({ ...observed, directory: badDir }, expected), false, badDir);
  }

  // Subtree mounts (non-/ root field), mismatched device, wrong source, single-pass backslash-octal defense
  for (const badRow of [
    "75 60 8:48 /subvolume / rw - ext4 /dev/sdd rw\n",
    "75 60 8:48 /snapshots/s1 / rw - ext4 /dev/sdd rw\n",
    "75 60 8:49 / / rw - ext4 /dev/sdd rw\n",
    "75 60 8:48 / / rw - ext4 /dev/sdc rw\n",
    "75 60 8:48 / / rw - ext4 /dev/sdd\\040 rw\n",
    "75 60 8:48 / / rw - ext4 /dev/sdd\\134040 rw\n",
    "75 60 8:48 / /mnt\\041 / - ext4 /dev/sdd rw\n",
    "75 60 8:48 / / rw - xfs /dev/sdd rw\n",
  ]) {
    assert.equal(matchesStoreMount({ ...observed, mountInfo: badRow }, expected), false, badRow);
  }

  // Single-pass decode: literal \040 matches '\040' expectation, never ' '
  const escRow = "20 1 8:48 / /owned\\040root rw - ext4 /dev/vg\\134040 rw\n";
  assert.equal(
    matchesStoreMount(
      { directory: "/owned root/store", dev: 0x830, fdInfo: "mnt_id: 20\n", mountInfo: escRow },
      { mountPoint: "/owned root", type: "ext4", source: "/dev/vg\\040" },
    ),
    true,
  );
  assert.equal(
    matchesStoreMount(
      { directory: "/owned root/store", dev: 0x830, fdInfo: "mnt_id: 20\n", mountInfo: escRow },
      { mountPoint: "/owned root", type: "ext4", source: "/dev/vg " },
    ),
    false,
  );

  // Stacked mounts at expected mountPoint, covering mounts above store, and nested mounts under store (both orders)
  for (const extraRow of [
    "78 75 8:48 / / rw - ext4 /dev/sdd rw\n",
    "78 75 0:51 / / rw - tmpfs tmpfs rw\n",
    "78 75 8:48 / /srv rw - ext4 /dev/sdd rw\n",
    "78 75 0:51 / /srv rw - tmpfs tmpfs rw\n",
    "78 75 8:48 / /srv/strict-store rw - ext4 /dev/sdd rw\n",
    "78 75 0:51 / /srv/strict-store/authority rw - tmpfs tmpfs rw\n",
    "78 75 8:48 / /srv/strict-store/captures/sub rw - ext4 /dev/sdd rw\n",
  ]) {
    assert.equal(matchesStoreMount({ ...observed, mountInfo: rootRow + extraRow }, expected), false, extraRow);
    assert.equal(matchesStoreMount({ ...observed, mountInfo: extraRow + rootRow }, expected), false, extraRow);
  }

  // Whole-filesystem bind reached through another mount point while descriptor matches bind mnt_id
  const withBind = rootRow + "88 75 8:48 / /mnt/bind-root rw - ext4 /dev/sdd rw\n";
  assert.equal(
    matchesStoreMount(
      { directory: "/mnt/bind-root/strict-store", dev: 0x830, fdInfo: "mnt_id: 88\n", mountInfo: withBind },
      expected,
    ),
    false,
  );

  // Ambiguous fdinfo or malformed mountinfo
  for (const badFdInfo of ["", "mnt_id: 76\n", "mnt_id: 75\nmnt_id: 75\n", "mnt_id: 75a\n", 123]) {
    assert.equal(matchesStoreMount({ ...observed, fdInfo: badFdInfo }, expected), false);
  }
  for (const badMi of [
    "",
    "75 60 8:48 / / rw ext4 /dev/sdd rw\n",
    "75 60 8:48 / / rw - ext4 /dev/sdd rw\n75 61 0:5 /other /other rw - tmpfs tmpfs rw\n",
    "a 60 8:48 / / rw - ext4 /dev/sdd rw\n",
  ]) {
    assert.equal(matchesStoreMount({ ...observed, mountInfo: badMi }, expected), false);
  }

  // Trailing extra field (M11), empty field from double space (R6), high major/minor bits (M18/M18b), and matching-text invalid octal escape (D1)
  assert.equal(matchesStoreMount({ ...observed, mountInfo: "75 60 8:48 / / rw - ext4 /dev/sdd rw extra\n" }, expected), false);
  assert.equal(matchesStoreMount({ ...observed, mountInfo: "75 60 8:48 / / rw  - ext4 /dev/sdd rw\n" }, expected), false);
  assert.equal(matchesStoreMount({ ...observed, dev: Number((0x1000n << 32n) | 0x30n), mountInfo: "75 60 4096:48 / / rw - ext4 /dev/sdd rw\n" }, expected), true);
  assert.equal(matchesStoreMount({ ...observed, dev: Number((0x100n << 12n) | (8n << 8n)), mountInfo: "75 60 8:256 / / rw - ext4 /dev/sdd rw\n" }, expected), true);
  assert.equal(
    matchesStoreMount(
      { directory: "/owned!/store", dev: 0x830, fdInfo: "mnt_id: 20\n", mountInfo: "20 1 8:48 / /owned\\041 rw - ext4 /dev/sdd rw\n" },
      { mountPoint: "/owned!", type: "ext4", source: "/dev/sdd" },
    ),
    false,
  );
});

test("F5: verifyExpectedStoreMount rejects symlinks, wrong inodes/types, moved readlink, and closes descriptor on refusal", linux, (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "f5-neg-")));
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const storeDir = path.join(base, "store");
  fs.mkdirSync(storeDir, { mode: 0o700 });
  const storeStat = fs.lstatSync(storeDir);
  const symDir = path.join(base, "sym-store");
  fs.symlinkSync(storeDir, symDir);
  const subDir = path.join(storeDir, "nested");
  fs.mkdirSync(subDir, { mode: 0o700 });
  const regFile = path.join(base, "file");
  fs.writeFileSync(regFile, "x");

  const expected = { mountPoint: "/", type: "ext4", source: "/dev/test" };
  assert.equal(verifyExpectedStoreMount(symDir, { dev: storeStat.dev, ino: storeStat.ino }, expected), false);
  assert.equal(verifyExpectedStoreMount(path.join(symDir, "nested"), fs.lstatSync(subDir), expected), false);
  assert.equal(verifyExpectedStoreMount(regFile, fs.lstatSync(regFile), expected), false);
  assert.equal(verifyExpectedStoreMount(path.join(base, "absent"), storeStat, expected), false);

  // Mock statfs + proc reads on real storeDir to isolate readlink check and descriptor closure
  const origFstat = fs.fstatSync;
  let lastFd;
  t.mock.method(fs, "fstatSync", (fd) => {
    lastFd = fd;
    return { ...origFstat(fd), dev: 0x820 };
  });
  t.mock.method(fs, "statfsSync", () => ({ type: EXT4_MAGIC }));
  t.mock.method(fs, "readFileSync", (file) => {
    if (file === "/proc/self/mountinfo") return "19 1 8:32 / / rw - ext4 /dev/test rw\n";
    if (file === `/proc/self/fdinfo/${lastFd}`) return "mnt_id: 19\n";
    throw Error("unexpected read");
  });

  const identity = { dev: 0x820, ino: storeStat.ino };
  assert.equal(verifyExpectedStoreMount(storeDir, identity, expected), true);
  assert.throws(() => origFstat(lastFd), { code: "EBADF" });

  // Moved directory detected by readlinkSync mismatch, descriptor still closed
  const readlinkMock = t.mock.method(fs, "readlinkSync", () => `${storeDir}-moved`);
  assert.equal(verifyExpectedStoreMount(storeDir, identity, expected), false);
  assert.throws(() => origFstat(lastFd), { code: "EBADF" });
  readlinkMock.mock.restore();

  // Mismatched dev/ino rejected, descriptor still closed
  assert.equal(verifyExpectedStoreMount(storeDir, { dev: 0x820, ino: storeStat.ino + 1 }, expected), false);
  assert.throws(() => origFstat(lastFd), { code: "EBADF" });

  // Isolate O_NOFOLLOW (V3) with readlinkSync returning symDir, and statfsSync non-ext4 magic (V4)
  const symReadlinkMock = t.mock.method(fs, "readlinkSync", () => symDir);
  assert.equal(verifyExpectedStoreMount(symDir, identity, expected), false);
  symReadlinkMock.mock.restore();

  const nonExt4Mock = t.mock.method(fs, "statfsSync", () => ({ type: 0x01021994 }));
  assert.equal(verifyExpectedStoreMount(storeDir, identity, expected), false);
  assert.throws(() => origFstat(lastFd), { code: "EBADF" });
  nonExt4Mock.mock.restore();
});
