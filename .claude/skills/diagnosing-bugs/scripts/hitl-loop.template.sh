#!/usr/bin/env bash
# Human-in-the-loop reproduction loop.
# Copy this file, edit the steps below, and run it.
# The user runs it in their own terminal and pastes the Captured block back to the agent.
#
# Usage:
#   bash hitl-loop.template.sh
#   (Windows: run it from Git Bash or WSL; PowerShell and cmd cannot run it.)
#
# Helpers:
#   step "<instruction>"            -> show instruction, wait for Enter
#   capture VAR "<question>"        -> show question, read a one-line answer into VAR
#   capture_multi VAR "<question>"  -> show question, read lines into VAR until a line with only "."
#                                      (blank lines inside the answer are kept, so stack traces survive)
#   emit VAR                        -> print VAR for the agent: KEY=VALUE when it is one line,
#                                      a KEY<<__END__ ... __END__ block when it has several
#
# At the end, every captured value is printed with emit for the agent to parse.

set -euo pipefail

step() {
  printf '\n>>> %s\n' "$1"
  read -r -p "    [Enter when done] " _
}

capture() {
  local var="$1" question="$2" answer
  printf '\n>>> %s\n' "$question"
  read -r -p "    > " answer
  printf -v "$var" '%s' "${answer%$'\r'}"
}

capture_multi() {
  local var="$1" question="$2" line answer=""
  printf '\n>>> %s\n' "$question"
  printf '    (paste any number of lines, then finish with a line containing only ".")\n'
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [ "$line" = "." ] && break
    answer="${answer:+$answer$'\n'}$line"
  done
  printf -v "$var" '%s' "$answer"
}

emit() {
  local name="$1" value="${!1}"
  if [[ "$value" == *$'\n'* ]]; then
    printf '%s<<__END__\n%s\n__END__\n' "$name" "$value"
  else
    printf '%s=%s\n' "$name" "$value"
  fi
}

# --- edit below ---------------------------------------------------------

step "Open the app at http://localhost:3000 and sign in."

capture ERRORED "Click the 'Export' button. Did it throw an error? (y/n)"

capture_multi ERROR_MSG "Paste the error message (or 'none'):"

# --- edit above ---------------------------------------------------------

printf '\n--- Captured ---\n'
emit ERRORED
emit ERROR_MSG
