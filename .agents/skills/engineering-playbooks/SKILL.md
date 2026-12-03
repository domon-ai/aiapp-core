---
name: engineering-playbooks
description: Rigorous, evidence-driven playbooks for bug fixes, features, and refactorings. Use when fixing a non-trivial bug, building a feature that crosses module boundaries, or refactoring existing behavior.
---

# Engineering Playbooks

Pick the playbook that matches the work and follow its steps in order:

- **[Bug Fix](./playbooks/bug-fix.md)**: Reproduce on the real surface first, binary-search with runtime evidence, fix the root cause (smallest change the evidence justifies), verify on the same surface, stage failing repro before fix when cheap.
- **[Feature](./playbooks/feature.md)**: Trace affected subsystems, design types/boundaries first (`architect`), parallelize disjoint workstreams, verify on the real surface, land small ordered commits.
- **[Refactoring](./playbooks/refactoring.md)**: Pin the behavior contract first, subtract dead code/wrappers before adding, migrate callers and delete legacy APIs in the same wave, prove equivalence on the real artifact, confirm reduced reader load.
