"""Classify Markdown files into the ablation's text sets. Usage: git ls-files '*.md' | python3 sets.py"""
import re
import sys

# Never under test: human-facing docs, files the app loads or links at runtime, and the CI reviewer prompt.
CONSTANT = {"README.md", "README.zh-CN.md", "docs/docker.md", "src/server/authoring/contract.md", ".github/nitfx.md"}
DOMAIN = re.compile(r"^(GLOSSARY\.md|docs/adr/.*\.md)$")


def classify(path: str) -> str:
    if path.startswith("scripts/ablation/"):
        return "harness"  # removed from every replicate so no agent learns it is in an experiment
    if path in CONSTANT or "/fixtures/" in path:
        return "constant"
    if path == "AGENTS.md":
        return "root"
    return "domain" if DOMAIN.match(path) else "process"


if __name__ == "__main__":
    for line in sys.stdin:
        if line.strip().endswith(".md"):
            print(classify(line.strip()), line.strip())
