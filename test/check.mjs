/* Syntax-checks every extension, demo, and test script with `node --check`. */
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs = ["extension/src", "demo", "test"];
const files = [];

for (const dir of dirs) {
  for (const name of readdirSync(path.join(root, dir)).sort()) {
    if (/\.(js|mjs)$/.test(name)) files.push(path.join(dir, name));
  }
}

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ["--check", path.join(root, file)], { stdio: "pipe" });
  } catch (error) {
    failed++;
    console.error(`FAIL ${file}`);
    console.error(String(error.stderr || error.message));
  }
}

if (failed) {
  console.error(`${failed}/${files.length} files failed syntax check`);
  process.exit(1);
}
console.log(`OK ${files.length} files passed syntax check`);
