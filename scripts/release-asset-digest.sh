#!/usr/bin/env bash
# Bind installer checks to the exact release assets, including the checksum manifest.
set -euo pipefail

assets=$(gh release view "$1" --json assets --jq '.assets')
inventory=$(jq -ce '
  if length > 0 and all(.[]; .size > 0 and .state == "uploaded" and
     (.digest // "" | test("^sha256:[a-f0-9]{64}$"))) then
    map({name, digest, size}) | sort_by(.name)
  else error("Release asset metadata is incomplete")
  end
' <<< "$assets")
printf '%s\n' "$inventory" | sha256sum | cut -d' ' -f1
