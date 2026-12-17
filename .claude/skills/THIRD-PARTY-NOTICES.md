# Third-party notices

These skills come from [mattpocock/skills](https://github.com/mattpocock/skills), pinned at commit
`a116824938b4f1171d6ff9af536671485d28b5f1` (2026-06-29):

codebase-design, diagnosing-bugs, domain-modeling, grill-with-docs, grilling, handoff,
improve-codebase-architecture, setup-matt-pocock-skills, tdd, to-issues, triage.

Changes from upstream: portable shell instructions (PowerShell and Git Bash beside POSIX), tool-neutral
wording where upstream names one tool's subagent mechanism, repo git rules respected in the bisection
and PR-verification steps, a human-in-the-loop script that reads multi-line answers safely, two
references to skills that are not shipped removed, a corrected `jest` mocking example, a stricter
Mermaid security level in the architecture report, a fixed nested code fence, an issue read
through `gh`'s own JSON filter, and `to-issues` publishing every issue assigned (in Jira also under
one of the configured epics, in the active sprint, with no assignee's name in its title, and with
several pieces of work on one product as subtasks of that product's parent), as the repo's Jira
create guard and the `jira` skill require. To take a newer upstream version, re-apply these on
top of it.

The upstream license:

```text
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
