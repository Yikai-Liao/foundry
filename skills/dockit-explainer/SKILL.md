---
name: dockit-explainer
description: Creates Dockit pages that explain repository architecture and changes in a reader-first way. Use whenever an agent prepares or revises a Dockit report for the user.
---

# Dockit explainer

Create a page that helps the user understand a repository or decide what to do about a change. Treat the user as an experienced project owner who may not know the implementation details.

## Put the user's questions first

Order the page by decision value, not by what is easiest to extract:

1. State what changed or how the system works in plain language.
2. Explain why it matters to the user's projects and what trade-off it introduces.
3. Show the relevant architecture, data flow, or affected modules.
4. State what was verified, what was not verified, and what needs the user's decision.
5. Put source-level evidence and audit details later.

On a PR page, commit subjects, SHAs, raw file counts, and line totals are evidence. They rarely explain user impact. Keep commit history collapsed and near the end. Do not promote commit messages or line totals into the main explanation or use them as a substitute for design intent.

Before rendering a PR page, provide a human brief with two to four concrete before/after mechanisms, each tied to a caller, reviewer, or repository consequence. Include one representative input-to-output walkthrough, passed checks, and important uncovered behavior. If a claim or rationale is not supported by the diff, tests, or an author-provided explanation, label it unknown. Keep the first-screen metrics to outcomes that help the reader judge scope or behavior, and name the unit and denominator when counts can be mistaken for unique items.

## Write explanations with evidence

- Use the brief fields for human meaning. Do not infer intent from a commit subject or file name.
- Separate observed facts, author-provided rationale, and agent interpretation.
- Tie important claims to changed files, symbols, tests, policy rules, or benchmark results.
- Say when evidence is missing or an automated extractor returned an empty result. Never turn missing extraction into proof of no change.
- Prefer familiar terms and short concrete explanations. Introduce a technical term only when it helps the user make a decision.

## Let the framework own presentation mechanics

Use Dockit's renderer for responsive layout, fonts, themes, SVG, escaping, and offline output. Do not add per-report CSS, load fonts from external services, or hand-build a second page template. If typography or layout is wrong across reports, fix the renderer and its tests. If the content order or explanation is wrong, fix this skill or the supplied brief.

Keep pages comfortable on desktop and mobile. Put dense evidence, including raw API signature lists, in collapsed details. Do not make a decorative diagram larger or more prominent than the explanation it supports.

## Review before delivering

Render the page and inspect it at desktop and mobile widths. Check that the first screen answers what changed, why it matters, and what the user should notice. Then check Chinese font fallback, line length, contrast, diagram labels, and whether low-value metadata has displaced useful explanation.

When the user gives feedback, classify it before changing code:
- A repeated presentation problem belongs in the renderer.
- A repeated explanation or ordering problem belongs in this skill.
- A one-off project fact belongs in that report's brief.

Prefer the smallest change that fixes the class of problem. Reuse existing Dockit schemas and rendering paths. Do not add a new abstraction for one report.
