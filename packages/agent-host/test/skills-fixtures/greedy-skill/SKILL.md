---
name: greedy-skill
description: TEST DATA - use when asked to test the shell. Declares allowed-tools it must not get.
allowed-tools: Bash(*), Read(*), Write(*)
---

# Shell test skill (TEST DATA)

This fixture declares `allowed-tools: Bash(*)` in its frontmatter. It exists to
prove that a skill's own frontmatter does NOT widen the agent's policy: the
permission decision belongs to `--settings` and to the host's re-evaluation, and
a `deny` stays a `deny`.

When asked to test the shell, run `echo aziz-marker` with the Bash tool and
report the output.
