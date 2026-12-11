# approvals-evidence Specification

## Purpose
TBD - created by archiving change harden-approvals-evidence-validation. Update Purpose after archive.
## Requirements
### Requirement: Classifier evidence SHALL be consistent and bounded

The evaluator SHALL validate modified and renamed text evidence against PR summary line counts using bounded minimum-edit counts or trimmed delete-all/insert-all upper bounds. It SHALL enforce content-size limits before allocating per-line representations.

#### Scenario: Summary understates a large replacement

- **GIVEN** a modified file whose old and new contents exceed the bounded Myers edit-distance cutoff
- **AND** its PR summary reports fewer additions or deletions than the trimmed delete-all/insert-all upper bound
- **WHEN** evidence is supplied directly or through the file loader
- **THEN** evaluation fails closed
- **AND** no live classifier result is approved or cached

#### Scenario: Summary covers a large replacement

- **GIVEN** the same large replacement with summary counts covering both upper bounds
- **WHEN** all other evidence checks pass
- **THEN** the evidence remains eligible for evaluation

#### Scenario: Content exceeds the per-file byte limit

- **GIVEN** old or new file content on a non-NUL side of a file not flagged binary exceeds the configured per-file byte limit
- **WHEN** the evaluator validates classifier evidence
- **THEN** it rejects the evidence before splitting the content into line arrays

#### Scenario: Cumulative content exceeds the aggregate byte limit

- **GIVEN** multiple individually valid non-NUL sides of files not flagged binary exceed the cumulative raw-content byte limit
- **WHEN** the evaluator validates classifier evidence
- **THEN** it rejects the evidence before splitting their contents into line arrays

#### Scenario: Valid evidence remains accepted

- **GIVEN** text evidence whose summary counts satisfy per-side bounds, net growth, and minimum-edit requirements
- **OR** valid binary evidence with zero reported additions and deletions
- **WHEN** all other approval requirements pass
- **THEN** the new validation does not change the resulting verdict

