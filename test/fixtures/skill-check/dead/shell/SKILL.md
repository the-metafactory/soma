---
name: shell
description: Fixture for dead-path command detection.
---

# shell

## Ideal result

Commands named only where they run.

## Tools

```bash
scope=$(git rev-parse --show-toplevel)
root=`git rev-parse --git-dir`
present-cli run --query '
  .items[] | select(.ok)
  end
'
present-cli eval "
  const e = performance.now();
  e.decodedBodySize
"
present-cli write <<'EOF'
insideheredoc --flag
EOF
absent-cli done
for ((i=0; i<2; i++)); do (( i += 1 )); late_fn; done
local_fn() { present-cli "$1"; }
function other_fn { present-cli; }
present-cli <(local_fn a) <(other_fn b)
late_fn() { present-cli; }
```
