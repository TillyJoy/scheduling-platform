# Notification Configuration

## Status

Service, durable persistence, and authenticated configuration API implemented. Visual administration UI remains future work.

## Architecture

`domain event → notification rule → recipient resolution → template/channel selection → delivery`

This document covers the configuration service only. Configuration CRUD does not perform delivery; the separate event-dispatch and delivery-worker layer consumes published rules and creates channel-specific communication records and delivery attempts.

## Templates

Templates are organization-scoped and channel-aware. Foundation channels are in-app, email, and SMS. Template content uses controlled variable names rather than executable code.

Template lifecycle:

`Draft → Published → Inactive/Archived`

A rule can only be published when every referenced template is published.

## Rules

Rules define:

- Event type
- Conditions
- Recipient rules
- Template references
- Allowed channels
- Timing
- `required`: whether the communication is mandatory
- `requiresAcknowledgement`: whether an in-app recipient must acknowledge it
- Priority
- Enabled state

## HTTP API

The authenticated API exposes the configuration service without accepting a client-supplied tenant context:

- `GET /api/notification-templates` and `GET /api/notification-templates/:id` list or retrieve templates; `includeVersions=false` and `version=:number` control the returned version set.
- `POST /api/notification-templates` creates a draft.
- `POST /api/notification-templates/:id/versions` creates a new draft version.
- `POST /api/notification-templates/:id/publish?version=:number` and `/archive?version=:number` change the selected version's lifecycle; omitting the version selects the latest version.
- `GET /api/notification-rules` and `GET /api/notification-rules/:id` list or retrieve rules.
- `POST /api/notification-rules` creates a draft; `POST /api/notification-rules/:id/publish` and `/archive` change its lifecycle.

Configuration routes accept `notification:manage` as the organization-scoped management permission. The service also accepts its action-specific permissions for deployments that prefer narrower grants. Request bodies cannot override the authenticated organization; cross-organization identifiers are rejected or resolve as not found.

## Security and tenancy

Configuration operations require a trusted principal and explicit action permission. Organization membership is checked by the default authorization policy. Cross-organization template references are rejected.

The authorization policy is injectable so the platform's central authorization system can replace the foundation policy later.

## Audit

Create, publish, and archive operations create AuditEvent records using the trusted principal's identity.

## Notification architecture contract

A notification is the logical communication request produced by notification processing. An individual delivery record is a separate record for a delivery attempt through a particular channel/provider. Notification records must not be collapsed into provider attempts or into the underlying business record.

Published notification templates are immutable and versioned. Editing a published template creates a new version rather than changing the content or meaning of a template already referenced by historical notification processing. Template variables are explicitly declared and validated against an approved variable set; arbitrary executable content or undeclared variables are not permitted.

Notification rules are organization-configurable and may define event/condition matching, timing, priority, mandatory communication (`required`), acknowledgement behavior (`requiresAcknowledgement`), recipients, templates, and permitted channels. Mandatory communication and acknowledgement are separate controls. Rules remain configuration rather than organization-specific core logic.

Notification authorization is distinct from authorization to view or mutate the related business entity. Notification configuration and operational handling require explicit notification permissions, and all recipient resolution remains organization-scoped and authorization-aware.

Communication history/audit is distinct from the underlying business record. Material notification configuration, suppression, delivery, failure, and escalation decisions should be auditable without replacing the business record's own history or the technical Audit Log.

Sensitive communication content must be subject to appropriate retention and access controls. Notification storage and diagnostics should expose only the minimum content required for operational handling.

Restriction/unservable alerts are represented through the same configurable rule and notification architecture; the core platform does not encode organization-specific alert conditions, recipients, or channels.

This is an architectural contract. It does not by itself imply implementation of the capabilities below.


## Durable persistence and version-pinning contract

Notification rules and template versions are persisted in PostgreSQL as organization-scoped configuration records. Durable reads and writes use the trusted principal's organization context and the database's forced row-level security policies. Configuration create, publish, archive, and version-creation mutations write audit events in the same database transaction as the mutation.

A template has a stable logical template ID and immutable positive integer version. A new edit creates a new draft version; publishing does not alter previously published content. Published content is immutable, while lifecycle status changes to inactive or archived do not rewrite content or identity.

Lifecycle safety policy: an enabled published rule may only reference a published exact template version. Transitioning a published template version to inactive or archived is rejected while any enabled published rule references it. The administrator must first archive each affected rule; lifecycle changes do not rewrite or repoint rule references. Temporary deactivation (inactive) remains distinct from archival and is available for unreferenced versions, preserving their historical content while preventing new publication against that version. The database enforces the same lifecycle guard for direct writes, and event processing fails deterministically rather than substituting a newer version when a published rule's dependency is unavailable.

When a rule is created or published, it stores explicit template references containing both template ID and version. A published rule therefore pins an exact published template version; publishing a newer version does not change the version used by that rule. A rule can only be published when every referenced version exists in the same organization, is published, and its channel is allowed by the rule. Database constraints/triggers revalidate exact-version, status, tenant, and allowed-channel compatibility at write time.

Version allocation is serialized on the tenant's organization row within the caller's transaction. Every new draft receives the next unused version number, including when more than one creation request races or another draft already exists. A committed draft version is never silently reused.

During durable event processing, the processor resolves the published matching rules and their exact template versions from PostgreSQL in a single short-lived read transaction. It releases the configuration transaction before notification creation or any external delivery sink handoff. Resulting notification records retain the exact template ID and template version used to render them. Replay deduplication continues to use the organization-scoped, stable event/rule/template/recipient delivery key; configuration versioning does not create duplicate notification requests.

When database-backed configuration repositories are not provided, the existing in-memory configuration path remains available for tests and no-database development mode. Durable configuration persistence does not itself constitute the event outbox or provider-delivery queue; those are separate services documented in `EVENT_OUTBOX.md` and `NOTIFICATION_DISPATCH.md`.

## Deliberate non-goals

The configuration service does not implement provider APIs, worker scheduling, retry policy administration, rate limiting, user communication preferences, recipient resolution, or the administration UI. Authenticated configuration API routes are available, but a visual administration UI remains future work. The adjacent dispatch foundation provides durable event processing, recipient authorization, delivery-attempt persistence, bounded retry, and provider abstraction; concrete vendor integrations remain future work.
