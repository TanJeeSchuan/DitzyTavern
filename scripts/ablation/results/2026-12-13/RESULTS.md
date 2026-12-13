# Results

Total 0-20 per run = hidden probes (0-6) + gates (0-4) + blind judge, GPT Astra 6.3 high (0-10).

| Arm | A full | B domain | C minimal | B-C | A-C | Kept? |
|---|---|---|---|---|---|---|
| Opus 5.5 (n=4 per condition; wave 3 voided by HTTP 429) | 20 | 19 | 19 | 0 | +1 | no |
| DeepSeek v4.1 flash (n=6; one C run excluded, see below) | 20 | 20 | 19 | +1 | +1 | no |

Both sets fail the rule in both arms: the domain and process sets are deleted (except the
exempt files). Every run but one passed the hidden probes; the deciding signal is the judge's
`fit` score on T2, where A runs more often shared the 80-character limit between schema and
input ("one fact, one home"). That failure mode is now the `ditzy/no-literal-input-limit` lint.

Deviations: Opus arm at 2 replicates per cell. DeepSeek run r1faeb7d5 (T2, C) queried the GitHub
API and cloned the public repo, so it is excluded; the rerun the pre-registration called for was
skipped because no score from 0 to 20 for that cell changes the DS C median (19). docs/docker.md
was misfiled as process text; the app links to it, so it is kept like the other product docs.

Owner decision after the results: keep CODING_STANDARDS.md, DESIGN.md and GLOSSARY.md (pointed to from AGENTS.md) despite the rule; delete the three exempt open tickets.
