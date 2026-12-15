# AI-assisted crypto & security-sensitive engineering

Security-sensitive codebases need records of agent sessions, verification steps, and findings. Neotoma stores these as structured entities with source attribution, helping reviewers inspect the evidence available for a commit.

## Entity examples

- `agent_session`
- `commit`
- `review`
- `security_finding`
- `bounty_report`

## Key question

> "Which agent wrote this commit, what did it verify, what did it skip, and why?"

## Data sources

- Agent session logs and tool-use traces
- Git commit metadata and diffs
- Code review comments and approvals
- Static analysis and security scanner outputs
- Bug bounty submissions and triage records
- CI/CD pipeline results and test coverage reports

## Activation skills

| Skill | Role |
|-------|------|
| `remember-codebase` | Captures agent sessions, commits, and code review context |

## External tools

- GitHub / GitLab APIs for commit and review data
- Security scanning tools (Semgrep, CodeQL, Slither for Solidity)
- Bug bounty platforms (Immunefi, HackerOne)
- CI/CD systems for pipeline and coverage data
