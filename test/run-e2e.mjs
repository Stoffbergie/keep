import { spawnSync } from "node:child_process"

const transfers = "large files|large piped output|medium files|multipart boundaries"
const properties = "^property: "

for (const filter of [
  `--test-name-pattern=${transfers}`,
  `--test-name-pattern=${properties}`,
  `--test-skip-pattern=${transfers}|${properties}`,
]) {
  const result = spawnSync(process.execPath, ["--test", filter, "test/e2e.test.mjs"], {
    stdio: "inherit",
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
