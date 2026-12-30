# CN LLM Helper

One OMP extension for bounded retries and turn-limit compaction on `openai-responses`. OMP loads [src/index.ts](src/index.ts) directly.

- Changing installation or model setup? Keep [README.md](README.md) to the install command, tag choices and one working example. Each protected model needs the separate untagged summarizer. Disable both legacy helpers at cutover: their provider hooks compete.
- Changing runtime behavior? Read the relevant section of [src/AGENTS.md](src/AGENTS.md). Keep fixes here, not in OMP, the old helpers or the user’s model, credential and fallback settings.
- Changing TypeScript? Use Bun ≥1.4.4 from the repo root. Install dependencies with `bun install --frozen-lockfile`, run `bun run check`, then choose the [focused checks](test/AGENTS.md) for the behavior you touched.
