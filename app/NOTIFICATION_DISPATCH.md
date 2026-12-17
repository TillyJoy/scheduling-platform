# Notification Event Dispatch

## Decision

Notification processing sits downstream of the generic domain-event layer:

`domain event → published notification rules → condition matching → recipient resolution → template rendering → channel handoff`

The processor is intentionally separate from the domain event service and from delivery providers.

## Recipient resolution

The foundation supports three domain-neutral recipient rule forms:

- `actor`: the trusted actor recorded on the event (a platform User)
- `event_payload`: a typed recipient reference supplied in the event payload; `recipientType` may be configured on the rule
- `static_user`: an explicitly configured platform User identifier

Recipient references retain both `recipientType` and `recipientId`. A `Person` is not implicitly a platform `User`. A pluggable `recipientResolver(recipientRule, event, { principal, db, rule, organizationId })` can add organization-specific resolution such as role, assignment, team, relationship, or resource-based recipients without changing the notification core. Durable processing awaits asynchronous resolution inside an organization-scoped transaction. User recipients must have active organization membership; a custom `recipientAuthorizer` may add restrictions but cannot bypass membership. Non-User recipients require an explicit domain-specific authorizer. Delivery repeats authorization immediately before calling an external provider and suppresses/audits a recipient whose authorization has been revoked.

## Conditions

Rules can contain exact-match conditions against event fields or payload fields.

Conditions are evaluated before recipient resolution.

## Templates

Only variables explicitly declared by the template are rendered. Template content is plain text and is never executed as code.

## Channels

The processor persists one channel-specific communication record for every resolved recipient/template pair. In-app records target Users and enter the inbox lifecycle. Email and SMS records retain typed recipients and remain queued until a delivery attempt is processed. Each external channel has its own append-only delivery-attempt history. A provider registry selects the integration adapter; provider credentials and concrete vendor APIs remain outside the core platform. If no provider is configured, the attempt remains queued and is deferred without consuming a delivery retry; the core platform never pretends a message was delivered.

`required` represents a mandatory communication rule. `requiresAcknowledgement` is a separate setting controlling whether an in-app recipient must acknowledge the notification. Mandatory communication is not inferred from acknowledgement behavior.

## Security

Processing requires a trusted principal with `notification:dispatch`.

Tenant identity is derived from the trusted principal and must match the event organization.

## Inbox API

The authenticated in-app inbox API is recipient-scoped to the trusted platform User:

- `GET /api/notifications` lists the caller's unexpired in-app notifications; the optional `status` filter accepts inbox lifecycle states.
- `POST /api/notifications/:id/read` marks an item read.
- `POST /api/notifications/:id/acknowledge` records acknowledgement only when the notification requires it.
- `POST /api/notifications/:id/dismiss` dismisses an item.

These routes require `notification:read`, `notification:acknowledge`, and `notification:dismiss` respectively. The API does not expose an endpoint for arbitrary notification creation; communication requests are produced by the domain-event processor.

## Delivery and reliability contract

Each notification/communication retains its recipient type, channel, rule, mandatory flag, template provenance, and content. Individual delivery-attempt records retain the delivery provider/channel, attempt number, stable provider idempotency key across retries, lifecycle status, error information, lease, and relevant timestamps. Applicable lifecycle states include pending, sent, delivered, failed, suppressed, and expired; exact state applicability may vary by channel/provider. A delivery record represents delivery processing and is distinct from the notification request and the underlying business record.

Delivery processing is asynchronous. Core business transactions must not remain open while waiting for an external notification provider. Domain events and the durable outbox provide the post-commit handoff to notification processing.

Notification retries use bounded retry behavior with appropriate backoff for genuinely transient failures. Failed-attempt creation and retry-row creation share one transaction. Provider idempotency keys remain stable across retries. Worker claims use leases; stale workers cannot complete an attempt after another worker reclaims its lease. Permanent failures are not retried indefinitely and remain observable for operational handling. Provider failure must not be represented as successful delivery.

Notification processing and delivery are idempotent/deduplicated at the appropriate notification, delivery, event-consumer, worker, and provider boundaries so event replay or worker/provider retries cannot unintentionally create duplicate communications. Idempotency keys and identities remain organization-scoped.

Suppression is an explicit delivery outcome where applicable and carries an auditable reason. Suppression may result from preferences, rule conditions, channel constraints, configuration, or other authorized processing decisions; mandatory-communication semantics take precedence where applicable.

Configurable escalation may be triggered by conditions such as lack of acknowledgement, elapsed time, severity, status, delivery failure, or other organization-defined criteria. Escalation remains part of the notification architecture rather than a hard-coded organization workflow.

The delivery layer uses provider abstraction. Provider-specific APIs, credentials, response formats, and failure behavior remain integration concerns and must not become core business logic. Provider/channel replacement must not require changes to core domain semantics. The provider registry is injectable at application composition; no external vendor is selected or enabled by default. An attempt with no registered provider is unlocked and deferred without consuming a delivery retry.

The worker is opt-in at process startup through the comma-separated `NOTIFICATION_WORKER_ORGANIZATIONS` environment variable. Only the listed organization IDs are processed by that worker instance. Leave the variable unset to keep background notification processing stopped.

## Deliberate non-goals

This increment does not select email/SMS vendors, implement external provider APIs, define organization-specific recipient rules, or build an administration UI.
