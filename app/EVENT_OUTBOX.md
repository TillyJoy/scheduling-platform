# Domain Event Outbox Foundation

## Decision

The platform now has a domain-neutral outbox boundary for downstream processing of domain events.

The intended production flow is:

`domain action → domain event → transactional outbox → dispatcher → downstream consumers`

The outbox is not itself a notification system. It provides a reliable handoff boundary so event production and downstream delivery can be separated.

## Current implementation

The current backend implementation provides:

- organization-scoped outbox entries
- duplicate event protection
- pending/processing/published/failed/dead-letter lifecycle states
- attempt counting
- retry scheduling through `availableAt`
- explicit dispatch authorization
- tenant isolation
- audit records for enqueue operations
- an injectable store so the behavior can be tested independently of database technology
- a durable PostgreSQL repository path when the database is configured, while preserving the in-memory foundation for no-database/test mode

The in-memory store remains available for no-database/test mode. With PostgreSQL configured, domain events and outbox entries are durably persisted and can be claimed transactionally with `FOR UPDATE SKIP LOCKED`. The application emits the domain event and outbox entry in the same database transaction.

## Production boundary

The PostgreSQL path persists the domain event and outbox entry in the same transaction as the originating Field Visit / Actual Work change. Other domain writers that publish events must use the same transaction handle rather than coordinating independent writes.

The dispatcher uses an atomic claim/lease operation with `FOR UPDATE SKIP LOCKED`, and completion/failure is conditional on the exact lease token. This prevents concurrent workers and expired workers from overwriting a newer claim.

## Retry behavior

The dispatcher applies injected backoff and a bounded maximum-attempt count. Permanent failures and exhausted attempts enter a non-retryable `dead_letter` state. Expired leases are recovered; once the attempt ceiling is reached, recovery dead-letters the entry rather than making it eligible forever. Completion/failure updates require the exact lease token, so a stale worker cannot publish or fail an entry after another worker has reclaimed it.

The retry/backoff policy can be supplied by application composition; organization-admin configuration remains a separate follow-up. Operator-facing dead-letter inspection/replay, ordering guarantees where required, event schema/version evolution, and retention policies remain future operational work.

The platform should eventually support:

- idempotent downstream consumers
- ordering guarantees where required
- event schema/version evolution
- retention policies

## Security

Outbox operations are organization-scoped and require a trusted principal.

Application actors require `event:emit` to enqueue events. Dispatcher workers require `event:dispatch`.

The service never trusts a caller-supplied organization when authorizing access to an existing entry.

## Deliberate non-goals

This increment does not implement:

- a specific database
- a message broker
- external notification delivery
- recipient resolution
- email/SMS/push providers
- administration UI
- organization-admin configuration of retry/backoff policy
