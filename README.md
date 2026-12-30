OMP extension for `openai-responses` models, including Sol and Astra on Anyrouter and Xingchi.

## Install

Disable `anyrouter-helper` and `xingchi-helper` first if installed.

```sh
omp install https://github.com/vadash/cn-llm-helper
```

## Model setup

Add either or both tags to the model’s `name` in `models.yml` (case-insensitive):

- `[Retry]` retries for up to 10 minutes after the first failure (5 for subagents).
- `[Turn100]` compacts at 95 retained assistant responses to avoid the 100-turn limit.

Set `compactionModel` as shown on each tagged model. Leave the summarizer **untagged**.

```yaml
providers:
  xingchi-1:
    baseUrl: "https://api.xingchiapi.com/v1"
    api: openai-responses
    apiKey: XINGCHI_API_KEY_1
    models:
    - id: "gpt-6.3-astra"
      input: [ "text", "image" ]
      name: "gpt-6.3-astra @ xingchi [Retry] [Turn100]"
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
      remoteCompaction:
        enabled: true
```
