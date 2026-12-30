#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/** Stable, lightweight CLI entry point. */
export async function main(argv: string[]): Promise<number> {
  if (argv[0] === "emit") return (await import("./emit")).emitCommand(argv.slice(1));
  return (await import("./commands")).main(argv);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
