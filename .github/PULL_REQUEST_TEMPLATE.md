# Pull Request Template

## Summary

Briefly describe what this PR changes and why.

## Testing

Describe how this change was tested.

- [ ] `npm run quality:full`
- [ ] `npm run test:all`
- [ ] `npm run build`

## Docs Impact

Explain whether documentation was updated and where.

## Developer Score

- Code Quality: /25
- Testing & Coverage: /25
- Architecture & Fit: /20
- Documentation & Communication: /15
- Security & Compliance: /10
- Release Readiness: /5

**Total:** /100

## Change Provenance

Record who or what produced this change and what was checked, at the evidence level you have. Unknown is valid. See `docs/CHANGE_PROVENANCE.md`.

```json
{
  "schemaVersion": 1,
  "issues": ["GAU-000"],
  "contributors": [
    { "role": "generator", "kind": "unknown", "attribution": "unknown" }
  ],
  "validation": [
    { "check": "npm run verify", "result": "not-run" }
  ],
  "claims": [],
  "unknowns": []
}
```

## Notes for Reviewers

Add any special review notes, architecture notes, or follow-up items.
