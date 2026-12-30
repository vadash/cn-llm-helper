OMP extension for independent **`[Retry]`** bounded retries and **`[Turn100]`** conversation-limit protection. Tags match literal bracketed **display-name** text case-insensitively. Only `openai-responses` is protected, including Sol and Astra on Anyrouter, Xingchi and such

## Install

```sh
omp install https://github.com/vadash/cn-llm-helper
```

## Model setup and independent tags

In your own model configuration, choose the protections through the display name and specify the separate summarizer

```yaml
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

Every protected model must use the separate, compaction model or expect more bugs
