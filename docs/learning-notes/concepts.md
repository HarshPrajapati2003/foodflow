# Learning Notes – Concepts

A running glossary. Each entry is added the day the concept is implemented, with a pointer to the code.

## Phase 1

### Capacity estimation
Back-of-envelope math to find the *shape* of a system before designing it. For FoodFlow: ~25 orders/s peak,
~1,200 reads/s peak, 50:1 read/write ratio → caching matters more than write scaling.
See [system-overview.md §5](../architecture/system-overview.md#5-capacity-estimation-back-of-envelope).

### Database-per-service
Each service owns its tables and nobody else may read them. Cross-service data is obtained via API or events.
Why: independent deployability and schema evolution. Cost: no cross-service joins or transactions → sagas.

### Questions vs facts (sync vs async)
HTTP for things that need an answer now; Kafka for things that happened. See [communication.md](../architecture/communication.md).

### Dual-write problem
Writing to a DB and publishing to a broker are two systems; one can succeed while the other fails. Solved by the
Transactional Outbox pattern (Phase 6).

### Saga
A sequence of local transactions across services, each publishing an event that triggers the next, with compensating
actions to undo earlier steps on failure. Choreography = event-driven, no central brain. Orchestration = one
coordinator issues commands.

### CQRS
Command Query Responsibility Segregation: write model (Restaurant/Menu DBs) and read model (Search DB) are
different, kept in sync by events. Reads scale and shape independently of writes; cost is eventual consistency.

*(entries continue as we build)*
