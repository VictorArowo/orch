// Hosting platforms assign PORT; local development stays on loopback unless
// a host is explicitly configured. The container sets ORCH_HOST=0.0.0.0.
export function listenOptions(flags: { port?: string; host?: string }, env: NodeJS.ProcessEnv) {
  const port = Number(flags.port ?? env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port must be a whole number between 1 and 65535");
  const host = (flags.host ?? env.ORCH_HOST ?? "127.0.0.1").trim();
  if (!host) throw new Error("host must not be empty");
  return { host, port };
}
