import fs from "node:fs";
import path from "node:path";

const SYSTEM_ROOTS = ["/opt/homebrew", "/usr/local", "/usr", "/bin"];

function resolveTrustedCandidate(candidate, extraRoots = []) {
  if (!candidate || !path.isAbsolute(candidate) || !fs.existsSync(candidate)) return "";
  let resolved;
  try {
    resolved = fs.realpathSync(candidate);
    const stat = fs.statSync(resolved);
    fs.accessSync(resolved, fs.constants.X_OK);
    if (!stat.isFile()) return "";
  } catch {
    return "";
  }
  const roots = [...SYSTEM_ROOTS, ...extraRoots].map((root) => {
    const resolved = path.resolve(root);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  });
  return roots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))
    ? resolved
    : "";
}

export function resolveFfmpegCommand() {
  for (const candidate of [
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
  ]) {
    const resolved = resolveTrustedCandidate(candidate);
    if (resolved) return resolved;
  }
  return "";
}

export function resolveCurrentNodeCommand() {
  const candidate = fs.realpathSync(process.execPath);
  const stat = fs.statSync(candidate);
  fs.accessSync(candidate, fs.constants.X_OK);
  if (!stat.isFile() || !path.isAbsolute(candidate)) {
    throw new Error("current Node runtime is not a trusted executable file");
  }
  return candidate;
}
