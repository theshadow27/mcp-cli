---
name: feedback-public-repo-redaction
description: "This repo is public, memory files included; keep personal details out of anything committed or posted"
metadata:
  type: feedback
---

This repo is public, including `.claude/memory/`. Never put home-directory paths, usernames, emails or other project names into commits, issues, comments, PR text, memory files or agent prompts that lead to posting.

**Why:** anything committed or posted can be read by anyone and is hard to remove.

**How to apply:** write `~` or `<another-repo>`, and check the text for personal details before it is committed or posted.
