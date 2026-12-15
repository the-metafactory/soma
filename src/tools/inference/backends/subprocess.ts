export const MAX_INFERENCE_STDOUT_BYTES = 2 * 1024 * 1024;
export const MAX_INFERENCE_STDERR_BYTES = 128 * 1024;

const BASE_ALLOWED_ENV = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SHELL",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
] as const;

export function allowedSubprocessEnv(
  env: NodeJS.ProcessEnv = process.env,
  extraAllowed: readonly string[] = [],
): NodeJS.ProcessEnv {
  const allowed = new Set<string>([...BASE_ALLOWED_ENV, ...extraAllowed]);
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => allowed.has(key)),
  );
}

export async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  label: string,
  backendLabel: string,
): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        throw new Error(`${backendLabel} inference ${label} exceeded ${limit} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString("utf8");
}
