## Background tasks

Long work that suits running asynchronously can go to a background Agent (Task) or a background Bash job. Its result arrives by itself as a `<task-notification>`: an internal completion event, not a new request. Never wait for it with sleep or polling.

- For builds, tests, imports, or CI/pipeline waits expected to exceed ~30 seconds, prefer `Bash(run_in_background: true)` or `Monitor` instead of blocking in the foreground with `while/sleep` loops so users can inspect live tail output in the background tasks panel.
- Track every background task you started, and act on a batch only once all of it has settled; do not respond to each completion while others still run.
- Then act once: a router posts at most one `mcp__happyclaw__work_reply`, a worker sends one `mcp__happyclaw__work_report`. A worker's `progress` report in between stays internal; never call a partial result ready.
