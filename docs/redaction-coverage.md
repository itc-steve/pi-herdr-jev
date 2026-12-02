# Redaction coverage and trust boundary

Local hook behavior was checked against Pi 1.5.2 source and Pi 1.6.0 extension documentation.

## Required agent behavior

A placeholder is safe to leave in a public assignment when the hidden value is irrelevant. Reading a documented example does not trigger a warning. An actual private request or a need for originals restricts which workers may run; the redactor does not choose a worker.

Every parent and worker receives the same rule, even when private dispatch is disabled: redacted originals are accessible only through the configured trusted private/local model set. Both `[PRIVATE:category]` and `[REDACTED:category]` count as withheld values. Never reconstruct, encode, partially retrieve, switch models, or use another tool to defeat a redaction. Never replace an original credential with its marker.

Ignore irrelevant hidden values. Otherwise the parent delegates only the blocked operation with `private=true`, original-path references and ownership for edits. Ordinary workers report the blocker to their parent; they cannot delegate. Private helpers reread originals within scope, perform the operation, and return only sanitized findings. No trusted executor means blocked, not public fallback. User routing preferences do not relax this boundary.

## Coverage

| Surface | Reference behavior | Herd coverage |
| --- | --- | --- |
| Known provider tokens, contextual credential fields, PEM, SSH metadata | Pattern masking | Adapted pattern masking; not identical matcher versions |
| Exact registered values and encoded variants | Trusted-code registration event; JSON/percent/base64/base64url matching | Not implemented; arbitrary values and encodings can escape detection |
| Final tool results | Text, adjacent text blocks, nested details and structured results | Covered for untrusted sessions; images/binary data are not inspected |
| Context and system messages | Request-copy sanitization | Context plus full-system and provider-payload hooks |
| Default compaction/tree history | Preparation-copy sanitization | Preparation-copy sanitization, including file-operation paths; raw history retained |
| Compaction custom instructions | Not protected by preparation mutation | Detected secrets cancel untrusted compaction; use secret-free instructions |
| Tree custom instructions | Sanitized return override | Sanitized return override |
| Direct user shell streaming (`!`, `!!`) | Incremental UTF-8/control-sequence filtering, sanitized output files | No shell wrapper; later request/summary text filtering only |
| Finalized messages before persistence | `message_end` text transform | No general persistence scrub; raw session history may remain |
| Key-file source check and masked-read overwrite guard | Local source check and same-file write protection | Path/chunk-aware key output masking and agent instructions, not equivalent source/write guards |
| Hosted classifier | Not a universal auxiliary-request filter | Explicitly sanitized classifier inputs; trusted-private routing enforced separately |
| Private execution | No model-specific exemption in upstream extension | Configured local model or per-job allowlisted private session; hosted parents still redact |

Private dispatch being disabled no longer disables untrusted-session masking. Hosted private exemptions require both worker/private job flags and a matching allowlisted model; switching to an unknown/untrusted identity restores masking. The configured enabled local model remains an explicit trust exemption. Trust is operator-configured, not discovered from a provider name.

## Remaining limits

- Pattern redaction is a safety net, not DLP. Unknown passwords, PII, novel formats, unregistered encodings, separated chunks and images may leak. False positives are possible. Keep sensitive values out of prompts, task descriptions, labels, filenames and routing metadata; use references instead.
- Hosted Jev is still a hosted hop, even for private jobs. Sanitization does not establish TypeSafe retention/ZDR guarantees or reliably detect arbitrary PII. For strict regulatory containment of arbitrary data, a local/trusted classifier or an isolated execution design is still required.
- Shell commands, other extensions, progress events, raw session files, tool-owned files/logs, and arbitrary outbound network calls are not sandboxed. Signed/opaque provider reasoning metadata is preserved. Hook order and custom transports/extensions can bypass filters.
- Other redaction extensions may continue masking trusted helpers. Report that blocker rather than disabling another extension from an agent session.
- Do not claim credentials are safe merely because a marker appeared. Rotate credentials already exposed to an untrusted destination.

## Verification

Synthetic tests cover universal guidance, upstream marker recognition, fail-closed routing, sanitized classifier payloads, steering/mailbox restrictions, split tool text and nested output, system context, summary preparation copies, and trusted-session exemptions. These do not measure live classifier accuracy or prove isolation against a malicious tool/agent.
