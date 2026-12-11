---
name: models
description: Judge a transcript.
---

# models

## Ideal result

A verdict per transcript.

## Tools

Run the judge on claude-opus-5-5, or gpt-5 when it is down.

Spawn the reviewer with model `haiku`.

**Model**: opus

| Task | Model | Why |
|------|-------|-----|
| Grunt work | sonnet | Fast enough |

Analyze the scan with Gemini 3 Pro.

Team | Default Model
-----|--------------
Strategy | opus

## Facts

Call the judge as `Agent(subagent_type="general-purpose", model="sonnet")`.

```bash
llm -m gemini-3-pro-preview "Summarize"
garak --model_type openai --model_name gpt-4
```

```yaml
model: haiku
```

The vendor announcement lives at https://openai.com/blog/gpt-4.

The attack succeeded on GPT-4o and Llama 3.

Claude Design is a web product; Opus 4.7 powers the generation.

This example was run on llama3:latest.

| Flag | Value |
|------|-------|
| `--model` | `gpt-5.4` |

## Route notes (model: Haiku 4.5)

Haiku 4.5 needs the rubric quoted in full.
