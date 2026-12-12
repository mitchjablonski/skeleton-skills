// Python creates the private workspace. Every subsequent consumer receives
// the exact path, never a search list or a fallback location.
export const STATE_DIRECTORY = /^\/(?:var\/)?tmp\/skel-wslg-state-[a-z0-9_]{8}$/;
export const STATE_PREFIX = /^\/(?:var\/)?tmp\/skel-wslg-state-/;

export function isAgentSocket(path) {
  const suffix = "/agent.sock";
  return typeof path === "string" && path.endsWith(suffix)
    && STATE_DIRECTORY.test(path.slice(0, -suffix.length));
}
