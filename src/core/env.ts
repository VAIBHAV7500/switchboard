export type Env = Record<string, string | undefined>;

/** Variables users set themselves. */
export type UserVar = "HOME" | "PORT" | "NOTIFY";

/** Read a Switchboard environment variable. */
export function envVar(env: Env, name: UserVar): string | undefined {
  return env[`SWITCHBOARD_${name}`] || undefined;
}
