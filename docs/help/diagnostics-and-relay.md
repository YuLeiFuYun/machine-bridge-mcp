# Diagnose a relay interruption

Use server_info with detail=summary for routine version, authority, readiness, capacity and timeout checks. Ask for full detail only for exact effective tools, OAuth metadata or owner-visible evidence. The daemon advertises a ceiling. The Worker intersects that ceiling with the authenticated role. A host may expose fewer tools; the server cannot observe its conversation routing, cached catalog or final-message delivery.

## Check readiness, then chronology

WebSocket remains the preferred daemon transport; reconnect attempt history resets only after 5 seconds of generation-stable readiness. A protocol-level Ping is attempted every 5 seconds. Its 10-second Pong deadline starts after confirmed send; dispatch itself has a 30-second bound. One missed Pong starts 15 seconds of application confirmation. Only protocol/application Pong clears suspicion. A new daemon-backed call may wait at most 15 seconds for verified recovery, deducted from its execution budget. Signed HTTPS fallback does not poll a healthy verified WebSocket.

A resume_calls_ack.missing_ids entry is emitted only while the daemon still has a fail-closed proof of neither active execution nor retained result after replacement readiness. automatic_redelivery_safe becomes false when unsafe-call evidence exists or automatic redelivery is disabled. Do not replay an ambiguous mutation. Recover known durable work with the original handle, not a new request.

For owners, worker.continuity_evidence schema 2 survives Worker isolate replacement. Fixed counts, timestamps and bounded close classes exclude identities and payloads. Compare ready_socket_disconnects/unplanned_ready_socket_disconnects to socket_disconnects/unplanned_socket_disconnects: only ready sockets establish an outage. Check last_ready_socket_disconnect and last_socket_disconnect.was_ready before interpreting candidate churn.

Compare previous_ready_inbound_silence_ms with outage duration. In recent_outages (up to eight completed WebSocket reconnects), disconnected_at marks the first transition, last_disconnect_at is the final failed reconnect/close transition, and ready_at marks verified recovery. probe_dispatch_pending_at_start, probe_outstanding_at_start and transport_confirmation_pending_at_start describe the first failure phase, not its cause. Recovered heartbeat suspicions without a reconnect stay out of this history.

## Distinguish host, runtime and target

Use diagnose_runtime for filesystem, process, resource, relay, job and event-density evidence. Compare bounded owner-visible churn, audit-byte pressure and resource waiter reasons before attributing a delay to the network. On macOS, relay_outage_analysis reports sleep overlap. majority_system_sleep_overlap covers an outage mostly during suspension. wake_boundary_system_sleep_aftermath links a disconnect first recorded after wake only when the operating-system interval matches the event-loop pause in both duration and end time. Neither proves an independent network fault.

A blocked call with no server response needs host evidence. If the same tool works in another supported conversation, check host routing and freshness before changing policy. A child exit code or bounded child output proves local spawn; a nested SSH allowlist or forced-command refusal is downstream target evidence, not a Machine Bridge policy denial. Per-tool events are debug-only; default logs do not record tool transcripts.
