# Managed jobs

## Choose a plan

- For ordinary one-step remote process work, exec_command, run_process and run_local_command are durable-first one-step jobs with a 10-second acceptance budget, a separate pre-spawn resource-admission wait of up to 30 minutes, and a 1–600-second detached execution timeout. read_job.current_phase=resource_admission means the current step has not spawned. Earlier steps may have effects.
- Prefer a repository umbrella command or one multi-step start_job for a coherent non-interactive workflow. Use start_job for temporary_files, registered resources, idempotent finally_steps, or a step needing an execution budget above 600 seconds. Each main/finally step defaults to 600 seconds and permits up to 21,600 seconds. An isolated_worktree is disposable and starts at HEAD.
- stage_job validates and stores a non-running draft. It does not grant approval. Submit a reviewed plan with start_job if the effective account policy permits it, or use the local job submit command. Never send resource contents as arguments. Use capture_output=discard if commands may echo secrets: redaction cannot protect transformed or partial values.

## Submit once, preserve the handle

Hosted callers choose idempotency_key before dispatch. If acceptance is ambiguous, retry exactly the same arguments and key; do not switch tools or start another operation. Deduplication ends when the original record expires. Keep the job_id and principal-bound recovery_key together. Only the separate control_key can authorize hosted cancellation. Never log these capabilities.

Acceptance transfers execution to durable ownership without forcing the current assistant response to end. A hosted job may finish during the short managed-job initial-settlement window. If follow_up_read_required=false and terminal, use the returned result; otherwise continue with the existing handle. Local/stdio start_job keeps its optional-key API without this wait.

Use depends_on, not shell polling. Supply the exact upstream dependency_recovery mapping for hosted requests. Staged and already-failed dependencies cannot be accepted. While current_phase=dependency_wait the dependent has not spawned; active plans pin their upstream records. Only successful upstream jobs release execution. A later upstream failure gives dependency_failed. Transient dependency reads have a 45-second grace, reset by a successful read; persistent unavailability fails closed and missing or invalid evidence fails immediately.

## Follow the same operation

Hosted read-only status and diagnostic tools must not be used as busy loops. Use read_job with its recovery_key and the server-side paced long-poll by default (40 seconds, public maximum 60 seconds). Nonterminal progress is coalesced for at least 30 seconds by default; current_step alone does not wake the call. Terminal settlement returns on the next bounded poll. Reserve wait_ms=0 for an intentional immediate checkpoint.

For interactive sessions, read_process blocks for output/exit for at most one second. A repeated would-block request inside the fifteen-second cooldown stays inside that same MCP call until output/exit or the cooldown boundary. Bounded same-response follow-up is allowed when the current task needs terminal state or additional output.

Do not infer or preempt a host/tool deadline from elapsed wall-clock time. While a result is needed and calls are accepted, bounded same-response read_job follow-up is allowed. Do not impose one read per turn. Hand off at an observed host/tool boundary, when external input or authorization is required, or when the user requests a checkpoint. After reconnect, recovery.mode=read_same_job means resume with the original job_id and recovery_key. A typed not_found means the record is unavailable, not proof of non-execution. Do not replay side effects.

Cancellation is a request, not rollback. cancellation_outcome=requested is not termination; too_late or already_finished leaves the earlier work intact. Verify the terminal state, main_outcome and each step's dispatch_state. Cleanup success or recovered does not prove business success. If a reply is lost, result_persisted=false or a step is dispatched_unknown, inspect before retrying.

## Optional Job Monitor

Do not render if remaining same-response work needs the result. If an active start_job offers ui_monitor_candidate=true and a fresh ui_monitor_id, an intentional status handoff uses render_job_monitor once with that exact ID, job_id and recovery_key. Pass the same ui_monitor_id to the next read_job; do not depend on seeing the render result.

Only a verified current View claim (ui_monitor_claimed=true, status_polling_mode=ui_monitor) can transfer duplicate polling. For ordinary jobs host_turn_handoff_recommended=false still applies. Missing, stale or failed coordination leaves the caller responsible for bounded reads. The View uses app-only read_job_monitor with a fixed 40-second wait, not execution authority. It receives bounded status, not command text, paths, outputs or capabilities, and retries transient reads without resubmitting work.

Use continuation_mode=task_supervisor only when the durable reviewed plan already owns all remaining non-interactive work. This is an owner/caller semantic assertion, not inferred from the monitor. Only then can a matching current claim recommend handing off the active task.

## Bounded results and retention

Hosted one-step helpers capture 32,768 bytes across stdout/stderr. For complete large output, redirect to a permitted file and use read_file with next_start_line; hosted whole-line pages have a 65,536-byte complete-result ceiling. A helper whose current response still requires read_job continuation is non-evictable under capacity pruning for the fixed 24-hour undelivered-result grace. If all 512 retained states are non-evictable, admission returns retryable limit_exceeded. After terminal delivery, only the newest 16 helpers have a 30-minute reserve. Older disposable helpers are reclaimed before explicit durable results.

Local/stdio list_jobs keeps its detailed primary jobs window capped at 50 and its recent_process_recovery handles capped at 16. Hosted list_jobs removes those job IDs/names/handles; it cannot recover a lost handle. Owner/local diagnostics distinguish durable_terminal from transient_terminal. For transport evidence, see machine-bridge://help/diagnostics-and-relay.
