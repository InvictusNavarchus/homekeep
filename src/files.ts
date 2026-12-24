import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";

export type Hashed = { md5: string; identity: string };

// Detects replacement or modification between checking a file and acting on it.
export async function identity(path: string): Promise<string> {
  const stat = await lstat(path, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

export async function hashFile(
  path: string,
  signal: AbortSignal,
): Promise<Hashed> {
  const before = await identity(path);
  const hasher = new Bun.CryptoHasher("md5");
  for await (const chunk of createReadStream(path, { signal }))
    hasher.update(chunk);
  if ((await identity(path)) !== before)
    throw new Error("file changed while it was being read");
  return { md5: hasher.digest("hex"), identity: before };
}
