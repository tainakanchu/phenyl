# ADR-0001: Record design decisions as ADRs

- Status: Accepted
- Date: 2026-12-17

## Context

Until now, decisions about Phenyl's synchronization algorithm and compatibility have survived only in the code and in the memory of a few developers. Removing this dependence on particular individuals is one of the main goals of this project.

## Decision

Important design decisions are recorded in `docs/adr/NNNN-title.md`. Each ADR has Status / Context / Decision / Consequences. To reverse a decision, do not edit the existing ADR; supersede it with a new ADR.

## Consequences

- New maintainers can trace "why it is the way it is" through the ADRs.
- The history of changes to decisions is preserved.
