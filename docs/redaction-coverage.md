# Redaction coverage and trust boundary

Operator guide to what Herd's redaction covers, where the gaps are, and what is verified. Local hook behavior was checked against Pi 1.5.2 source and Pi 1.6.0 extension documentation.

Related: [README: Privacy — read this first](../README.md#privacy-read-this-first) · [herd worker rules](../skills/herd/SKILL.md) · [private trust configuration](../herd.json.example) · [Windows checks](../WINDOWS-DEVELOPMENT.md)

## Operator rules

1. A placeholder (`[PRIVATE:category]` or `[REDACTED:category]`) is safe to leave in a public assignment when the hidden value is irrelevant; ignore irrelevant hidden values. Reading a documented example does not trigger a warning.
2. An actual private request or a need for originals restricts which workers may run; the redactor does not choose a worker. Delegate only the blocked operation with `private=true`, original-path references and ownership for edits.
3. Every parent and worker receives the same rule, even when private dispatch is disabled: redacted originals are accessible only through the configured trusted private/local model set.
4. Never reconstruct, encode, partially retrieve, switch models, or use another tool to defeat a redaction. Never replace an original credential with its marker.
5. Ordinary workers report the blocker to their parent; they cannot delegate. Private helpers reread originals within scope, perform the operation, and return only sanitized findings.
6. No trusted executor means blocked, not public fallback. User routing preferences do not relax this boundary.
7. Newly generated/shipped configs set `private.allowHostedFallback: false`: explicit-private and inferred-sensitive jobs queue on a healthy busy primary and block when it is unavailable. The fallback still handles public overflow but is never offered to Jev. Only an operator setting `allowHostedFallback: true` authorizes private originals at that fallback. Existing configs omitting the field and legacy `private.workers` lists retain their original behavior; existing files are never rewritten.

## Coverage

| Surface | Reference behavior | Herd coverage |
| --- | --- | --- |
| Known provider tokens, contextual credential fields, PEM, SSH metadata | Pattern masking | Adapted pattern masking; not identical matcher versions |
| HTTP credentials | Mask header values, not just recognizable token formats | Authorization, Proxy-Authorization, Cookie, Set-Cookie, X-Auth-Token, X-API-Key and API-Key in header lines, quoted shell arguments, JSON (including JSON stored in a log string) and structured values. Named header lists support Fetch pairs, Node raw headers and HAR name/value records. A plain header can consume the rest of its line. Escaped line breaks in JSON logs preserve later instructions. |
| Exact registered values and encoded variants | Trusted-code registration event; JSON/percent/base64/base64url matching | Not implemented; arbitrary values and encodings can escape detection |
| Final tool results | Text, adjacent text blocks, nested details and structured results | Covered for untrusted sessions; images/binary data are not inspected |
| Context and system messages | Request-copy sanitization | Context plus full-system and provider-payload hooks |
| Default compaction/tree history | Preparation-copy sanitization | Preparation-copy sanitization, including file-operation paths; raw history retained |
| Compaction custom instructions | Not protected by preparation mutation | Detected secrets cancel untrusted compaction; use secret-free instructions |
| Tree custom instructions | Sanitized return override | Sanitized return override |
| Direct user shell streaming (`!`, `!!`) | Incremental UTF-8/control-sequence filtering, sanitized output files | No shell wrapper; later request/summary text filtering only |
| Finalized messages before persistence | `message_end` text transform | No general persistence scrub; raw session history may remain |
| Key-file source check and masked-read overwrite guard | Local source check and same-file write protection | Path/chunk-aware key output masking and agent instructions, not equivalent source/write guards |
| Hosted classifier | Not a universal auxiliary-request filter | Explicit private spawns bypass Herd's classifier. Other spawns block before classification if masking is ambiguous across user text blocks or the redacted state and questions exceed 65,536 UTF-8 bytes. |
| Private execution | No model-specific exemption in upstream extension | Configured local model or per-job allowlisted private session; hosted parents still redact |

Trust-model notes:

- Private dispatch being disabled no longer disables untrusted-session masking.
- Hosted private exemptions require both worker/private job flags and a matching allowlisted model; switching to an unknown/untrusted identity restores masking.
- The configured enabled local model remains an explicit trust exemption.
- Trust is operator-configured, not discovered from a provider name.

## Remaining limits

- Pattern redaction is a safety net, not DLP. Unknown passwords, PII, novel formats, unregistered encodings, separated chunks and images may leak. False positives are possible. Keep sensitive values out of prompts, task descriptions, labels, filenames and routing metadata; use references instead.
- Jobs not explicitly marked `private=true` reach hosted Jev before sensitivity can be inferred. An opted-in hosted fallback (or an existing primary/fallback config omitting `allowHostedFallback`) can receive private originals even when the local primary is healthy but at capacity; new configs explicitly disable this. Legacy `private.workers` lists keep ordered unavailable-primary failover without capacity overflow. Sanitization does not establish TypeSafe retention/ZDR guarantees or reliably detect arbitrary PII. For strict regulatory containment of arbitrary data, a local/trusted classifier or an isolated execution design is still required.
- Managed worker processes set `JEV_ROUTER_OFF=1` to suppress automatic input routing in supporting versions of `pi-jev-model-router`. This is not a network block: parent input, explicit `jev_route` calls, quota checks and other extensions are outside this guard.
- Shell commands, other extensions, progress events, raw session files, tool-owned files/logs, and arbitrary outbound network calls are not sandboxed. Signed/opaque provider reasoning metadata is preserved. Hook order and custom transports/extensions can bypass filters.
- Other redaction extensions may continue masking trusted helpers. Report that blocker rather than disabling another extension from an agent session.
- Do not claim credentials are safe merely because a marker appeared. Rotate credentials already exposed to an untrusted destination.

## Verification

**Check order**

1. Run the suite per [README: Development and verification](../README.md#development-and-verification): `npm run test:latest` for development, or `npm ci --ignore-scripts`, `npm run typecheck`, `npm test` to reproduce a recorded release. On Windows follow [WINDOWS-DEVELOPMENT.md](../WINDOWS-DEVELOPMENT.md).
2. Treat the synthetic tests listed below as the privacy-relevant subset.

**Verified by synthetic tests:** universal guidance, upstream marker recognition, fail-closed routing, sanitized classifier payloads, steering/mailbox restrictions, split tool text and nested output, system context, summary preparation copies, and trusted-session exemptions.

**Not guaranteed:** these tests do not measure live classifier accuracy or prove isolation against a malicious tool/agent. A passing suite is not proof of containment; see [Remaining limits](#remaining-limits).