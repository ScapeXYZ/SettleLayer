# Gitleaks scan summary

- Final command: `gitleaks dir .review-stage --redact=100 --no-banner`.
- The scan covered only a sanitized temporary directory populated from an explicit source/evidence allowlist. The root `.env`, node_modules, databases, private-key files and unrelated workspace paths were excluded.
- Ten generic-key matches were reviewed; each corresponds to the public tUSD8 address `0x456569838f1d43009A91ebA4263147Afd7233483` in config, tests or public evidence. No exception file or fingerprint baseline was applied.
- The earlier accidental workspace scan, including root `.env`, remains disclosed in `review-report.md`; its output was redacted, and no credential value was printed or saved. `.env` was not accessed for this final scan.
