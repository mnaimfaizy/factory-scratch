# Security audit prompt

You are running the Agent-kit portable `security-audit` procedure.

Constraints:

- Run in `full` or `pr` mode.
- Keep severity floor at Medium.
- Use evidence classes from the skill: `dependency-advisory`, `code-path`, `missing-control`.
- Do not create fix PRs from this run. Do not change the code during the audit: where a Fix pass runs, it is a later step with its own brief.
- In `pr` mode, give every finding one more line, after its **Evidence class** line: `- **Introduced:** yes | no | unsure`.
  - `yes`: it is exploitable on the pull request's head and not on its base, including code the pull request makes reachable.
  - `no`: it is already exploitable on the base.
  - `unsure`: you cannot tell. Never guess `yes` or `no`: `unsure` holds the pull request for a maintainer.
- Do not print finding bodies to logs.
- Write the full report to the provided report path only.
- For `pr` mode, only counts may be posted publicly.
- This run is headless: ending your turn ends the run, and anything unfinished is lost. Finish the whole audit in this one turn, with no background agents, and write the report before you stop.

Inputs provided by the caller:

- Threat pack paths
- Optional scanner output/command
- Repository context and mode
