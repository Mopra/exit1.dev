// Test helper: what a compiled module requires, itself and through its local imports.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const requiresOf = (file: string): string[] =>
  [...readFileSync(file, "utf8").matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);

/** The modules a compiled module requires directly, sorted. `name` is relative to lib, without extension. */
export const directRequires = (name: string): string[] => requiresOf(join(__dirname, "..", `${name}.js`)).sort();

/** Every module it reaches: packages by name, local files by path relative to lib. */
export const allRequires = (name: string): string[] => {
  const lib = join(__dirname, "..");
  const seen = new Set<string>();
  const packages = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const required of requiresOf(file)) {
      if (required.startsWith(".")) walk(join(dirname(file), `${required}.js`));
      else packages.add(required);
    }
  };
  walk(join(lib, `${name}.js`));
  const local = [...seen].map((file) => file.slice(lib.length + 1).replace(/\\/g, "/").replace(/\.js$/, ""));
  return [...local, ...packages].sort();
};

/** Anything that would make a rule module reach Firestore, BigQuery, the functions runtime or HTTP. */
export const impureRequires = (name: string): string[] =>
  allRequires(name).filter((required) =>
    /^(firebase-admin|firebase-functions|@google-cloud|@clerk|node-fetch|axios|undici|http|https|node:http|node:https)(\/|$)/.test(required) ||
    /^(init|env|checks-repo|check-helpers|logger)$/.test(required));
