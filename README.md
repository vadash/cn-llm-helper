OMP extension for `openai-responses` models, including Sol and Astra on Anyrouter and Xingchi.

## Install

Disable `anyrouter-helper` and `xingchi-helper` first if installed. Their provider hooks compete with this extension.

```sh
omp install https://github.com/vadash/cn-llm-helper
```

## Model setup

In `models.yml`, add any combination of these tags to the model’s `name`, not its `id`. Tags are case-insensitive.

- `[Codex]` supplies Codex-compatible generation headers for direct Anyrouter and Xingchi connections, without the proxy hop. Works independently of the other tags. Built-in OpenAI/Copilot provider identities are outside its scope.
- `[Retry]` retries for up to 10 minutes after the first failure (5 for subagents).
- `[Turn100]` compacts at 65 retained assistant responses. An upstream `session_turn_limit_exceeded` rejection gets one emergency compaction and continuation before native model fallback. After successful Snapcompact or Soft compaction, it starts a fresh provider identity while preserving your local conversation.
- `[Buffer]` holds each response until it validates. Instead of live output, the footer shows elapsed time and estimated tokens received (roughly 1K tokens per 4 KB).

`[Buffer]` alone keeps native retries. Add `[Retry]` to retry interrupted text, thinking or local tool calls before delivery. A valid text answer still ends the turn normally. Truncated output, failures with possible remote effects, and responses exceeding 8 MiB of output or 131,072 events stop delivery without replay.

`[Codex]` uses the local `codex --version`, checked once with a two-second limit; failure falls back to `0.156.1`. It preserves valid supplied Codex headers and OMP session identities, except when `[Turn100]` rotates the provider identity after compaction. That rotation also resets cache affinity; the next request starts cold. The User-Agent uses the fixed Windows/WindowsTerminal compatibility fingerprint. Remote compaction is not covered: omit `remoteCompaction.enabled: true` when replacing the proxy.

Set `compactionModel` for `[Turn100]`. Use a separate **untagged** summarizer.

Snapcompact is off by default: `[Turn100]` uses only Soft for automatic and emergency compaction. In `/settings` → **Plugins** → **cn-llm-helper**, turn **snapcompact** on to alternate Snapcompact and Soft. Changes apply on the next agent run. Manual/native OMP compaction is unchanged.

```yaml
providers:
  xingchi-1:
    baseUrl: "https://api.xingchiapi.com/v1"
    api: openai-responses
    apiKey: XINGCHI_API_KEY_1
    models:
    - id: "gpt-6.3-astra"
      input: [ "text", "image" ]
      imageCountBudget: 30
      name: "gpt-6.3-astra @ xingchi [Codex] [Retry] [Turn100] [Buffer]"
      compactionModel: opencode-go/deepseek-v4.1-flash:high
      reasoning: true
      thinking:
        mode: effort
        efforts: [ medium, high, xhigh ]
        defaultLevel: medium
        requiresEffort: true
      contextWindow: 500000
      maxTokens: 100000
      compat:
        statefulResponses: false
```

`imageCountBudget: 30` replaces OMP's default cap of 5 images per request. Below the cap, OMP swaps older images for omission text, changing the prefix Xingchi validates and causing the history-rewrite 400 on long sessions.
