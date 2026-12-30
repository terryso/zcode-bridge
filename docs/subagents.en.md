# Subagents and background tasks

[README](../README.en.md) says only that `run` waits for subagents to report back. This page has the steps of the wait and the measurements behind them, what happens under a rate limit, and how a run ends. At the end it has the complete record of one arena run. See the README for the verification environment.

The `Agent` tool has only a background mode in an app-server session. The call returns at once, and the main agent usually ends the turn right after. When a subagent finishes, the agent starts another turn by itself to handle the result, and that turn can start new background tasks too.

The bridge waits in these steps:

1. After the prompt's turn ends, it reads the session's background task list once (`session/read`). When there is no background task, the task ends here.
2. When a task is running, or a turn the agent started by itself is running, it waits. stderr gets one line, `waiting for background work to report back: …`, and after that it looks every 2.5 seconds.
3. When the turn the agent started by itself ends, the result of that turn is the one that counts. When it leaves background tasks again, the bridge goes back to step 2.
4. When no turn is running and no task is running, and it has been quiet for 2.5 seconds since the last turn ended or the last task finished, the task ends.

So `response` is the agent's last answer. `turnCount` is the number of turns. With one subagent started and its reply received, it is 2.

Measured (ZCode 0.18.4):

- When a subagent finished after the prompt's turn, that turn ended at 21 s, and the turn with the subagent's answer ended at 25 to 29 s.
- When a subagent had finished 19.8 s before the prompt's turn ended, the report-back turn started 8 ms after the earlier turn ended. The bridge cannot go only by whether every task has finished, so step 4 has the quiet window. The window is 2.5 seconds because of three real runs. In them the report-back turn started 3, 4, and 8 ms after the turn ended or the task finished.
- `usage` and `durationMs` are sums over the turns of the main session. A subagent's own use is in `subagentUsage`, and it comes from ZCode's telemetry. In one run on 2026-12-10, the summed telemetry of the main session matched `usage` item by item. The summed telemetry of the six subagents matched, item by item, the figures ZCode itself recorded for each subagent.
- A turn the agent starts by itself has three sources, and the bridge waits for them all the same way. The first is the report back after a subagent finishes. The second is a message that a running subagent sends to the main agent. When a subagent calls `RespondToCoordinator`, the main session starts a turn at once. The third is ZCode's stall report. It is sent once when a background subagent has made no progress for 15 minutes, and the report says that the next one comes about 30 minutes later if the subagent stays quiet. No progress is judged by finished model requests and tool calls, so one model request that reasons for a long time triggers it too.
- Background tasks are not only subagents. A shell command that the main agent puts in the background is in the same task list, and the bridge waits for it too.

The wait has no upper limit. As long as a background task is still running, the bridge keeps waiting. After the main agent receives a stall report, it can decide to wait no longer for one subagent, but it does not stop that subagent, so the task keeps waiting until the subagent ends. For a task that starts many subagents, pass `--timeout`. `14400` is a good value, which is 4 hours. One measured arena run took 2 hours 14 minutes. The timeout should be clearly longer than what you expect. It is only there to end a run that really does not stop. You can also watch progress with `start` + `status`, and use `stop` when needed. The bridge's own default stays unlimited, because a default would stop normal long tasks.

When the timeout runs out, if the main agent has already written its final answer and only a background task that did not stop is still running, `state` is `timeout` and the exit code is 4, but `response` is that same answer. This follows from the rule that "`response` keeps the agent's answer up to that point". This exact case was not measured on its own on a real ZCode. A caller that gets exit code 4 should read `response` first.

Concurrency reaches the plan's rate limit. When several sessions make requests at once, model requests fail with HTTP 429, and ZCode retries with a backoff by itself (measured: 1 to 58 seconds, at most 11 times). When a retry succeeds, the task is not affected, and in the frames only the telemetry shows it. The bridge writes one progress line for each retry it sees:

```
⚠ model request rate-limited (HTTP 429) · poteto-agent · attempt 3 of 11 · again in 6.7 s
```

At the end they are summed up into one entry in `warnings`. In the 2026-12-10 run (see the arena measurement below), there were 119 retries in total, and one request went as far as the 10th attempt. When the plan is busy, even a simple task that runs in sequence gets retried a few times (6 times, measured).

The ways a run ends:

- A background task does not end for a long time. The wait has no upper limit, see above. Pass `--timeout`, or use `stop`.
- The report-back turn fails. The task counts as failed, with exit code 1, the same as when the prompt's turn fails.
- `stop` or `--timeout` runs out while the bridge waits for background tasks. The task ends as `stopped` or `timeout`, the exit code is 5 or 4, and `response` keeps the agent's answer up to that point. The case where the report-back turn starts only just after stop counts as stopped too. The bridge sends stop to it as soon as it hears that it has started. This used to be a bug, which the formal check found (numbered F9). Background tasks belong to the agent process. When the bridge ends, it closes that process. Measured (2026-12-09): when `stop` came while a subagent ran a 150-second script in the foreground, the run ended as `stopped` and the script was not left behind.
- `stop` while the report-back turn is running. The bridge asks the agent to stop that turn, the same way it stops the prompt's turn.
- A background task ends, but the agent never starts a new turn for it. This has not been observed on a real ZCode. The task ends after 2.5 seconds of quiet. `response` is the main agent's answer up to that point, `turnCount` is 1, and the exit code is 0.

## One measured run of the arena playbook (2026-12-10)

One real task ran through the bridge with pstack's `/arena`. The task was to write a retry module, with tests, for a Node project that has no dependencies. The workspace was a temporary git repository with pstack installed. The mode was the default `guarded`, there was no `--timeout`, and after `start` the run was watched to the end with `status`.

| | |
|---|---|
| Total duration | 2 hours 14 minutes (09:43:23 to 11:57:13). The main agent's 7 turns add up to 68.5 minutes, and the rest of the time went to waiting for background tasks |
| Turns | 7 turns: the prompt's turn, 3 report backs from finished subagents, 2 stall reports, and 1 progress message from a subagent |
| Subagents | 6: 5 candidates (each implemented in its own git worktree) and 1 cross-judge |
| Tokens | Main session 16,740,000 (88 requests), subagents 22,940,000 (179 requests), about 39,680,000 in total. Of that, 710,000 is output, and the rest is nearly all input that hit the cache |
| Rate limits | 119 model requests failed with 429 and were retried by ZCode: 52 for the reviewer role, 36 for the main session, and 31 for the other role |
| Tool calls | 488 (163 by the main agent), of which 6 failed. The causes were reading a file that does not exist and not finding the original text during an edit. The agent handled all of them itself and went on |
| Result | `completed`, exit code 0, and `warnings` is empty. This run is older than the bridge's summary of rate-limit retries. With the current code, the entry above would be here. The final output is in the repository: `node --test` passes all 53 tests (Node 26 and Node 20), and the extra smoke test with real timers passes too |

| Subagent | Role and model | Duration | Tokens | Tests delivered |
|---|---|---|---|---|
| Candidate 2 | `poteto-reviewer` · GLM-5.3 | 12 minutes | 910,000 | 20 |
| Candidate 5 | `poteto-reviewer` · GLM-5.3 | 25 minutes | 670,000 | 37 |
| Candidate 4 | `poteto-reviewer` · GLM-5.3 | 36 minutes | 1,600,000 | 25 |
| Candidate 1 | `poteto-agent` · GLM-5.4 | 84 minutes | 9,480,000 | 44 |
| Candidate 3 | `poteto-agent` · GLM-5.4 | 88 minutes | 7,450,000 | 41 |
| Cross-judge | `poteto-reviewer` · GLM-5.3 | 16 minutes | 2,830,000 | none |

Four things in this run are worth knowing.

- GLM-5.4 ran as a candidate at the `high` level. It was slow and expensive, and it got the highest scores. In the workspace's pstack config, arena's two seats are GLM-5.4 and GLM-5.3, and the main agent started two GLM-5.4 candidates and one GLM-5.3 candidate on that basis. ZCode reported both GLM-5.4 candidates as stalled (15 minutes without progress), and they wrote their first file only after half an hour. One model request reasoned for 1,070 seconds in a row and output 69,930 tokens. When the request ended, it had still not written any file. Both delivered in the end (at minute 84 and minute 88), with 4.7 to 14 times the tokens of the GLM-5.3 candidates. Both scores put them in the top two. The main agent's scores (25 is the maximum) were 24 for candidate 1 and 20.5 for candidate 3. The three GLM-5.3 candidates got 19, 17, and 11. The cross-judge recommended candidate 3, with candidate 1 second. Slow and expensive does not mean bad, so the workspace's seat config stays as it is.
- The main agent's response was right. After the first stall report, it started two more candidates on GLM-5.3 and did not kill the two that had stalled. For each candidate it received, it read the whole thing. It also measured each item under real timers with a probe script it had written itself, and put the results in a comparison table. All five candidates' tests were green. When measured, though, the default usage of candidate 2 never finished in an ordinary script, and it also crashed the process when stopped. In the end it chose candidate 1 as the base and ported five strengths from candidate 3. The cross-judge recommended candidate 3, and the main agent wrote down why it did not follow that.
- The cross-judge from another vendor did not happen. The rule in arena is that the judge and the main agent come from different vendors, and only one vendor's models were available here. The judge model was also the author of three of the candidates. The main agent wrote this honestly in its conclusion.
- `response` is the main agent's last answer. It has the explanation of the synthesis and the few decisions left to the user. It is not the line in between, "已在后台启动" (started in the background).

This is one run and one task, an observation and not a verdict on these models. The bridge's part was only waiting from start to end. Each time one of the main agent's turns ended, it reread the task list, 1,552 times in total. Nothing was cut short, and it did not wait longer than it had to.
