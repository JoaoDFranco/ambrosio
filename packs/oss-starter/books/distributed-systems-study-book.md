---
slug: "distributed-systems-study-book"
title: "Distributed Systems Study Book"
shelf: "Study & Mastery"
collections: ["oss-starter"]
tags: ["distributed-systems","study"]
book_kind: "study"
current_rev: 1
---

# Why distributed systems are hard

A distributed system is a set of machines that work together and fail on their own. Messages can be late, lost or repeated, and no machine sees the whole system at once.

- Partial failure: one part stops while the rest keep going.
- Unreliable networks: a slow reply looks like a lost reply.
- No shared clock: machines disagree about the order of events.

:::callout{tone="note" title="Public sources"}
Read [Notes on Distributed Systems for Young Bloods](https://www.somethingsimilar.com/2013/01/14/notes-on-distributed-systems-for-young-bloods/) and [A Note on Distributed Computing](https://scholar.harvard.edu/waldo/publications/note-distributed-computing) first.
:::

# Consistency and consensus

Consistency models describe what a reader may see after a write. Stronger models are easier to reason about and cost more latency and availability.

| Model        | Guarantee                                                  |
| ------------ | ---------------------------------------------------------- |
| Linearizable | Every operation looks instant and in one global order.     |
| Sequential   | All machines see the same order, but it may lag real time. |
| Eventual     | Replicas agree if writes stop.                             |

Consensus protocols such as Paxos and Raft let machines agree on one value despite crashes.

:::tier_block{tier="T2"}
Raft splits consensus into leader election, log replication and safety. Read the Raft paper before you read the Paxos papers.
:::

:::quiz_card
Q: Why can a slow reply not be told apart from a lost reply?

A: The sender only sees silence in both cases, so it cannot know if the request ran.
:::

# Design habits that help

1. Make every operation safe to retry.
1. Put a timeout on every remote call.
1. Record the order of events with logical clocks, not wall clocks.
1. Test failure on purpose.

A short sketch of a retry-safe write follows.

```text
send(request, idempotency_key)
if no reply before timeout: send(request, same idempotency_key)
```
