// A small x86-64 ELF program that only runs `script`: execve(script, argv, envp), or
// exit(127). For phases that accept only an ELF file, with a script as the stand-in.
export const elfSkip = process.arch !== "x64" && "the ELF stand-in is x86-64 code";

export function elfFor(script) {
  const code = Buffer.from("488d3d21000000" + "488d742408" + "488b0c24" + "488d54ce08" + "b83b000000" + "0f05" + "bf7f000000" + "b83c000000" + "0f05", "hex");
  const head = Buffer.alloc(120), size = BigInt(120 + code.length + Buffer.byteLength(script) + 1), at = 0x400000n;
  Buffer.from("7f454c4602010100", "hex").copy(head);
  [[16, 2], [18, 62], [52, 64], [54, 56], [56, 1]].forEach(([offset, value]) => head.writeUInt16LE(value, offset)); // Executable, x86-64, one segment.
  [[20, 1], [64, 1], [68, 5]].forEach(([offset, value]) => head.writeUInt32LE(value, offset)); // Loaded to read and run.
  [[24, at + 120n], [32, 64n], [80, at], [88, at], [96, size], [104, size], [112, 4096n]].forEach(([offset, value]) => head.writeBigUInt64LE(value, offset));
  return Buffer.concat([head, code, Buffer.from(script + "\0")]);
}
