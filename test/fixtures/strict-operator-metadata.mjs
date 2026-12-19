import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Share only the synthetic operator policy and mount table across host processes.
export function mockOperatorMetadata(mock, storeParent, privateFile) {
  const location = "/etc/skeleton-skills/" + process.geteuid() + "/store-mount.json";
  const state = { source: "/dev/test", observed: "/dev/test", uses: 0 };
  const bytes = () => Buffer.from(JSON.stringify({ mountPoint: "/", type: "ext4", source: state.source }) + "\n");
  const dev = fs.statSync(storeParent).dev;
  const fd = fs.openSync(storeParent, fs.constants.O_DIRECTORY);
  let id;
  try { id = /^mnt_id:\s*(\d+)$/m.exec(fs.readFileSync("/proc/self/fdinfo/" + fd, "utf8"))[1]; }
  finally { fs.closeSync(fd); }
  const device = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").find(line => line.startsWith(id + " ")).split(" ")[2];
  const real = { ...fs }, pins = new Map();
  const operatorOwned = stat => ({ ...stat, uid: 0n, gid: BigInt(process.getegid()), isFile: () => stat.isFile() });
  const info = name => privateFile && name === location
    ? operatorOwned(real.lstatSync(privateFile, { bigint: true })) : ({
    uid: 0n, gid: BigInt(process.getegid()), dev: BigInt(dev), ino: 11n, nlink: 1n,
    mode: name === location ? 0o440n : 0o755n, size: BigInt(bytes().length),
    isDirectory: () => name !== location, isFile: () => name === location,
  });
  mock.method(fs, "openSync", (name, ...args) => {
    if (String(name).startsWith("/etc/")) throw Error("unexpected host open");
    const m = /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/.exec(name);
    if (name !== "/" && !(m && pins.has(+m[1]))) return real.openSync(name, ...args);
    const target = m ? path.join(pins.get(+m[1]), m[2]) : "/";
    const pin = privateFile && target === location ? real.openSync(privateFile, ...args) : 100000 + pins.size;
    pins.set(pin, target);
    return pin;
  });
  mock.method(fs, "closeSync", fd => {
    const file = privateFile && pins.get(fd) === location;
    if (!pins.delete(fd) || file) real.closeSync(fd);
  });
  mock.method(fs, "readSync", (fd, ...args) =>
    !privateFile && pins.get(fd) === location ? bytes().copy(args[0]) : real.readSync(fd, ...args));
  mock.method(fs, "fstatSync", (fd, ...args) => {
    if (privateFile && pins.get(fd) === location) return operatorOwned(real.fstatSync(fd, ...args));
    return pins.has(fd) ? info(pins.get(fd)) : real.fstatSync(fd, ...args);
  });
  mock.method(fs, "lstatSync", (name, ...args) =>
    args[0]?.bigint && [...pins.values()].includes(name) ? info(name) : real.lstatSync(name, ...args));
  mock.method(fs, "readlinkSync", (name, ...args) =>
    pins.get(Number(name.split("/").pop())) ?? real.readlinkSync(name, ...args));
  mock.method(fs, "readFileSync", (name, ...args) => {
    if (name === "/proc/self/mountinfo") return id + " 1 " + device + " / / rw - ext4 " + state.observed + " rw\n";
    if (String(name).startsWith("/proc/self/fdinfo/") && pins.has(Number(name.split("/").pop()))) return "mnt_id: " + id + "\n";
    return real.readFileSync(name, ...args);
  });
  return { state, check: () => assert.equal(pins.size, 0) };
}
