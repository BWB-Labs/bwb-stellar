# SCF #45 · Tranche 2 · Deliverable 7 evidence

**Deliverable 7 — STRIDE Threat Model and On-Chain Monitoring Plan.** This document takes each of D7's four completion criteria, as written in the [awarded submission](https://communityfund.stellar.org/submissions/rec8bhUAafIcSJUzA), and says what the threat model and the drill report hold for it.

Everything on chain runs on Stellar testnet.

## The two documents are not public yet

The threat model and the drill report are written, and this repository does not hold them. Together they describe how the platform could be attacked, what is done about each threat and what risk remains. We are not sure that such a document should be public right now, before mainnet.

**We ask the SCF team for guidance:** should these documents be public at this stage, and if not, through which safe channel can the reviewers read them? We can share both in full as soon as there is one.

| Criterion | Status | Where |
|---|---|---|
| 1. Data-flow model | Written, to be shared with the reviewers | Threat model |
| 2. STRIDE register | Written, to be shared with the reviewers | Threat model |
| 3. Each threat mapped to a tested monitor or a documented control | Written and tested, to be shared with the reviewers | Threat model and drill report |
| 4. Drill report | Written, to be shared with the reviewers | Drill report |

## Criterion 1

> A versioned public data-flow model identifies actors, stores, sensitive flows, custody, dependencies, trust boundaries, and current testnet addresses.

The threat model follows [Stellar's STRIDE template](https://developers.stellar.org/docs/build/security-docs/threat-modeling). Its first section holds the data-flow diagram with its trust boundaries and a table of components. The testnet addresses are public, in [`stellar/deployments/testnet.json`](../../stellar/deployments/testnet.json). The document is versioned in a private repository.

## Criterion 2

> A public STRIDE register covers all six categories with IDs, severity, affected components, treatment, and residual-risk decisions.

The register has one table per STRIDE category. Each threat has an ID, a severity and the component it affects. The matching treatment tables give, for each threat, what is done about it and the risk that remains.

## Criterion 3

> Each threat maps to a tested monitor or documented off-chain control with baseline, trigger, address, and owner.

Each row of the treatment tables names the control that exists or the monitor that covers the threat. A table of the four monitors gives what each one watches, its trigger, its baseline and its owner.

The monitors are tested in two ways. Automated tests cover what fires each monitor and what does not, and each monitor fired for real in a drill on testnet on 21 December 2026.

## Criterion 4

> A published drill report demonstrates notification, escalation, guarded pause handling, evidence capture, and monitor updates after address changes.

| Asked for | What the drill report holds |
|---|---|
| Notification | Fifteen alerts, all of them received by email |
| Escalation | The response to an unexpected contract upgrade, from the alert to the pause |
| Guarded pause handling | The pauser pauses, only the admin unpauses, and both raise an alert |
| Evidence capture | The transaction hash and the ledger of each step on chain |
| Monitor updates after address changes | An offering created during the drill raised an alert with no change to the monitors |
