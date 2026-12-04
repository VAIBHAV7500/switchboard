import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

function valueImports(file: string): string[] {
  const loader = file.endsWith(".tsx") ? "tsx" : "ts";
  return new Bun.Transpiler({ loader }).scanImports(readFileSync(file, "utf8").replace(/^#![^\n]*/, "")).map((entry) => entry.path);
}

describe("layer boundaries", () => {
  test("src does not import web values and web does not import server values", () => {
    const violations: string[] = [];
    for (const area of ["src", "web"]) {
      for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: resolve(root, area), absolute: true })) {
        for (const specifier of valueImports(file)) {
          const target = specifier.startsWith("@/") ? resolve(root, "web", specifier.slice(2)) : resolve(dirname(file), specifier);
          const destination = relative(root, target);
          if ((area === "src" && destination.startsWith("web/")) || (area === "web" && destination.startsWith("src/server/"))) {
            violations.push(`${relative(root, file)} -> ${specifier}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
